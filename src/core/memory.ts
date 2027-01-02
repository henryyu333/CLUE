import { listMemoryQuotes } from "../recall/origin.ts";
import { isWorkerRole, type ClueConfig, type CluePaths, type InvokerInfo } from "./config.ts";
import { plural, t } from "./i18n.ts";
import { withMemoryLock } from "./lock.ts";
import {
	MEMORY_KIND_LABEL,
	checkPinnedBudget,
	checkUnchanged,
	checkWriteGuard,
	isMemoryKind,
	mergedFrom,
	normalizeExpiresAt,
	quoteTrailer,
	readMemoriesStrict,
	scanMemoryFields,
	validateMemoryFields,
	workerRefusal,
	writeAndCommitMemories,
	type Memory,
	type MemoryBatchOperation,
	type MemoryBatchResult,
	type MemoryBatchSkip,
	type MemoryContentFields,
	type MemoryMergeOperation,
	type MemoryStatus,
	type MemoryWriteResult,
	type RememberInput,
	type UpdateMemoryInput,
} from "./memory-store.ts";
import { findRelated, findRelatedRules, MIN_RULE_SIMILARITY_ON_SAVE } from "./related.ts";
import { listRuleFiles, readRulePassages } from "./rule-files.ts";
import {
	charCount,
	cleanLine,
	localDay,
	normalizeForMatch,
	normalizePaths,
	normalizeScope,
	normalizeTags,
	resolveScope,
	textSimilarity,
	unknownProjectScope,
} from "./text.ts";

export * from "./memory-store.ts";
export * from "./memory-query.ts";
export * from "./memory-format.ts";

/** Add a new memory directly and commit to Git. Rejects near-identical active duplicates. */
export function rememberMemory(
	config: ClueConfig,
	paths: CluePaths,
	input: RememberInput,
	ctx: { defaultScope?: string | null; invoker: InvokerInfo; cwd?: string },
): MemoryWriteResult {
	if (isWorkerRole()) return { ok: false, message: workerRefusal() };
	if (!isMemoryKind(input.kind)) {
		return {
			ok: false,
			message: t(
				`未知记忆类型：${String(input.kind)}（可选：preference | decision | pitfall）。`,
				`Unknown memory kind: ${String(input.kind)} (valid: preference | decision | pitfall).`,
			),
		};
	}
	const title = cleanLine(input.title ?? "");
	const body = cleanLine(input.body ?? "");
	if (!title) return { ok: false, message: t("title 不能为空（请写 6~24 字的一眼短标题）。", "title cannot be empty (write a short, scannable title).") };
	if (!body) return { ok: false, message: t("body 不能为空（请写 1~3 句直白正文）。", "body cannot be empty (write 1-3 plain sentences).") };

	const tags = normalizeTags(input.tags);
	const aliases = normalizeTags(input.aliases);
	const memPaths = normalizePaths(input.paths);
	const boundary = cleanLine(input.boundary ?? "");
	const source = cleanLine(input.source ?? "");
	const evidence = cleanLine(input.evidence ?? "");
	const expiresAt = normalizeExpiresAt(input.expiresAt);
	if (input.expiresAt && !expiresAt) {
		return {
			ok: false,
			message: t(
				`expiresAt 格式无效（请用 YYYY-MM-DD 或 ISO 时间）：${input.expiresAt}`,
				`Invalid expiresAt format (use YYYY-MM-DD or an ISO timestamp): ${input.expiresAt}`,
			),
		};
	}

	const valErr = validateMemoryFields(config, { title, body, boundary, tags, aliases, paths: memPaths, source, evidence });
	if (valErr) return { ok: false, message: valErr };

	const scope = resolveScope(input.scope, ctx.defaultScope, input.kind === "preference" ? "global" : (ctx.defaultScope ?? "global"));
	if (!scope) return { ok: false, message: unknownProjectScope() };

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
				message: t(
					`已有高度相似的活跃记忆 #${dup.id}（${dup.title}）；如需修正请用 update 更新 #${dup.id}。`,
					`Active memory #${dup.id} (${dup.title}) is already very similar; use update on #${dup.id} to revise it.`,
				),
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

		const related = findRelated(rows.filter(r => r.status === "active"), row).map(({ id, title }) => ({ id, title }));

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
		if (related.length > 0) {
			const separator = t("、", ", ");
			const list = related.map(r => t(`#${r.id}「${r.title}」`, `#${r.id} "${r.title}"`)).join(separator);
			notes.push(
				t(
					`可能讲同一件事的旧记忆：${list}。如果本条取代了它，用 \`memory_forget <旧ID> --superseded-by ${row.id}\` 归档；两边说法不同就问用户以哪条为准。`,
					`Older memories that may cover the same subject: ${list}. If this entry replaces one, archive it with \`memory_forget <old-id> --superseded-by ${row.id}\`; if they disagree, ask the user which one holds.`,
				),
			);
		}
		if (row.kind !== "pitfall" && ctx.cwd) {
			try {
				const ruleFiles = listRuleFiles(config.ruleFiles, ctx.cwd, undefined, {
					projectKey: ctx.defaultScope,
					includeGlobal: false,
					computeHashes: false,
				});
				if (ruleFiles.files.length > 0) {
					const hit = findRelatedRules([row], readRulePassages(ruleFiles.files), MIN_RULE_SIMILARITY_ON_SAVE)[0];
					if (hit) {
						const excerpt = charCount(hit.text) > 50 ? `${[...hit.text].slice(0, 50).join("")}…` : hit.text;
						notes.push(
							t(
								`提示：规则文件 ${hit.path}:${hit.line} 已有相近说法「${excerpt}」；如果只是重复规则或要改规则，建议直接改文件并用 \`clue undo\` 撤回本条。`,
								`Tip: rule file ${hit.path}:${hit.line} already has similar wording ("${excerpt}"); if this repeats or changes a rule, consider editing that file and running \`clue undo\`.`,
							),
						);
					}
				}
			} catch {
				// Rule file lookup is advisory and must never block saving a memory.
			}
		}

		if (row.kind === "pitfall") {
			const looksProcedural = /(?:第一步|第二步|步骤[:：]|(?:^|\s)1[.)、]\s*.+(?:\s|；|;)2[.)、])/.test(row.body);
			if (looksProcedural) {
				notes.push(
					t(
						"提示：踩坑正文建议只留雷区与死原因，避免写死旧步骤框住强模型；当年解法挂 evidence 原话入口即可。",
						"Tip: keep a pitfall body to the trap and root cause instead of fixing old steps in place; link the original fix through evidence.",
					),
				);
			}
			if (row.tags.length === 0) {
				notes.push(
					t(
						"提示：可顺手给 tags 补 3~5 个中英近义触发词，方便换个说法也能搜到。",
						"Tip: add 3-5 bilingual trigger words to tags so alternate phrasing still finds it.",
					),
				);
			}
		}

		return {
			ok: true,
			memory: row,
			commit: commitRes.sha,
			...(related.length > 0 ? { related } : {}),
			message: t(
				`已记住 #${row.id} [${MEMORY_KIND_LABEL[row.kind]} · ${row.scope}] ${row.title}${commitRes.sha ? ` (${commitRes.sha})` : ""}${notes.length > 0 ? `\n${notes.join("\n")}` : ""}`,
				`Saved #${row.id} [${MEMORY_KIND_LABEL[row.kind]} · ${row.scope}] ${row.title}${commitRes.sha ? ` (${commitRes.sha})` : ""}${notes.length > 0 ? `\n${notes.join("\n")}` : ""}`,
			),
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
	if (isWorkerRole()) return { ok: false, message: workerRefusal() };
	const nextScope = input.scope === undefined ? undefined : resolveScope(input.scope, ctx.defaultScope, "");
	if (nextScope === null) return { ok: false, message: unknownProjectScope() };

	return withMemoryLock(paths.lockPath, () => {
		const guardErr = checkWriteGuard(paths);
		if (guardErr) return { ok: false, message: guardErr };

		const strict = readMemoriesStrict(paths);
		if (!strict.ok) return { ok: false, message: strict.message };
		const rows = strict.rows;

		const idx = rows.findIndex(r => r.id === input.id);
		if (idx === -1) return { ok: false, message: t(`未找到记忆 #${input.id}。`, `Memory #${input.id} not found.`) };
		const prev = rows[idx]!;
		const stale = checkUnchanged(prev, input.ifUpdatedAt);
		if (stale) return stale;
		if (prev.pinned && !input.forcePin) {
			return {
				ok: false,
				code: "pinned",
				message: t(
					`记忆 #${prev.id}（${prev.title}）已置顶保护，AI 无权直接改动；仅用户本人在终端使用 \`clue update ${prev.id} --force-pin\` 或 \`clue unpin ${prev.id}\` 可修改。`,
					`Memory #${prev.id} (${prev.title}) is pinned and protected from direct AI edits; only the user can change it from the terminal with \`clue update ${prev.id} --force-pin\` or \`clue unpin ${prev.id}\`.`,
				),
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
				if (!normExp) {
					return {
						ok: false,
						message: t(
							`expiresAt 格式无效（请用 YYYY-MM-DD 或 ISO 时间）：${input.expiresAt}`,
							`Invalid expiresAt format (use YYYY-MM-DD or an ISO timestamp): ${input.expiresAt}`,
						),
					};
				}
				nextExpires = normExp;
			}
		}

		const prevQuote = listMemoryQuotes(paths).get(prev.id);
		const wantsClearQuote = input.clearQuote === true || (input.quote !== undefined && input.quote.trim() === "");
		const hasNewQuoteInput = !wantsClearQuote && input.quote !== undefined;
		const nextQuote = hasNewQuoteInput ? quoteTrailer(input.quote) : undefined;
		if (hasNewQuoteInput && !nextQuote) {
			return {
				ok: false,
				message: t(
					"提供的 quote 命中了安全规则（可能含凭据或敏感信息），已拒绝保存。",
					"The provided quote matched a safety rule (it may contain a credential or sensitive text) and was not saved.",
				),
			};
		}
		const quoteCleared = wantsClearQuote && prevQuote !== undefined;
		const quoteUpdated = nextQuote !== undefined && nextQuote !== prevQuote?.text;

		const prevUpdatedMs = Date.parse(prev.updated_at);
		const nowIso = new Date(
			Number.isFinite(prevUpdatedMs) ? Math.max(Date.now(), prevUpdatedMs + 1) : Date.now(),
		).toISOString();

		const next: Memory = {
			...prev,
			kind: input.kind && isMemoryKind(input.kind) ? input.kind : prev.kind,
			scope: nextScope || prev.scope,
			title: input.title !== undefined ? cleanLine(input.title) : prev.title,
			body: input.body !== undefined ? cleanLine(input.body) : prev.body,
			tags: input.tags !== undefined ? normalizeTags(input.tags) : prev.tags,
			pinned: typeof input.pinned === "boolean" ? input.pinned : prev.pinned,
			source: input.source !== undefined ? cleanLine(input.source) : prev.source,
			updated_at: nowIso,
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

		if (!next.title) return { ok: false, message: t("title 不能为空。", "title cannot be empty.") };
		if (!next.body) return { ok: false, message: t("body 不能为空。", "body cannot be empty.") };
		const changedFields: MemoryContentFields = {};
		const untouchedFields: MemoryContentFields = {};
		if (next.title !== prev.title) changedFields.title = next.title;
		else untouchedFields.title = next.title;
		if (next.body !== prev.body) changedFields.body = next.body;
		else untouchedFields.body = next.body;
		if ((next.boundary ?? "") !== (prev.boundary ?? "")) changedFields.boundary = next.boundary;
		else untouchedFields.boundary = next.boundary;
		if (next.tags.join(",") !== prev.tags.join(",")) changedFields.tags = next.tags;
		else untouchedFields.tags = next.tags;
		if ((next.aliases ?? []).join(",") !== (prev.aliases ?? []).join(",")) changedFields.aliases = next.aliases;
		else untouchedFields.aliases = next.aliases;
		if ((next.paths ?? []).join(",") !== (prev.paths ?? []).join(",")) changedFields.paths = next.paths;
		else untouchedFields.paths = next.paths;
		if (next.source !== prev.source) changedFields.source = next.source;
		else untouchedFields.source = next.source;
		if ((next.evidence ?? "") !== (prev.evidence ?? "")) changedFields.evidence = next.evidence;
		else untouchedFields.evidence = next.evidence;

		const valErr = validateMemoryFields(config, changedFields);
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
			next.tags.join(",") !== prev.tags.join(",") ||
			quoteCleared ||
			quoteUpdated;
		if (!changed) return { ok: false, message: t(`记忆 #${prev.id} 没有实质改动。`, `Memory #${prev.id} has no substantive changes.`) };

		const updatedRows = rows.map((r, i) => (i === idx ? next : r));
		const detailText =
			prev.title !== next.title
				? t(`原：${prev.title}`, `Was: ${prev.title}`)
				: quoteCleared && next.body === prev.body
					? t("清空用户原话", "Cleared user quote")
					: quoteUpdated && next.body === prev.body
						? t("更新用户原话", "Updated user quote")
						: next.body.slice(0, 96);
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
				"Clue-Detail": detailText,
				"Clue-Harness": ctx.invoker.harness,
				"Clue-Session": ctx.invoker.session,
				"Clue-Quote": nextQuote,
				"Clue-Quote-Clear": quoteCleared ? "true" : undefined,
			},
		);
		if (!commitRes.ok) return { ok: false, message: commitRes.message };

		const warnings = scanMemoryFields(untouchedFields).map(hit =>
			t(
				`⚠️ 未改动的旧字段 ${hit.field} 命中安全规则（${hit.rule}）：${hit.reason} 建议一起修改。`,
				`⚠️ Unchanged field ${hit.field} still matches a security rule (${hit.rule}): ${hit.reason} Consider changing it too.`,
			),
		);
		if (next.body !== prev.body && prevQuote && !quoteCleared && !quoteUpdated) {
			const excerpt = charCount(prevQuote.text) > 60 ? `${[...prevQuote.text].slice(0, 60).join("")}…` : prevQuote.text;
			const savedOn = localDay(prevQuote.savedAt);
			warnings.push(
				t(
					`⚠️ 正文已修改，但仍保留旧的用户原话「${excerpt}」${savedOn ? `（${savedOn}）` : ""}；如已与新正文不符，请用 \`clue update ${next.id} --clear-quote\`（或 \`memory_update\` 传 \`clearQuote: true\`）清空，或传新的 \`quote\`。`,
					`⚠️ Body changed, but an older user quote is still attached ("${excerpt}"${savedOn ? `, ${savedOn}` : ""}). If it no longer matches, clear it with \`clue update ${next.id} --clear-quote\` (or \`memory_update\` with \`clearQuote: true\`) or pass a new \`quote\`.`,
				),
			);
		}
		const summary = t(
			`已更新 #${next.id} [${MEMORY_KIND_LABEL[next.kind]} · ${next.scope}] ${next.title}${commitRes.sha ? ` (${commitRes.sha})` : ""}`,
			`Updated #${next.id} [${MEMORY_KIND_LABEL[next.kind]} · ${next.scope}] ${next.title}${commitRes.sha ? ` (${commitRes.sha})` : ""}`,
		);
		return {
			ok: true,
			memory: next,
			commit: commitRes.sha,
			message: warnings.length > 0 ? `${summary}\n${warnings.join("\n")}` : summary,
		};
	});
}

/** Follow `superseded_by` pointers to the final entry without looping on cycles. */
export function resolveSupersedeTarget(rows: readonly Memory[], startId: number): number {
	const byId = new Map<number, Memory>(rows.map(r => [r.id, r]));
	const visited = new Set<number>([startId]);
	let current = startId;
	while (true) {
		const row = byId.get(current);
		if (!row || row.status !== "archived" || !row.superseded_by) return current;
		if (visited.has(row.superseded_by) || !byId.has(row.superseded_by)) return current;
		visited.add(row.superseded_by);
		current = row.superseded_by;
	}
}

/** Update archived entries whose `superseded_by` pointed to `archivedId` so they point directly to `successorId`. */
function repointSuperseded(rows: Memory[], archivedId: number, successorId: number, now: string): number[] {
	const finalTarget = resolveSupersedeTarget(rows, successorId);
	const repointed: number[] = [];
	for (const r of rows) {
		if (r.status === "archived" && r.superseded_by === archivedId && r.id !== finalTarget) {
			r.superseded_by = finalTarget;
			r.updated_at = now;
			repointed.push(r.id);
		}
	}
	return repointed;
}

/** Soft-archive (or restore) a memory by ID and commit to Git. Supports `supersededBy` pointer. */
export function setMemoryArchived(
	config: ClueConfig,
	paths: CluePaths,
	id: number,
	archived: boolean,
	ctx: { invoker: InvokerInfo; forcePin?: boolean; reason?: string; supersededBy?: number; ifUpdatedAt?: string },
): MemoryWriteResult {
	if (isWorkerRole()) return { ok: false, message: workerRefusal() };

	return withMemoryLock(paths.lockPath, () => {
		const guardErr = checkWriteGuard(paths);
		if (guardErr) return { ok: false, message: guardErr };

		const strict = readMemoriesStrict(paths);
		if (!strict.ok) return { ok: false, message: strict.message };
		const rows = strict.rows;

		const idx = rows.findIndex(r => r.id === id);
		if (idx === -1) return { ok: false, message: t(`未找到记忆 #${id}。`, `Memory #${id} not found.`) };
		const prev = rows[idx]!;
		const stale = checkUnchanged(prev, ctx.ifUpdatedAt);
		if (stale) return stale;
		if (archived && prev.pinned && !ctx.forcePin) {
			return {
				ok: false,
				code: "pinned",
				message: t(
					`记忆 #${prev.id}（${prev.title}）已置顶保护，AI 不能直接归档；请用户本人在终端先 \`clue unpin ${prev.id}\` 或使用 \`--force-pin\`。`,
					`Memory #${prev.id} (${prev.title}) is pinned and protected; the AI cannot archive it directly. Ask the user to run \`clue unpin ${prev.id}\` or use \`--force-pin\` in the terminal.`,
				),
			};
		}

		let supersededBy: number | undefined;
		if (archived && ctx.supersededBy !== undefined) {
			if (!Number.isInteger(ctx.supersededBy) || ctx.supersededBy <= 0) {
				return { ok: false, message: t("superseded_by 必须是正整数编号。", "superseded_by must be a positive integer id.") };
			}
			if (ctx.supersededBy === id) {
				return { ok: false, message: t(`记忆 #${id} 不能被自己取代。`, `Memory #${id} cannot supersede itself.`) };
			}
			if (!rows.some(r => r.id === ctx.supersededBy)) {
				return {
					ok: false,
					message: t(`取代目标记忆 #${ctx.supersededBy} 不存在。`, `Target memory #${ctx.supersededBy} does not exist.`),
				};
			}
			const resolved = resolveSupersedeTarget(rows, ctx.supersededBy);
			supersededBy = resolved !== id ? resolved : ctx.supersededBy;
		}

		const targetStatus: MemoryStatus = archived ? "archived" : "active";
		if (prev.status === targetStatus && (!archived || prev.superseded_by === supersededBy)) {
			return {
				ok: false,
				message: t(
					`记忆 #${prev.id} 已经是${archived ? "归档" : "活跃"}状态。`,
					`Memory #${prev.id} is already ${archived ? "archived" : "active"}.`,
				),
			};
		}
		const now = new Date().toISOString();
		const next: Memory = { ...prev, status: targetStatus, updated_at: now };
		if (archived && supersededBy) next.superseded_by = supersededBy;
		else if (!archived) delete next.superseded_by;

		const nextRows = rows.map((r, i) => (i === idx ? next : { ...r }));
		const repointed = archived && supersededBy ? repointSuperseded(nextRows, id, supersededBy, now) : [];

		const action = archived ? "archived" : "restored";
		const verb = archived ? t("归档", "archived") : t("恢复", "restored");
		const supersededNote = archived && supersededBy
			? t(`（被 #${supersededBy} 取代）`, ` (superseded by #${supersededBy})`)
			: "";
		const repointNote =
			repointed.length > 0 && supersededBy
				? t(
						`；已自动将指向 #${id} 的 ${repointed.map(r => `#${r}`).join("、")} 改指向 #${supersededBy}`,
						`; automatically repointed ${repointed.map(r => `#${r}`).join(", ")} from #${id} to #${supersededBy}`,
					)
				: "";
		const detailText = cleanLine(
			[
				ctx.reason ?? "",
				archived && supersededBy ? t(`被 #${supersededBy} 取代`, `Superseded by #${supersededBy}`) : "",
				repointed.length > 0 && supersededBy ? `repoint ${repointed.map(r => `#${r}`).join(",")} -> #${supersededBy}` : "",
			].filter(Boolean).join(t("；", "; ")),
		);
		const commitRes = writeAndCommitMemories(
			paths,
			nextRows,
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
			message: t(
				`已${verb} #${next.id} ${next.title}${supersededNote}${repointNote}${commitRes.sha ? ` (${commitRes.sha})` : ""}`,
				`${verb === "archived" ? "Archived" : "Restored"} #${next.id} ${next.title}${supersededNote}${repointNote}${commitRes.sha ? ` (${commitRes.sha})` : ""}`,
			),
		};
	});
}

/** Carry out a merge on `rows`, or leave them untouched and say why not. */
function mergeRows(config: ClueConfig, rows: Memory[], op: MemoryMergeOperation, now: string, forcePin: boolean): Memory | MemoryBatchSkip {
	const ids = Array.isArray(op.ids) ? [...new Set(op.ids)] : [];
	const refuse = (code: MemoryBatchSkip["code"], message: string, id = ids[0] ?? 0): MemoryBatchSkip => ({ id, code, message });
	if (ids.length < 2) return refuse("invalid", t("合并至少需要两条不同的记忆", "Merging needs at least two different memories"));
	const asOf = op.asOf === undefined ? null : Date.parse(op.asOf);
	if (Number.isNaN(asOf)) return refuse("invalid", t(`asOf 不是有效时间：${op.asOf}`, `asOf is not a valid time: ${op.asOf}`));

	const originals: Memory[] = [];
	for (const id of ids) {
		const row = rows.find(r => r.id === id);
		if (!row) return refuse("missing", t("不存在，整组未合并", "does not exist; nothing was merged"), id);
		if (row.status !== "active") return refuse("invalid", t("已归档，整组未合并", "is archived; nothing was merged"), id);
		if (row.pinned && !forcePin) return refuse("pinned", t("已置顶保护，整组未合并", "is pinned and protected; nothing was merged"), id);
		if (asOf !== null && Date.parse(row.updated_at) > asOf) {
			return refuse("stale", t("读取后被改过，整组未合并", "changed after it was read; nothing was merged"), id);
		}
		originals.push(row);
	}

	const first = originals[0]!;
	const kind = op.kind ?? (originals.every(r => r.kind === first.kind) ? first.kind : undefined);
	if (!isMemoryKind(kind)) {
		return refuse(
			"invalid",
			t("原来几条的类型不同，请写明 kind（preference | decision | pitfall）", "The entries have different kinds; set kind (preference | decision | pitfall)"),
		);
	}
	const scope = normalizeScope(op.scope ?? (originals.every(r => r.scope === first.scope) ? first.scope : ""), "");
	if (!scope) return refuse("invalid", t("原来几条的范围不同，请写明 scope", "The entries have different scopes; set scope"));
	if (op.boundary === undefined && originals.some(r => r.boundary)) {
		return refuse(
			"invalid",
			t(
				'原来有条目写了适用边界，请在 boundary 里写明合并后的边界，确定不要就传 ""',
				'An entry has an applies-to boundary; set boundary for the merged entry, or pass "" to omit it',
			),
		);
	}
	const title = cleanLine(op.title ?? "");
	const body = cleanLine(op.body ?? "");
	if (!title || !body) return refuse("invalid", t("合并后的标题和正文不能为空", "Merged title and body cannot be empty"));

	const boundary = cleanLine(op.boundary ?? "");
	const tags = normalizeTags(op.tags ?? originals.flatMap(r => r.tags));
	const aliases = normalizeTags(originals.flatMap(r => r.aliases ?? []));
	const memPaths = normalizePaths(originals.flatMap(r => r.paths ?? []));
	const evidence = [...new Set(originals.map(r => r.evidence).filter(Boolean))].join(t("；", "; "));
	const reviewBy = originals.map(r => r.expires_at).filter(at => at !== undefined).sort()[0];
	const source = mergedFrom(ids);
	const invalid = validateMemoryFields(config, { title, body, boundary, tags, aliases, paths: memPaths, source, evidence });
	if (invalid) return refuse("invalid", invalid);

	const merged: Memory = {
		id: rows.reduce((max, r) => Math.max(max, r.id), 0) + 1,
		scope,
		kind,
		title,
		body,
		tags,
		pinned: originals.some(r => r.pinned),
		status: "active",
		source,
		// The facts are as old as the entries they came from.
		created_at: originals.map(r => r.created_at).filter(Boolean).sort()[0] ?? now,
		updated_at: now,
		...(boundary ? { boundary } : {}),
		...(memPaths.length > 0 ? { paths: memPaths } : {}),
		...(evidence ? { evidence } : {}),
		...(aliases.length > 0 ? { aliases } : {}),
		...(reviewBy ? { expires_at: reviewBy } : {}),
	};
	const overBudget = checkPinnedBudget(config, rows.filter(r => !ids.includes(r.id)), merged);
	if (overBudget) return refuse("invalid", overBudget);

	for (const row of originals) {
		row.status = "archived";
		row.superseded_by = merged.id;
		row.updated_at = now;
	}
	rows.push(merged);
	return merged;
}

/**
 * Apply an approved batch of tidy operations (rescope / supersede / archive / retitle / merge) in ONE atomic Git commit,
 * so `clue undo` / `memory_undo` can revert the entire batch cleanly without merge conflicts.
 */
export function applyMemoryBatch(
	config: ClueConfig,
	paths: CluePaths,
	operations: readonly MemoryBatchOperation[],
	ctx: { invoker: InvokerInfo; forcePin?: boolean; summary?: string },
): MemoryBatchResult {
	const nothing = { applied: 0, skipped: [], skippedItems: [], changedIds: [] };
	if (isWorkerRole()) return { ok: false, message: workerRefusal(), ...nothing };
	if (operations.length === 0) return { ok: true, message: t("没有需要执行的整理操作。", "No tidy operations to apply."), ...nothing };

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

		const merges: string[] = [];
		const mergedIds = new Set<number>();

		for (const op of operations) {
			if (op.type === "merge") {
				const res = mergeRows(config, rows, op, now, ctx.forcePin === true);
				if ("code" in res) {
					skippedItems.push(res);
					continue;
				}
				byId.set(res.id, res);
				before.set(res.id, res);
				for (const id of [...op.ids, res.id]) {
					changedIds.add(id);
					mergedIds.add(id);
				}
				for (const origId of op.ids) {
					for (const repId of repointSuperseded(rows, origId, res.id, now)) {
						changedIds.add(repId);
						notes.push(`repoint #${repId} -> #${res.id}`);
					}
				}
				merges.push(
					t(
						`合并 ${op.ids.map(id => `#${id}`).join("、")} 为 #${res.id}「${res.title}」`,
						`Merged ${op.ids.map(id => `#${id}`).join(", ")} into #${res.id} "${res.title}"`,
					),
				);
				notes.push(`merge ${op.ids.map(id => `#${id}`).join(" ")} -> #${res.id}: ${res.body}`);
				continue;
			}
			const row = byId.get(op.id);
			if (!row) {
				skip(op.id, "missing", t("不存在", "does not exist"));
				continue;
			}
			if (checkUnchanged(before.get(op.id)!, op.ifUpdatedAt)) {
				skip(op.id, "stale", t("已被改过", "changed since read"));
				continue;
			}
			if (row.pinned && !ctx.forcePin) {
				skip(op.id, "pinned", t("已置顶保护", "pinned and protected"));
				continue;
			}
			if (op.type === "rescope") {
				const toScope = normalizeScope(op.toScope, "");
				if (!toScope) {
					skip(op.id, "invalid", t("目标 scope 为空", "target scope is empty"));
					continue;
				}
				if (row.scope === toScope) {
					skip(op.id, "unchanged", t(`已在 ${toScope}`, `already in ${toScope}`));
					continue;
				}
				const prevScope = row.scope;
				row.scope = toScope;
				row.updated_at = now;
				changedIds.add(row.id);
				notes.push(`rescope #${row.id}: ${prevScope} -> ${toScope}`);
			} else if (op.type === "supersede") {
				if (!Number.isInteger(op.supersededBy) || op.supersededBy <= 0 || op.supersededBy === row.id || !byId.has(op.supersededBy)) {
					skip(op.id, "invalid", t(`取代目标 #${op.supersededBy} 无效`, `invalid supersede target #${op.supersededBy}`));
					continue;
				}
				const resolvedTarget = resolveSupersedeTarget(rows, op.supersededBy);
				const finalTarget = resolvedTarget !== row.id ? resolvedTarget : op.supersededBy;
				if (row.status === "archived" && row.superseded_by === finalTarget) {
					skip(op.id, "unchanged", t(`已归档并指向 #${finalTarget}`, `already archived and points to #${finalTarget}`));
					continue;
				}
				row.status = "archived";
				row.superseded_by = finalTarget;
				row.updated_at = now;
				changedIds.add(row.id);
				notes.push(`supersede #${row.id} -> #${finalTarget}`);
				for (const repId of repointSuperseded(rows, row.id, finalTarget, now)) {
					changedIds.add(repId);
					notes.push(`repoint #${repId} -> #${finalTarget}`);
				}
			} else if (op.type === "archive") {
				if (row.status === "archived") {
					skip(op.id, "unchanged", t("已归档", "already archived"));
					continue;
				}
				row.status = "archived";
				row.updated_at = now;
				changedIds.add(row.id);
				notes.push(`archive #${row.id}`);
			} else if (op.type === "retitle") {
				const title = cleanLine(op.title ?? "");
				const invalid = title ? validateMemoryFields(config, { title }) : t("标题为空", "title is empty");
				if (invalid) {
					skip(op.id, "invalid", invalid);
					continue;
				}
				if (title === row.title) {
					skip(op.id, "unchanged", t("标题没有变化", "title unchanged"));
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
		const skipNote =
			skipped.length > 0
				? t(
						`跳过 ${skipped.length} 项：${skipped.slice(0, 5).join("；")}${skipped.length > 5 ? "等" : ""}`,
						`Skipped ${skipped.length} ${plural(skipped.length, "item", "items")}: ${skipped.slice(0, 5).join("; ")}${skipped.length > 5 ? ", etc." : ""}`,
					)
				: "";
		if (idList.length === 0) {
			return {
				ok: true,
				message: t(
					`没有可执行的实质变更${skipNote ? `（${skipNote}）` : ""}。`,
					`No substantive changes to apply${skipNote ? ` (${skipNote})` : ""}.`,
				),
				applied: 0,
				skipped,
				skippedItems,
				changedIds: [],
			};
		}

		const extraCount = idList.length - mergedIds.size;
		const summary = cleanLine(
			ctx.summary ??
				[
					...merges,
					...(extraCount > 0
						? [
								t(
									`${merges.length > 0 ? "另" : ""}整理 ${extraCount} 条记忆`,
									`tidied ${extraCount} more ${plural(extraCount, "memory", "memories")}`,
								),
							]
						: []),
				].join(t("；", "; ")),
		);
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
			message: t(
				`${merges.length > 0 ? `已${merges.join("；")}。本次共改动` : "已一次性整理"} ${idList.length} 条记忆（#${idList.join(" #")}）${commitRes.sha ? ` (${commitRes.sha})` : ""}；随时可用 \`clue undo\` 一键撤回。${skipNote}`,
				`${merges.length > 0 ? `${merges.join("; ")}. Changed` : "Tidied up"} ${idList.length} ${plural(idList.length, "memory", "memories")} (#${idList.join(" #")})${commitRes.sha ? ` (${commitRes.sha})` : ""}; run \`clue undo\` anytime to revert the whole batch. ${skipNote}`,
			),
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
	if (isWorkerRole()) return { ok: false, message: workerRefusal() };

	return withMemoryLock(paths.lockPath, () => {
		const guardErr = checkWriteGuard(paths);
		if (guardErr) return { ok: false, message: guardErr };

		const strict = readMemoriesStrict(paths);
		if (!strict.ok) return { ok: false, message: strict.message };
		const rows = strict.rows;

		const idx = rows.findIndex(r => r.id === id);
		if (idx === -1) return { ok: false, message: t(`未找到记忆 #${id}。`, `Memory #${id} not found.`) };
		const prev = rows[idx]!;
		const stale = checkUnchanged(prev, ctx.ifUpdatedAt);
		if (stale) return stale;
		if (prev.pinned === pinned) {
			return {
				ok: true,
				memory: prev,
				message: t(
					`记忆 #${id} 已经是${pinned ? "置顶" : "普通"}状态。`,
					`Memory #${id} is already ${pinned ? "pinned" : "regular"}.`,
				),
			};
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
			message: t(
				`已${pinned ? "置顶保护" : "取消置顶"} #${id} ${next.title}${commitRes.sha ? ` (${commitRes.sha})` : ""}`,
				`${pinned ? "Pinned" : "Unpinned"} #${id} ${next.title}${commitRes.sha ? ` (${commitRes.sha})` : ""}`,
			),
		};
	});
}
