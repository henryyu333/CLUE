import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { rollbackBundledSessions } from "../recall/bundle-io.ts";
import {
	TRUTH_FILENAMES,
	commitMemoryGitStrict,
	countCommitsSince,
	detectUnauthorizedChanges,
	gitExec,
	hasMemoryHead,
	parseRawCommitRecord,
	queryMemoryCommits,
	readFileAtGitRef,
	resetMemoryGitIndex,
	type ParsedMemoryCommit,
} from "./git.ts";
import { plural, t } from "./i18n.ts";
import { atomicWriteFileSync, lockFilesReadOnly, unlockFilesWritable, withMemoryLock } from "./lock.ts";
import { findUnpackManifest, removeUnpackManifest } from "./unpack-manifest.ts";

const MEMORY_RECORD_ACTIONS = new Set(["added", "updated", "archived", "restored", "pinned", "unpinned"]);

function parseJsonlById(content: string): { byId: Map<number, string>; corruptLine: number | null } {
	const byId = new Map<number, string>();
	const lines = content.split(/\r?\n/);
	for (let i = 0; i < lines.length; i++) {
		const trimmed = lines[i]!.trim();
		if (!trimmed) continue;
		try {
			const parsed = JSON.parse(trimmed) as Record<string, unknown>;
			const id = Number(parsed.id);
			if (!Number.isInteger(id)) return { byId, corruptLine: i + 1 };
			byId.set(id, trimmed);
		} catch {
			return { byId, corruptLine: i + 1 };
		}
	}
	return { byId, corruptLine: null };
}

function serializeJsonlById(byId: Map<number, string>): string {
	const sorted = [...byId.entries()].sort((a, b) => a[0] - b[0]).map(([, line]) => line);
	return sorted.length > 0 ? `${sorted.join("\n")}\n` : "";
}

function parseBriefObj(raw: string | null): Record<string, unknown> | null {
	if (raw === null) return {};
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
		return parsed as Record<string, unknown>;
	} catch {
		return null;
	}
}

function serializeBriefObj(obj: Record<string, unknown>): string {
	const sorted: Record<string, unknown> = {};
	for (const k of Object.keys(obj).sort()) sorted[k] = obj[k];
	return `${JSON.stringify(sorted, null, 2)}\n`;
}

function inferChangedBriefScopes(memDir: string, parentRef: string, targetSha: string): string[] {
	const parentObj = parseBriefObj(readFileAtGitRef(memDir, parentRef, "briefs.json")) ?? {};
	const targetObj = parseBriefObj(readFileAtGitRef(memDir, targetSha, "briefs.json")) ?? {};
	const keys = new Set([...Object.keys(parentObj), ...Object.keys(targetObj)]);
	const changed: string[] = [];
	for (const k of keys) {
		if (JSON.stringify(parentObj[k]) !== JSON.stringify(targetObj[k])) changed.push(k);
	}
	return changed.sort();
}

export interface UndoResult {
	ok: boolean;
	message: string;
	commit?: string;
	/** The entry was changed again after the commit being undone. */
	code?: "changed_since";
}

function changedSince(): UndoResult {
	return {
		ok: false,
		code: "changed_since",
		message: t(
			"这条内容后来又被改过，单独撤回会覆盖后来的改动；请先撤回较新的那次。",
			"This entry was changed later; undoing it alone would overwrite those newer changes. Undo the newer change first.",
		),
	};
}

function readCommit(memDir: string, ref: string): ParsedMemoryCommit | null {
	return parseRawCommitRecord(gitExec(memDir, ["log", "-1", "--format=%H%x1f%aI%x1f%s%x1f%B", ref]));
}

/** An undo commit carries no action of its own; undoing it restores what the original commit had written. */
function effectiveAction(memDir: string, commit: ParsedMemoryCommit): string {
	let current: ParsedMemoryCommit | null = commit;
	while (current && !current.action && current.reverts.length > 0) current = readCommit(memDir, current.reverts[0]!);
	return current?.action ?? "";
}

/** `guardLater` refuses to overwrite edits made after `targetCommit`. */
function tryLogicalUndo(
	memDir: string,
	targetCommit: ParsedMemoryCommit,
	readOnly: boolean,
	guardLater: boolean,
): UndoResult & { handled: boolean } {
	const parentRef = `${targetCommit.sha}^`;
	const action = effectiveAction(memDir, targetCommit);
	if (action === "unpack" && !targetCommit.action) {
		return {
			handled: true,
			ok: false,
			message: t(
				"整包导入撤回后不能再恢复；需要的话请重新导入迁移包。",
				"An undone bundle import cannot be restored this way; import the bundle again if needed.",
			),
		};
	}

	// 1. Compound full-bundle unpack undo (Scheme B: memories + briefs + config backup + recall.db sessions)
	if (targetCommit.action === "unpack") {
		const manifestHit = findUnpackManifest(memDir, targetCommit.sha);
		const manifest = manifestHit?.manifest ?? null;
		const targetIds = targetCommit.ids ?? manifest?.addedMemoryIds ?? [];
		const targetBriefScopes =
			targetCommit.briefScopes ??
			manifest?.touchedBriefScopes ??
			inferChangedBriefScopes(memDir, parentRef, targetCommit.sha);

		const memPath = join(memDir, "memories.jsonl");
		const briefsPath = join(memDir, "briefs.json");
		const prevMemRaw = existsSync(memPath) ? readFileSync(memPath, "utf8") : "";
		const prevBriefRaw = existsSync(briefsPath) ? readFileSync(briefsPath, "utf8") : "{}\n";

		let touchedMems = 0;
		let nextMemRaw = prevMemRaw;
		if (targetIds.length > 0) {
			const current = parseJsonlById(prevMemRaw);
			if (current.corruptLine !== null) {
				return {
					handled: true,
					ok: false,
					message: t(
						`memories.jsonl 第 ${current.corruptLine} 行 JSON 损坏，已中止撤回；请先运行 \`clue restore\`。`,
						`memories.jsonl has corrupt JSON on line ${current.corruptLine}; undo stopped. Run \`clue restore\` first.`,
					),
				};
			}
			const parentRaw = readFileAtGitRef(memDir, parentRef, "memories.jsonl");
			const parent = parentRaw !== null ? parseJsonlById(parentRaw) : { byId: new Map<number, string>(), corruptLine: null };
			const nextMap = new Map(current.byId);
			for (const id of targetIds) {
				const prevLine = parent.byId.get(id);
				if (prevLine === undefined) {
					if (nextMap.delete(id)) touchedMems++;
				} else if (nextMap.get(id) !== prevLine) {
					nextMap.set(id, prevLine);
					touchedMems++;
				}
			}
			nextMemRaw = serializeJsonlById(nextMap);
		}

		let touchedBriefs = 0;
		let nextBriefRaw = prevBriefRaw;
		if (targetBriefScopes.length > 0) {
			const currentObj = parseBriefObj(prevBriefRaw);
			if (!currentObj) {
				return {
					handled: true,
					ok: false,
					message: t("briefs.json 损坏，已中止撤回；请先运行 `clue restore`。", "briefs.json is corrupt; undo stopped. Run `clue restore` first."),
				};
			}
			const parentObj = parseBriefObj(readFileAtGitRef(memDir, parentRef, "briefs.json")) ?? {};
			const nextObj: Record<string, unknown> = { ...currentObj };
			for (const scope of targetBriefScopes) {
				const hasParent = Object.prototype.hasOwnProperty.call(parentObj, scope);
				const prevVal = hasParent ? parentObj[scope] : undefined;
				if (JSON.stringify(nextObj[scope]) !== JSON.stringify(prevVal)) {
					if (hasParent) nextObj[scope] = prevVal;
					else delete nextObj[scope];
					touchedBriefs++;
				}
			}
			nextBriefRaw = serializeBriefObj(nextObj);
		}

		const hasNonGitUndo = Boolean(
			manifest &&
				(manifest.configChanged ||
					manifest.addedRecallSessionIds.length > 0 ||
					manifest.replacedRecallSessions.length > 0),
		);

		if (touchedMems === 0 && touchedBriefs === 0 && !hasNonGitUndo) {
			return {
				handled: true,
				ok: false,
				message: t(
					"该迁移包导入的记忆、现状卡、配置与原话均已与导入前一致，无需重复撤回。",
					"The memories, project briefs, config, and conversations imported by this bundle already match their pre-import state; nothing to undo.",
				),
			};
		}

		let commitSha: string | undefined;
		if (touchedMems > 0 || touchedBriefs > 0) {
			if (touchedMems > 0) atomicWriteFileSync(memPath, nextMemRaw, { readOnly });
			if (touchedBriefs > 0) atomicWriteFileSync(briefsPath, nextBriefRaw, { readOnly });
			const res = commitMemoryGitStrict(
				memDir,
				`memory: undo ${targetCommit.shortSha} (unpack ${touchedMems} memories, ${touchedBriefs} briefs)`,
				[`Full-bundle logical undo of ${targetCommit.sha} (${targetCommit.subject})`],
				{
					"Clue-Reverts": targetCommit.sha,
					...(targetIds.length > 0 ? { "Clue-Ids": targetIds.join(",") } : {}),
					...(targetBriefScopes.length > 0 ? { "Clue-Briefs": targetBriefScopes.join(",") } : {}),
					"Clue-Scope": "global",
				},
				["memories.jsonl", "briefs.json"],
			);
			if (!res.ok) {
				if (touchedMems > 0) atomicWriteFileSync(memPath, prevMemRaw, { readOnly });
				if (touchedBriefs > 0) atomicWriteFileSync(briefsPath, prevBriefRaw, { readOnly });
				resetMemoryGitIndex(memDir, ["memories.jsonl", "briefs.json"]);
				return {
					handled: true,
					ok: false,
					message: t(
						`撤回提交失败（已自动回滚文件）：${res.error ?? t("未知错误", "unknown error")}`,
						`Undo commit failed (files were rolled back): ${res.error ?? t("未知错误", "unknown error")}`,
					),
				};
			}
			commitSha = res.sha ?? undefined;
		} else {
			// Record an empty-diff revert marker commit only when non-Git artifacts are being rolled back
			// so queryMemoryCommits / undo knows this unpack was already undone.
			try {
				const msg = [
					`memory: undo ${targetCommit.shortSha} (unpack non-git artifacts)`,
					"",
					`Full-bundle logical undo of ${targetCommit.sha} (${targetCommit.subject})`,
					"",
					`Clue-Reverts: ${targetCommit.sha}`,
					"Clue-Scope: global",
				].join("\n");
				execFileSync("git", ["-C", memDir, "commit", "--allow-empty", "-q", "-F", "-"], {
					input: msg,
					stdio: ["pipe", "ignore", "pipe"],
				});
				commitSha = gitExec(memDir, ["rev-parse", "--short", "HEAD"]);
			} catch {
				// Non-fatal if allow-empty fails
			}
		}

		// Roll back non-Git bundle artifacts cleanly (config backup + imported recall.db sessions)
		let configRestored = false;
		let recallRemoved = 0;
		let recallRestored = 0;
		if (manifest) {
			if (manifest.configChanged) {
				const cfgPath = join(memDir, "clue.config.json");
				if (manifest.configExistedBefore && typeof manifest.previousConfigRaw === "string") {
					atomicWriteFileSync(cfgPath, manifest.previousConfigRaw);
					configRestored = true;
				} else if (!manifest.configExistedBefore && existsSync(cfgPath)) {
					rmSync(cfgPath, { force: true });
					configRestored = true;
				}
			}
			if (manifest.addedRecallSessionIds.length > 0 || manifest.replacedRecallSessions.length > 0) {
				const recallRes = rollbackBundledSessions(
					join(memDir, "recall.db"),
					{
						addedSessionIds: manifest.addedRecallSessionIds,
						replacedSessions: manifest.replacedRecallSessions,
					},
					{ lockPath: join(memDir, ".recall.lock") },
				);
				recallRemoved = recallRes.removed;
				recallRestored = recallRes.restored;
			}
			if (manifestHit) removeUnpackManifest(manifestHit.path);
		}

		const parts: string[] = [];
		if (touchedMems > 0) {
			parts.push(
				t(
					`还原 ${touchedMems} 条记忆`,
					`restored ${touchedMems} ${plural(touchedMems, "memory", "memories")}`,
				),
			);
		}
		if (touchedBriefs > 0) {
			parts.push(
				t(
					`还原 ${touchedBriefs} 张现状卡`,
					`restored ${touchedBriefs} project ${plural(touchedBriefs, "brief", "briefs")}`,
				),
			);
		}
		if (configRestored) parts.push(t("还原个人配置", "restored personal config"));
		if (recallRemoved > 0 || recallRestored > 0) {
			parts.push(
				t(
					`回滚原话（移除 ${recallRemoved} 场${recallRestored > 0 ? `、恢复 ${recallRestored} 场` : ""}）`,
					`rolled back conversations (removed ${recallRemoved}, restored ${recallRestored})`,
				),
			);
		}
		const detail = parts.length > 0 ? t(`：${parts.join("、")}`, `: ${parts.join(", ")}`) : "";
		return {
			handled: true,
			ok: true,
			commit: commitSha,
			message: t(
				`已整包撤回迁移导入（${targetCommit.shortSha}）${detail}，生成回滚提交 ${commitSha ?? "(无变更)"}（历史完整保留）。`,
				`Undid the bundle import (${targetCommit.shortSha})${detail}; created rollback commit ${commitSha ?? "(no changes)"} (full history preserved).`,
			),
		};
	}

	// 2. Record-level logical undo on memories.jsonl (single record OR atomic dream batch; 100% conflict-free)
	const targetIds =
		action === "dream-apply" && targetCommit.ids && targetCommit.ids.length > 0
			? targetCommit.ids
			: MEMORY_RECORD_ACTIONS.has(action) && targetCommit.id !== undefined
				? [targetCommit.id]
				: [];

	if (targetIds.length > 0) {
		const memPath = join(memDir, "memories.jsonl");
		const currentRaw = existsSync(memPath) ? readFileSync(memPath, "utf8") : "";
		const current = parseJsonlById(currentRaw);
		if (current.corruptLine !== null) {
			return {
				handled: true,
				ok: false,
				message: t(
					`memories.jsonl 第 ${current.corruptLine} 行 JSON 损坏，已中止撤回以避免覆盖数据；请先运行 \`clue restore\`。`,
					`memories.jsonl has corrupt JSON on line ${current.corruptLine}; undo stopped to avoid overwriting data. Run \`clue restore\` first.`,
				),
			};
		}

		const parentRaw = readFileAtGitRef(memDir, parentRef, "memories.jsonl");
		const parent = parentRaw !== null ? parseJsonlById(parentRaw) : { byId: new Map<number, string>(), corruptLine: null };

		if (guardLater) {
			const written = parseJsonlById(readFileAtGitRef(memDir, targetCommit.sha, "memories.jsonl") ?? "");
			if (targetIds.some(id => current.byId.get(id) !== written.byId.get(id))) return { handled: true, ...changedSince() };
		}

		const nextMap = new Map(current.byId);
		let touched = 0;
		for (const id of targetIds) {
			const prevLine = parent.byId.get(id);
			if (prevLine === undefined) {
				if (nextMap.delete(id)) touched++;
			} else if (nextMap.get(id) !== prevLine) {
				nextMap.set(id, prevLine);
				touched++;
			}
		}
		if (touched === 0) {
			return {
				handled: true,
				ok: false,
				message:
					targetIds.length === 1
						? t(`记忆 #${targetIds[0]} 已无需重复撤回。`, `Memory #${targetIds[0]} is already back to its pre-commit state; nothing to undo.`)
						: t(
								"该整理提交涉及的记忆已与提交前一致，无需重复撤回。",
								"The memories in this tidy commit already match their pre-commit state; nothing to undo.",
							),
			};
		}

		const nextRaw = serializeJsonlById(nextMap);
		atomicWriteFileSync(memPath, nextRaw, { readOnly });
		const isBatch = targetIds.length > 1 || action === "dream-apply";
		const res = commitMemoryGitStrict(
			memDir,
			isBatch
				? `memory: undo ${targetCommit.shortSha} (dream ${targetIds.length} items)`
				: `memory: undo ${targetCommit.shortSha} (#${targetIds[0]} ${targetCommit.title})`,
			[`Logical undo of ${targetCommit.sha} (${targetCommit.subject})`],
			{
				"Clue-Reverts": targetCommit.sha,
				...(isBatch ? { "Clue-Ids": targetIds.join(",") } : { "Clue-Id": targetIds[0] }),
				"Clue-Scope": targetCommit.scope,
			},
			["memories.jsonl"],
		);
		if (!res.ok) {
			atomicWriteFileSync(memPath, currentRaw, { readOnly });
			resetMemoryGitIndex(memDir, ["memories.jsonl"]);
			return {
				handled: true,
				ok: false,
				message: t(
					`撤回提交失败（已自动回滚文件）：${res.error ?? t("未知错误", "unknown error")}`,
					`Undo commit failed (files were rolled back): ${res.error ?? t("未知错误", "unknown error")}`,
				),
			};
		}
		return {
			handled: true,
			ok: true,
			commit: res.sha ?? undefined,
			message: t(
				`已撤回记忆提交（${targetCommit.shortSha} ${targetCommit.subject}），生成回滚提交 ${res.sha ?? "(无变更)"}（历史完整保留）。`,
				`Undid memory commit (${targetCommit.shortSha} ${targetCommit.subject}); created rollback commit ${res.sha ?? "(no changes)"} (full history preserved).`,
			),
		};
	}

	// 3. Single-project logical undo on briefs.json
	if (action === "brief" && targetCommit.scope && targetCommit.scope !== "global") {
		const briefsPath = join(memDir, "briefs.json");
		const currentRaw = existsSync(briefsPath) ? readFileSync(briefsPath, "utf8") : "{}\n";
		const currentObj = parseBriefObj(currentRaw);
		if (!currentObj) {
			return {
				handled: true,
				ok: false,
				message: t("briefs.json 损坏，已中止撤回；请先运行 `clue restore`。", "briefs.json is corrupt; undo stopped. Run `clue restore` first."),
			};
		}
		const parentObj = parseBriefObj(readFileAtGitRef(memDir, parentRef, "briefs.json")) ?? {};
		if (guardLater) {
			const written = parseBriefObj(readFileAtGitRef(memDir, targetCommit.sha, "briefs.json")) ?? {};
			if (JSON.stringify(currentObj[targetCommit.scope]) !== JSON.stringify(written[targetCommit.scope])) {
				return { handled: true, ...changedSince() };
			}
		}
		const hasParent = Object.prototype.hasOwnProperty.call(parentObj, targetCommit.scope);
		const prevVal = hasParent ? parentObj[targetCommit.scope] : undefined;
		if (JSON.stringify(currentObj[targetCommit.scope]) === JSON.stringify(prevVal)) {
			return {
				handled: true,
				ok: false,
				message: t(
					`项目 [${targetCommit.scope}] 现状卡已与提交前一致，无需重复撤回。`,
					`Project [${targetCommit.scope}] brief already matches its pre-commit state; nothing to undo.`,
				),
			};
		}

		const nextObj: Record<string, unknown> = { ...currentObj };
		if (hasParent) nextObj[targetCommit.scope] = prevVal;
		else delete nextObj[targetCommit.scope];
		atomicWriteFileSync(briefsPath, serializeBriefObj(nextObj), { readOnly });
		const res = commitMemoryGitStrict(
			memDir,
			`memory: undo ${targetCommit.shortSha} ([${targetCommit.scope}] brief)`,
			[`Logical undo of ${targetCommit.sha} (${targetCommit.subject})`],
			{
				"Clue-Reverts": targetCommit.sha,
				"Clue-Scope": targetCommit.scope,
			},
			["briefs.json"],
		);
		if (!res.ok) {
			atomicWriteFileSync(briefsPath, currentRaw, { readOnly });
			resetMemoryGitIndex(memDir, ["briefs.json"]);
			return {
				handled: true,
				ok: false,
				message: t(
					`撤回提交失败（已自动回滚文件）：${res.error ?? t("未知错误", "unknown error")}`,
					`Undo commit failed (files were rolled back): ${res.error ?? t("未知错误", "unknown error")}`,
				),
			};
		}
		return {
			handled: true,
			ok: true,
			commit: res.sha ?? undefined,
			message: t(
				`已撤回项目现状卡提交（${targetCommit.shortSha} ${targetCommit.subject}），生成回滚提交 ${res.sha ?? "(无变更)"}（历史完整保留）。`,
				`Undid project brief commit (${targetCommit.shortSha} ${targetCommit.subject}); created rollback commit ${res.sha ?? "(no changes)"} (full history preserved).`,
			),
		};
	}

	return { handled: false, ok: false, message: "" };
}

function undoCommitUnlocked(
	memDir: string,
	options?: { targetSha?: string; guardedFiles?: readonly string[]; restoreReadOnly?: boolean; guardLater?: boolean },
): UndoResult {
	const guarded =
		options?.guardedFiles && options.guardedFiles.length > 0
			? options.guardedFiles
			: TRUTH_FILENAMES.map(f => join(memDir, f));
	const target = options?.targetSha?.trim() || "HEAD";
	const readOnly = options?.restoreReadOnly === true;
	try {
		if (!existsSync(join(memDir, ".git")) || !hasMemoryHead(memDir)) {
			return { ok: false, message: t("记忆目录尚未初始化 Git，无可撤回记录。", "The memory directory has no Git history yet; nothing to undo.") };
		}
		const tampering = detectUnauthorizedChanges(memDir);
		if (tampering.dirty) {
			return {
				ok: false,
				message: t(
					`记忆文件有绕过 clue 的未提交改动（${tampering.files.join(", ")}），请先 \`clue restore\` 或 \`clue accept\` 再撤回。`,
					`Memory files have uncommitted changes made outside clue (${tampering.files.join(", ")}); run \`clue restore\` or \`clue accept\` before undoing.`,
				),
			};
		}
		if (countCommitsSince(memDir, null) <= 1) {
			return {
				ok: false,
				message: t(
					"当前仅剩初始提交，为防止清空记忆，不允许继续 undo。",
					"Only the initial commit remains; undo is blocked to protect the memory store from being emptied.",
				),
			};
		}

		const parsed = readCommit(memDir, target);
		if (parsed) {
			const { handled, ...result } = tryLogicalUndo(memDir, parsed, readOnly, options?.guardLater === true);
			if (handled) return result;
		}

		// Fallback to git revert for non-structured / manual commits
		if (guarded.length > 0) unlockFilesWritable(guarded);
		const targetLine = gitExec(memDir, ["log", "-1", "--oneline", target]);
		execFileSync("git", ["-C", memDir, "revert", "--no-edit", target], { stdio: ["ignore", "pipe", "pipe"] });
		const newSha = gitExec(memDir, ["rev-parse", "--short", "HEAD"]);
		return {
			ok: true,
			commit: newSha,
			message: t(
				`已撤回记忆提交（${targetLine}），生成回滚提交 ${newSha}（历史完整保留）。`,
				`Undid memory commit (${targetLine}); created rollback commit ${newSha} (full history preserved).`,
			),
		};
	} catch (err: unknown) {
		try {
			execFileSync("git", ["-C", memDir, "revert", "--abort"], { stdio: "ignore" });
		} catch {
			// ignore
		}
		return {
			ok: false,
			message: t(`撤回失败：${err instanceof Error ? err.message : String(err)}`, `Undo failed: ${err instanceof Error ? err.message : String(err)}`),
		};
	} finally {
		if (readOnly && guarded.length > 0) lockFilesReadOnly(guarded);
	}
}

export function undoMemoryCommit(
	memDir: string,
	options?: { targetSha?: string; guardedFiles?: readonly string[]; restoreReadOnly?: boolean },
): UndoResult {
	return withMemoryLock(join(memDir, ".clue.lock"), () =>
		undoCommitUnlocked(memDir, { ...options, guardLater: Boolean(options?.targetSha) }),
	);
}

/**
 * Entries of this session that someone else edited in between or afterwards. Replays the undo on paper,
 * newest commit first: every commit must find exactly the content it wrote.
 */
function findForeignEdits(memDir: string, newestFirst: readonly ParsedMemoryCommit[]): string[] {
	const readLines = (ref: string) => parseJsonlById(readFileAtGitRef(memDir, ref, "memories.jsonl") ?? "").byId;
	const readBriefs = (ref: string) => parseBriefObj(readFileAtGitRef(memDir, ref, "briefs.json")) ?? {};
	const lines = readLines("HEAD");
	const briefs = readBriefs("HEAD");
	const out = new Set<string>();
	for (const c of newestFirst) {
		const ids = c.ids ?? (c.id !== undefined ? [c.id] : []);
		if (ids.length > 0) {
			const written = readLines(c.sha);
			const before = readLines(`${c.sha}^`);
			for (const id of ids) {
				if (lines.get(id) !== written.get(id)) out.add(`#${id}`);
				const prev = before.get(id);
				if (prev === undefined) lines.delete(id);
				else lines.set(id, prev);
			}
		}
		const scopes = c.briefScopes ?? (c.action === "brief" ? [c.scope] : []);
		if (scopes.length > 0) {
			const written = readBriefs(c.sha);
			const before = readBriefs(`${c.sha}^`);
			for (const scope of scopes) {
				if (JSON.stringify(briefs[scope]) !== JSON.stringify(written[scope])) {
					out.add(t(`[${scope}] 现状卡`, `[${scope}] project brief`));
				}
				briefs[scope] = before[scope];
			}
		}
	}
	return [...out];
}

/** Revert every non-reverted memory commit of one session, or nothing when another session edited the same entries. */
export function undoSessionCommits(
	memDir: string,
	session: string,
	options?: { guardedFiles?: readonly string[]; restoreReadOnly?: boolean },
): { ok: boolean; message: string; reverted: number; code?: "changed_since" } {
	if (!session.trim()) {
		return {
			ok: false,
			message: t(
				"未检测到当前会话 ID，请使用 `clue undo` 撤回最近一条提交。",
				"No current session id was detected; use `clue undo` to undo the latest commit.",
			),
			reverted: 0,
		};
	}
	return withMemoryLock(join(memDir, ".clue.lock"), () => {
		const commits = queryMemoryCommits(memDir, { session, excludeReverted: true, limit: 0 });
		if (commits.length === 0) {
			return {
				ok: false,
				message: t("本次对话没有可撤回的记忆提交。", "This conversation has no memory commits to undo."),
				reverted: 0,
			};
		}
		const newestFirst = [...commits].reverse();
		const foreign = findForeignEdits(memDir, newestFirst);
		if (foreign.length > 0) {
			return {
				ok: false,
				code: "changed_since",
				message: t(
					`${foreign.join("、")} 还被其他对话改过，整批撤回会覆盖那些改动，所以没有撤回任何内容；请用 \`clue changes\` 查看后逐条撤回。`,
					`Other conversations also changed ${foreign.join(", ")}; undoing the whole batch would overwrite those changes, so nothing was undone. Inspect with \`clue changes\` and undo one by one.`,
				),
				reverted: 0,
			};
		}
		const guarded = options?.guardedFiles ?? [];
		let count = 0;
		for (const c of newestFirst) {
			const res = undoCommitUnlocked(memDir, { targetSha: c.sha, guardedFiles: guarded, restoreReadOnly: false });
			if (!res.ok) {
				if (options?.restoreReadOnly && guarded.length > 0) lockFilesReadOnly(guarded);
				return {
					ok: false,
					message: t(
						`已撤回 ${count} 条，但在撤回 ${c.shortSha} 时失败：${res.message}`,
						`Undid ${count} ${plural(count, "commit", "commits")}, but undoing ${c.shortSha} failed: ${res.message}`,
					),
					reverted: count,
				};
			}
			count++;
		}
		if (options?.restoreReadOnly && guarded.length > 0) lockFilesReadOnly(guarded);
		return {
			ok: true,
			message: t(
				`已整批撤回本次对话的 ${count} 条记忆提交（Git 历史完整保留）。`,
				`Undid all ${count} memory ${plural(count, "commit", "commits")} from this conversation (full Git history preserved).`,
			),
			reverted: count,
		};
	});
}

export const undoLastMemoryCommit = (
	memDir: string,
	options?: { guardedFiles?: readonly string[]; restoreReadOnly?: boolean },
) => undoMemoryCommit(memDir, options);
