import { isWorkerRole, type ClueConfig, type CluePaths, type InvokerInfo } from "./config.ts";
import { withMemoryLock } from "./lock.ts";
import { findPotentialConflicts } from "./memory-query.ts";
import {
	MEMORY_KIND_LABEL,
	WORKER_REFUSAL,
	checkPinnedBudget,
	checkUnchanged,
	checkWriteGuard,
	isMemoryKind,
	normalizeExpiresAt,
	quoteTrailer,
	readMemoriesStrict,
	validateMemoryFields,
	writeAndCommitMemories,
	type Memory,
	type MemoryBatchOperation,
	type MemoryBatchResult,
	type MemoryBatchSkip,
	type MemoryStatus,
	type MemoryWriteResult,
	type RememberInput,
	type UpdateMemoryInput,
} from "./memory-store.ts";
import {
	UNKNOWN_PROJECT_SCOPE,
	cleanLine,
	normalizeForMatch,
	normalizePaths,
	normalizeScope,
	normalizeTags,
	resolveScope,
	textSimilarity,
} from "./text.ts";

export * from "./memory-store.ts";
export * from "./memory-query.ts";
export * from "./memory-format.ts";

/** Add a new memory directly and commit to Git. Rejects near-identical active duplicates. */
export function rememberMemory(
	config: ClueConfig,
	paths: CluePaths,
	input: RememberInput,
	ctx: { defaultScope?: string | null; invoker: InvokerInfo },
): MemoryWriteResult {
	if (isWorkerRole()) return { ok: false, message: WORKER_REFUSAL };
	if (!isMemoryKind(input.kind)) {
		return { ok: false, message: `未知记忆类型：${String(input.kind)}（可选：preference | decision | pitfall）。` };
	}
	const title = cleanLine(input.title ?? "");
	const body = cleanLine(input.body ?? "");
	if (!title) return { ok: false, message: "title 不能为空（请写 6~24 字的一眼短标题）。" };
	if (!body) return { ok: false, message: "body 不能为空（请写 1~3 句直白正文）。" };

	const tags = normalizeTags(input.tags);
	const aliases = normalizeTags(input.aliases);
	const memPaths = normalizePaths(input.paths);
	const boundary = cleanLine(input.boundary ?? "");
	const source = cleanLine(input.source ?? "");
	const evidence = cleanLine(input.evidence ?? "");
	const expiresAt = normalizeExpiresAt(input.expiresAt);
	if (input.expiresAt && !expiresAt) {
		return { ok: false, message: `expiresAt 格式无效（请用 YYYY-MM-DD 或 ISO 时间）：${input.expiresAt}` };
	}

	const valErr = validateMemoryFields(config, { title, body, boundary, tags, aliases, paths: memPaths, source, evidence });
	if (valErr) return { ok: false, message: valErr };

	const scope = resolveScope(input.scope, ctx.defaultScope, input.kind === "preference" ? "global" : (ctx.defaultScope ?? "global"));
	if (!scope) return { ok: false, message: UNKNOWN_PROJECT_SCOPE };

	return withMemoryLock(paths.lockPath, () => {
		const guardErr = checkWriteGuard(paths);
		if (guardErr) return { ok: false, message: guardErr };

		const strict = readMemoriesStrict(paths);
		if (!strict.ok) return { ok: false, message: strict.message };
		const rows = strict.rows;

		const dup = rows.find(
			r =>
				r.status === "active" &&
				r.scope === scope &&
				(normalizeForMatch(r.title) === normalizeForMatch(title) ||
					textSimilarity(`${r.title} ${r.body}`, `${title} ${body}`) >= 0.78),
		);
		if (dup) {
			return {
				ok: false,
				message: `已有高度相似的活跃记忆 #${dup.id}（${dup.title}）；如需修正请用 update 更新 #${dup.id}。`,
			};
		}

		const now = new Date().toISOString();
		const id = rows.reduce((m, r) => Math.max(m, r.id), 0) + 1;
		const row: Memory = {
			id,
			scope,
			kind: input.kind,
			title,
			body,
			tags,
			pinned: input.pinned === true,
			status: "active",
			source,
			created_at: now,
			updated_at: now,
			...(boundary ? { boundary } : {}),
			...(memPaths.length > 0 ? { paths: memPaths } : {}),
			...(evidence ? { evidence } : {}),
			...(aliases.length > 0 ? { aliases } : {}),
			...(expiresAt ? { expires_at: expiresAt } : {}),
		};

		const pinErr = checkPinnedBudget(config, rows, row);
		if (pinErr) return { ok: false, code: "core_full", message: pinErr };

		const conflicts = findPotentialConflicts(rows, row);

		const commitRes = writeAndCommitMemories(
			paths,
			[...rows, row],
			config.readOnlyGuard,
			`memory: + #${id} [${MEMORY_KIND_LABEL[row.kind]}] ${row.title}`,
			[`[${row.scope}] ${row.body}`],
			{
				"Clue-Action": "added",
				"Clue-Id": id,
				"Clue-Kind": row.kind,
				"Clue-Scope": row.scope,
				"Clue-Title": row.title,
				"Clue-Detail": row.body.slice(0, 96),
				"Clue-Harness": ctx.invoker.harness,
				"Clue-Session": ctx.invoker.session,
				"Clue-Quote": quoteTrailer(input.quote),
			},
		);
		if (!commitRes.ok) return { ok: false, message: commitRes.message };

		const notes: string[] = [];
		if (conflicts.length > 0) {
			const cList = conflicts.map(c => `#${c.id}「${c.title}」（${c.reason}）`).join("；");
			notes.push(`注意：同范围内存在潜在相关/冲突旧记忆：${cList}；若本条已取代旧结论，可用 \`memory_forget <旧ID> --superseded-by ${row.id}\`。`);
		}
		if (row.kind === "pitfall") {
			const looksProcedural = /(?:第一步|第二步|步骤[:：]|(?:^|\s)1[.)、]\s*.+(?:\s|；|;)2[.)、])/.test(row.body);
			if (looksProcedural) {
				notes.push("提示：踩坑正文建议只留雷区与死原因，避免写死旧步骤框住强模型；当年解法挂 evidence 原话入口即可。");
			}
			if (row.tags.length === 0) {
				notes.push("提示：可顺手给 tags 补 3~5 个中英近义触发词，方便换个说法也能搜到。");
			}
		}

		return {
			ok: true,
			memory: row,
			commit: commitRes.sha,
			...(conflicts.length > 0 ? { conflicts } : {}),
			message: `已记住 #${row.id} [${MEMORY_KIND_LABEL[row.kind]} · ${row.scope}] ${row.title}${commitRes.sha ? ` (${commitRes.sha})` : ""}${notes.length > 0 ? `\n${notes.join("\n")}` : ""}`,
		};
	});
}

/** Update an existing memory by ID and commit to Git. Pinned entries require `forcePin: true` (human CLI only). */
export function updateMemory(
	config: ClueConfig,
	paths: CluePaths,
	input: UpdateMemoryInput,
	ctx: { defaultScope?: string | null; invoker: InvokerInfo },
): MemoryWriteResult {
	if (isWorkerRole()) return { ok: false, message: WORKER_REFUSAL };
	const nextScope = input.scope === undefined ? undefined : resolveScope(input.scope, ctx.defaultScope, "");
	if (nextScope === null) return { ok: false, message: UNKNOWN_PROJECT_SCOPE };

	return withMemoryLock(paths.lockPath, () => {
		const guardErr = checkWriteGuard(paths);
		if (guardErr) return { ok: false, message: guardErr };

		const strict = readMemoriesStrict(paths);
		if (!strict.ok) return { ok: false, message: strict.message };
		const rows = strict.rows;

		const idx = rows.findIndex(r => r.id === input.id);
		if (idx === -1) return { ok: false, message: `未找到记忆 #${input.id}。` };
		const prev = rows[idx]!;
		const stale = checkUnchanged(prev, input.ifUpdatedAt);
		if (stale) return stale;
		if (prev.pinned && !input.forcePin) {
			return {
				ok: false,
				code: "pinned",
				message: `记忆 #${prev.id}（${prev.title}）已置顶保护，AI 无权直接改动；仅用户本人在终端使用 \`clue update ${prev.id} --force-pin\` 或 \`clue unpin ${prev.id}\` 可修改。`,
			};
		}

		const nextBoundary = input.boundary !== undefined ? cleanLine(input.boundary) : prev.boundary;
		const nextPaths = input.paths !== undefined ? normalizePaths(input.paths) : prev.paths;
		const nextEvidence = input.evidence !== undefined ? cleanLine(input.evidence) : prev.evidence;
		const nextAliases = input.aliases !== undefined ? normalizeTags(input.aliases) : prev.aliases;
		let nextExpires = prev.expires_at;
		if (input.expiresAt !== undefined) {
			if (input.expiresAt.trim() === "") {
				nextExpires = undefined;
			} else {
				const normExp = normalizeExpiresAt(input.expiresAt);
				if (!normExp) return { ok: false, message: `expiresAt 格式无效（请用 YYYY-MM-DD 或 ISO 时间）：${input.expiresAt}` };
				nextExpires = normExp;
			}
		}

		const next: Memory = {
			...prev,
			kind: input.kind && isMemoryKind(input.kind) ? input.kind : prev.kind,
			scope: nextScope || prev.scope,
			title: input.title !== undefined ? cleanLine(input.title) : prev.title,
			body: input.body !== undefined ? cleanLine(input.body) : prev.body,
			tags: input.tags !== undefined ? normalizeTags(input.tags) : prev.tags,
			pinned: typeof input.pinned === "boolean" ? input.pinned : prev.pinned,
			source: input.source !== undefined ? cleanLine(input.source) : prev.source,
			updated_at: new Date().toISOString(),
		};
		if (nextBoundary) next.boundary = nextBoundary;
		else delete next.boundary;
		if (nextPaths && nextPaths.length > 0) next.paths = nextPaths;
		else delete next.paths;
		if (nextEvidence) next.evidence = nextEvidence;
		else delete next.evidence;
		if (nextAliases && nextAliases.length > 0) next.aliases = nextAliases;
		else delete next.aliases;
		if (nextExpires) next.expires_at = nextExpires;
		else delete next.expires_at;

		if (!next.title) return { ok: false, message: "title 不能为空。" };
		if (!next.body) return { ok: false, message: "body 不能为空。" };
		const valErr = validateMemoryFields(config, {
			title: next.title,
			body: next.body,
			boundary: next.boundary,
			tags: next.tags,
			aliases: next.aliases,
			paths: next.paths,
			source: next.source,
			evidence: next.evidence,
		});
		if (valErr) return { ok: false, message: valErr };

		// Enforce pinned budget when newly pinning or growing a pinned entry.
		if (next.pinned && (!prev.pinned || next.body.length > prev.body.length || (next.boundary ?? "").length > (prev.boundary ?? "").length)) {
			const pinErr = checkPinnedBudget(config, rows, next, prev.id);
			if (pinErr) return { ok: false, code: "core_full", message: pinErr };
		}

		const changed =
			next.kind !== prev.kind ||
			next.scope !== prev.scope ||
			next.title !== prev.title ||
			next.body !== prev.body ||
			next.pinned !== prev.pinned ||
			next.source !== prev.source ||
			(next.boundary ?? "") !== (prev.boundary ?? "") ||
			(next.evidence ?? "") !== (prev.evidence ?? "") ||
			(next.expires_at ?? "") !== (prev.expires_at ?? "") ||
			(next.aliases ?? []).join(",") !== (prev.aliases ?? []).join(",") ||
			(next.paths ?? []).join(",") !== (prev.paths ?? []).join(",") ||
			next.tags.join(",") !== prev.tags.join(",");
		if (!changed) return { ok: false, message: `记忆 #${prev.id} 没有实质改动。` };

		const updatedRows = rows.map((r, i) => (i === idx ? next : r));
		const commitRes = writeAndCommitMemories(
			paths,
			updatedRows,
			config.readOnlyGuard,
			`memory: ~ #${next.id} [${MEMORY_KIND_LABEL[next.kind]}] ${next.title}`,
			[`[${next.scope}] ${next.body}`],
			{
				"Clue-Action": "updated",
				"Clue-Id": next.id,
				"Clue-Kind": next.kind,
				"Clue-Scope": next.scope,
				"Clue-Title": next.title,
				"Clue-Detail": prev.title !== next.title ? `原：${prev.title}` : next.body.slice(0, 96),
				"Clue-Harness": ctx.invoker.harness,
				"Clue-Session": ctx.invoker.session,
				"Clue-Quote": quoteTrailer(input.quote),
			},
		);
		if (!commitRes.ok) return { ok: false, message: commitRes.message };

		return {
			ok: true,
			memory: next,
			commit: commitRes.sha,
			message: `已更新 #${next.id} [${MEMORY_KIND_LABEL[next.kind]} · ${next.scope}] ${next.title}${commitRes.sha ? ` (${commitRes.sha})` : ""}`,
		};
	});
}

/** Soft-archive (or restore) a memory by ID and commit to Git. Supports `supersededBy` pointer. */
export function setMemoryArchived(
	config: ClueConfig,
	paths: CluePaths,
	id: number,
	archived: boolean,
	ctx: { invoker: InvokerInfo; forcePin?: boolean; reason?: string; supersededBy?: number; ifUpdatedAt?: string },
): MemoryWriteResult {
	if (isWorkerRole()) return { ok: false, message: WORKER_REFUSAL };

	return withMemoryLock(paths.lockPath, () => {
		const guardErr = checkWriteGuard(paths);
		if (guardErr) return { ok: false, message: guardErr };

		const strict = readMemoriesStrict(paths);
		if (!strict.ok) return { ok: false, message: strict.message };
		const rows = strict.rows;

		const idx = rows.findIndex(r => r.id === id);
		if (idx === -1) return { ok: false, message: `未找到记忆 #${id}。` };
		const prev = rows[idx]!;
		const stale = checkUnchanged(prev, ctx.ifUpdatedAt);
		if (stale) return stale;
		if (archived && prev.pinned && !ctx.forcePin) {
			return {
				ok: false,
				code: "pinned",
				message: `记忆 #${prev.id}（${prev.title}）已置顶保护，AI 不能直接归档；请用户本人在终端先 \`clue unpin ${prev.id}\` 或使用 \`--force-pin\`。`,
			};
		}

		let supersededBy: number | undefined;
		if (archived && ctx.supersededBy !== undefined) {
			if (!Number.isInteger(ctx.supersededBy) || ctx.supersededBy <= 0) {
				return { ok: false, message: `superseded_by 必须是正整数编号。` };
			}
			if (ctx.supersededBy === id) {
				return { ok: false, message: `记忆 #${id} 不能被自己取代。` };
			}
			if (!rows.some(r => r.id === ctx.supersededBy)) {
				return { ok: false, message: `取代目标记忆 #${ctx.supersededBy} 不存在。` };
			}
			supersededBy = ctx.supersededBy;
		}

		const targetStatus: MemoryStatus = archived ? "archived" : "active";
		if (prev.status === targetStatus && (!archived || prev.superseded_by === supersededBy)) {
			return { ok: false, message: `记忆 #${prev.id} 已经是${archived ? "归档" : "活跃"}状态。` };
		}
		const next: Memory = { ...prev, status: targetStatus, updated_at: new Date().toISOString() };
		if (archived && supersededBy) next.superseded_by = supersededBy;
		else if (!archived) delete next.superseded_by;

		const action = archived ? "archived" : "restored";
		const verb = archived ? "归档" : "恢复";
		const supersededNote = archived && supersededBy ? `（被 #${supersededBy} 取代）` : "";
		const detailText = cleanLine(
			[ctx.reason ?? "", archived && supersededBy ? `被 #${supersededBy} 取代` : ""].filter(Boolean).join("；"),
		);
		const commitRes = writeAndCommitMemories(
			paths,
			rows.map((r, i) => (i === idx ? next : r)),
			config.readOnlyGuard,
			`memory: ${archived ? "-" : "+"} #${next.id} ${verb} ${next.title}${supersededNote}`,
			detailText ? [detailText] : [],
			{
				"Clue-Action": action,
				"Clue-Id": next.id,
				"Clue-Kind": next.kind,
				"Clue-Scope": next.scope,
				"Clue-Title": next.title,
				"Clue-Detail": detailText ? detailText.slice(0, 96) : undefined,
				"Clue-Superseded-By": archived && supersededBy ? supersededBy : undefined,
				"Clue-Harness": ctx.invoker.harness,
				"Clue-Session": ctx.invoker.session,
			},
		);
		if (!commitRes.ok) return { ok: false, message: commitRes.message };

		return {
			ok: true,
			memory: next,
			commit: commitRes.sha,
			message: `已${verb} #${next.id} ${next.title}${supersededNote}${commitRes.sha ? ` (${commitRes.sha})` : ""}`,
		};
	});
}

/**
 * Apply an approved batch of tidy operations (rescope / supersede / archive / retitle) in ONE atomic Git commit,
 * so `clue undo` / `memory_undo` can revert the entire batch cleanly without merge conflicts.
 */
export function applyMemoryBatch(
	config: ClueConfig,
	paths: CluePaths,
	operations: readonly MemoryBatchOperation[],
	ctx: { invoker: InvokerInfo; forcePin?: boolean; summary?: string },
): MemoryBatchResult {
	const nothing = { applied: 0, skipped: [], skippedItems: [], changedIds: [] };
	if (isWorkerRole()) return { ok: false, message: WORKER_REFUSAL, ...nothing };
	if (operations.length === 0) return { ok: true, message: "没有需要执行的整理操作。", ...nothing };

	return withMemoryLock(paths.lockPath, () => {
		const guardErr = checkWriteGuard(paths);
		if (guardErr) return { ok: false, message: guardErr, ...nothing };

		const strict = readMemoriesStrict(paths);
		if (!strict.ok) return { ok: false, message: strict.message, ...nothing };

		const rows = strict.rows.map(r => ({ ...r }));
		const byId = new Map<number, Memory>(rows.map(r => [r.id, r]));
		// Compared against the file as read, so several operations on one entry do not make each other stale.
		const before = new Map<number, Memory>(strict.rows.map(r => [r.id, r]));
		const now = new Date().toISOString();
		const changedIds = new Set<number>();
		const skippedItems: MemoryBatchSkip[] = [];
		const skip = (id: number, code: MemoryBatchSkip["code"], message: string): void => {
			skippedItems.push({ id, code, message });
		};
		const notes: string[] = [];

		for (const op of operations) {
			const row = byId.get(op.id);
			if (!row) {
				skip(op.id, "missing", "不存在");
				continue;
			}
			if (checkUnchanged(before.get(op.id)!, op.ifUpdatedAt)) {
				skip(op.id, "stale", "已被改过");
				continue;
			}
			if (row.pinned && !ctx.forcePin) {
				skip(op.id, "pinned", "已置顶保护");
				continue;
			}
			if (op.type === "rescope") {
				const toScope = normalizeScope(op.toScope, "");
				if (!toScope) {
					skip(op.id, "invalid", "目标 scope 为空");
					continue;
				}
				if (row.scope === toScope) {
					skip(op.id, "unchanged", `已在 ${toScope}`);
					continue;
				}
				const prevScope = row.scope;
				row.scope = toScope;
				row.updated_at = now;
				changedIds.add(row.id);
				notes.push(`rescope #${row.id}: ${prevScope} -> ${toScope}`);
			} else if (op.type === "supersede") {
				if (!Number.isInteger(op.supersededBy) || op.supersededBy <= 0 || op.supersededBy === row.id || !byId.has(op.supersededBy)) {
					skip(op.id, "invalid", `取代目标 #${op.supersededBy} 无效`);
					continue;
				}
				if (row.status === "archived" && row.superseded_by === op.supersededBy) {
					skip(op.id, "unchanged", `已归档并指向 #${op.supersededBy}`);
					continue;
				}
				row.status = "archived";
				row.superseded_by = op.supersededBy;
				row.updated_at = now;
				changedIds.add(row.id);
				notes.push(`supersede #${row.id} -> #${op.supersededBy}`);
			} else if (op.type === "archive") {
				if (row.status === "archived") {
					skip(op.id, "unchanged", "已归档");
					continue;
				}
				row.status = "archived";
				row.updated_at = now;
				changedIds.add(row.id);
				notes.push(`archive #${row.id}`);
			} else if (op.type === "retitle") {
				const title = cleanLine(op.title ?? "");
				const invalid = title ? validateMemoryFields(config, { title }) : "标题为空";
				if (invalid) {
					skip(op.id, "invalid", invalid);
					continue;
				}
				if (title === row.title) {
					skip(op.id, "unchanged", "标题没有变化");
					continue;
				}
				notes.push(`retitle #${row.id}: ${row.title} -> ${title}`);
				row.title = title;
				row.updated_at = now;
				changedIds.add(row.id);
			}
		}

		const idList = [...changedIds].sort((a, b) => a - b);
		const skipped = skippedItems.map(x => `#${x.id}: ${x.message}`);
		const skipNote = skipped.length > 0 ? `跳过 ${skipped.length} 项：${skipped.slice(0, 5).join("；")}${skipped.length > 5 ? "等" : ""}` : "";
		if (idList.length === 0) {
			return {
				ok: true,
				message: `没有可执行的实质变更${skipNote ? `（${skipNote}）` : ""}。`,
				applied: 0,
				skipped,
				skippedItems,
				changedIds: [],
			};
		}

		const summary = cleanLine(ctx.summary ?? `整理 ${idList.length} 条记忆`);
		const commitRes = writeAndCommitMemories(
			paths,
			rows,
			config.readOnlyGuard,
			`memory: dream ${summary}`,
			notes,
			{
				"Clue-Action": "dream-apply",
				"Clue-Ids": idList.join(","),
				"Clue-Scope": "global",
				"Clue-Title": summary,
				"Clue-Detail": notes.slice(0, 4).join("; ").slice(0, 96),
				"Clue-Harness": ctx.invoker.harness,
				"Clue-Session": ctx.invoker.session,
			},
		);
		if (!commitRes.ok) {
			return { ok: false, message: commitRes.message, applied: 0, skipped, skippedItems, changedIds: [] };
		}

		return {
			ok: true,
			applied: idList.length,
			skipped,
			skippedItems,
			commit: commitRes.sha,
			changedIds: idList,
			message: `已一次性整理 ${idList.length} 条记忆（#${idList.join(" #")}）${commitRes.sha ? ` (${commitRes.sha})` : ""}；随时可用 \`clue undo\` 一键撤回。${skipNote}`,
		};
	});
}

export function setMemoryPinned(
	config: ClueConfig,
	paths: CluePaths,
	id: number,
	pinned: boolean,
	ctx: { invoker: InvokerInfo; ifUpdatedAt?: string },
): MemoryWriteResult {
	if (isWorkerRole()) return { ok: false, message: WORKER_REFUSAL };

	return withMemoryLock(paths.lockPath, () => {
		const guardErr = checkWriteGuard(paths);
		if (guardErr) return { ok: false, message: guardErr };

		const strict = readMemoriesStrict(paths);
		if (!strict.ok) return { ok: false, message: strict.message };
		const rows = strict.rows;

		const idx = rows.findIndex(r => r.id === id);
		if (idx === -1) return { ok: false, message: `未找到记忆 #${id}。` };
		const prev = rows[idx]!;
		const stale = checkUnchanged(prev, ctx.ifUpdatedAt);
		if (stale) return stale;
		if (prev.pinned === pinned) {
			return { ok: true, memory: prev, message: `记忆 #${id} 已经是${pinned ? "置顶" : "普通"}状态。` };
		}
		const next: Memory = { ...prev, pinned, updated_at: new Date().toISOString() };
		if (pinned) {
			const pinErr = checkPinnedBudget(config, rows, next, prev.id);
			if (pinErr) return { ok: false, code: "core_full", message: pinErr };
		}
		const commitRes = writeAndCommitMemories(
			paths,
			rows.map((r, i) => (i === idx ? next : r)),
			config.readOnlyGuard,
			`memory: ${pinned ? "pin" : "unpin"} #${id} ${next.title}`,
			[],
			{
				"Clue-Action": pinned ? "pinned" : "unpinned",
				"Clue-Id": next.id,
				"Clue-Kind": next.kind,
				"Clue-Scope": next.scope,
				"Clue-Title": next.title,
				"Clue-Harness": ctx.invoker.harness,
				"Clue-Session": ctx.invoker.session,
			},
		);
		if (!commitRes.ok) return { ok: false, message: commitRes.message };

		return {
			ok: true,
			memory: next,
			commit: commitRes.sha,
			message: `已${pinned ? "置顶保护" : "取消置顶"} #${id} ${next.title}${commitRes.sha ? ` (${commitRes.sha})` : ""}`,
		};
	});
}
