import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFileSync, lockFilesReadOnly, unlockFilesWritable, withMemoryLock } from "./lock.ts";

/** Git-tracked memory files: the single source of truth that undo/restore/integrity checks operate on. */
export const TRUTH_FILENAMES = ["memories.jsonl", "briefs.json"] as const;

const TRUTH_SET = new Set<string>(TRUTH_FILENAMES);

export interface UnauthorizedChangeReport {
	dirty: boolean;
	files: string[];
	diffSummary: string;
}

export interface ParsedMemoryCommit {
	sha: string;
	shortSha: string;
	date: string;
	subject: string;
	body: string;
	action: string;
	id?: number;
	ids?: number[];
	kind?: string;
	scope: string;
	title: string;
	detail?: string;
	harness: string;
	session: string;
	reverts: string[];
}

export interface GitCommitResult {
	ok: boolean;
	sha: string | null;
	error?: string;
}

function git(memDir: string, args: string[]): string {
	// trimEnd only: porcelain status lines start with a significant space (" M file").
	return execFileSync("git", ["-C", memDir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trimEnd();
}

export function ensureMemoryGit(memDir: string): void {
	if (existsSync(join(memDir, ".git"))) return;
	execFileSync("git", ["-C", memDir, "init", "-b", "main"], { stdio: "ignore" });
	execFileSync("git", ["-C", memDir, "config", "user.name", "clue-memory"], { stdio: "ignore" });
	execFileSync("git", ["-C", memDir, "config", "user.email", "clue@local"], { stdio: "ignore" });
	execFileSync("git", ["-C", memDir, "config", "core.autocrlf", "false"], { stdio: "ignore" });
	execFileSync("git", ["-C", memDir, "config", "core.quotepath", "false"], { stdio: "ignore" });
}

/**
 * Commit tracked truth changes in the memory dir and report errors explicitly so callers
 * can roll back disk state instead of leaving an uncommitted dirty file that self-locks writes.
 */
export function commitMemoryGitStrict(
	memDir: string,
	subject: string,
	body: readonly string[] = [],
	trailers: Record<string, string | number | undefined> = {},
	files?: readonly string[],
): GitCommitResult {
	try {
		ensureMemoryGit(memDir);
		if (!files?.length) {
			execFileSync("git", ["-C", memDir, "rm", "--cached", "--quiet", "--ignore-unmatch", "--", "clue.config.json"], { stdio: ["ignore", "ignore", "pipe"] });
			execFileSync("git", ["-C", memDir, "add", "-u", "--", "."], { stdio: ["ignore", "ignore", "pipe"] });
			execFileSync("git", ["-C", memDir, "add", "--force", "--", ".gitignore", "memories.jsonl", "briefs.json"], { stdio: ["ignore", "ignore", "pipe"] });
		} else {
			execFileSync("git", ["-C", memDir, "add", "-A", "--", ...files], { stdio: ["ignore", "ignore", "pipe"] });
		}
		if (!git(memDir, ["status", "--porcelain", ...(files?.length ? ["--", ...files] : [])])) return { ok: true, sha: null };
		const trailerLines = Object.entries(trailers)
			.filter(([, v]) => v !== undefined && String(v).trim() !== "")
			.map(([k, v]) => `${k}: ${String(v).replace(/\r?\n/g, " ").trim()}`);
		const message = [
			subject,
			...(body.length > 0 ? ["", ...body] : []),
			...(trailerLines.length > 0 ? ["", ...trailerLines] : []),
		].join("\n");
		execFileSync("git", ["-C", memDir, "commit", "-q", "-F", "-"], {
			input: message,
			stdio: ["pipe", "ignore", "pipe"],
		});
		return { ok: true, sha: git(memDir, ["rev-parse", "--short", "HEAD"]) };
	} catch (err: unknown) {
		const msg = err instanceof Error ? err.message : String(err);
		return { ok: false, sha: null, error: msg };
	}
}

/**
 * Commit everything in the memory dir (convenience wrapper returning SHA or null).
 */
export function commitMemoryGit(
	memDir: string,
	subject: string,
	body: readonly string[] = [],
	trailers: Record<string, string | number | undefined> = {},
): string | null {
	const res = commitMemoryGitStrict(memDir, subject, body, trailers);
	return res.ok ? res.sha : null;
}

function hasHead(memDir: string): boolean {
	try {
		git(memDir, ["rev-parse", "--verify", "HEAD"]);
		return true;
	} catch {
		return false;
	}
}

function readFileAtGitRef(memDir: string, ref: string, filename: string): string | null {
	try {
		return execFileSync("git", ["-C", memDir, "show", `${ref}:${filename}`], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		});
	} catch {
		return null;
	}
}

/** Fast sentinel: truth files edited (or deleted) outside clue show up as uncommitted git changes. */
export function detectUnauthorizedChanges(memDir: string): UnauthorizedChangeReport {
	try {
		if (!existsSync(join(memDir, ".git")) || !hasHead(memDir)) {
			return { dirty: false, files: [], diffSummary: "" };
		}
		const raw = git(memDir, ["status", "--porcelain", "--", ...TRUTH_FILENAMES]);
		if (!raw) return { dirty: false, files: [], diffSummary: "" };
		const dirtyFiles = raw
			.split(/\r?\n/)
			.map(line => line.slice(3).trim().replace(/^"|"$/g, ""))
			.filter(f => TRUTH_SET.has(f));
		if (dirtyFiles.length === 0) return { dirty: false, files: [], diffSummary: "" };
		let diffSummary = "";
		try {
			diffSummary = git(memDir, ["diff", "--stat", "HEAD", "--", ...dirtyFiles]);
		} catch {
			// ignore
		}
		return { dirty: true, files: dirtyFiles, diffSummary };
	} catch {
		return { dirty: false, files: [], diffSummary: "" };
	}
}

/** Discard edits made to truth files outside clue, returning them to the last committed state. */
export function restoreTruthFiles(memDir: string, readOnly: boolean): { ok: boolean; message: string } {
	return withMemoryLock(join(memDir, ".clue.lock"), () => {
		const report = detectUnauthorizedChanges(memDir);
		if (!report.dirty) return { ok: true, message: "记忆文件与最近一次提交一致，无需还原。" };
		const abs = report.files.map(f => join(memDir, f));
		unlockFilesWritable(abs);
		try {
			execFileSync("git", ["-C", memDir, "checkout", "HEAD", "--", ...report.files], { stdio: "ignore" });
		} catch (err) {
			return { ok: false, message: `还原失败：${err instanceof Error ? err.message : String(err)}` };
		} finally {
			if (readOnly) lockFilesReadOnly(abs);
		}
		return { ok: true, message: `已还原 ${report.files.join(", ")} 到最近一次提交。\n${report.diffSummary}` };
	});
}

/** Commit edits the user deliberately made by hand, so the integrity warning clears. */
export function acceptManualEdits(memDir: string, reason: string, readOnly: boolean): { ok: boolean; message: string } {
	return withMemoryLock(join(memDir, ".clue.lock"), () => {
		const report = detectUnauthorizedChanges(memDir);
		if (!report.dirty) return { ok: true, message: "没有待接受的手动改动。" };
		const res = commitMemoryGitStrict(memDir, `manual: ${reason.trim() || "accept hand edits"}`, [report.diffSummary], {
			"Clue-Harness": "manual",
		});
		if (readOnly) lockFilesReadOnly(report.files.map(f => join(memDir, f)));
		return res.ok && res.sha
			? { ok: true, message: `已接受手动改动（commit ${res.sha}）：${report.files.join(", ")}` }
			: { ok: false, message: `提交失败：${res.error ?? "请检查 git 状态。"}` };
	});
}

export function getRecentMemoryCommits(memDir: string, limit = 5): string[] {
	try {
		if (!existsSync(join(memDir, ".git"))) return [];
		const out = git(memDir, ["log", "--oneline", `-${Math.max(1, limit)}`]);
		return out ? out.split(/\r?\n/) : [];
	} catch {
		return [];
	}
}

export function getHeadSha(memDir: string): string {
	try {
		return git(memDir, ["rev-parse", "HEAD"]);
	} catch {
		return "";
	}
}

function trailerFirst(body: string, name: string): string {
	const re = new RegExp(`^${name}:\\s*(.+)$`, "im");
	const m = body.match(re);
	return m ? m[1]!.trim() : "";
}

function trailerAll(body: string, name: string): string[] {
	const re = new RegExp(`^${name}:\\s*(.+)$`, "gim");
	const out: string[] = [];
	for (const m of body.matchAll(re)) {
		const v = m[1]?.trim();
		if (v) out.push(v);
	}
	return out;
}

export interface CommitQuery {
	sinceSha?: string;
	sinceIso?: string;
	session?: string;
	harness?: string;
	limit?: number;
	/** Exclude commits that were later reverted by a `git revert` or logical undo. Default: true. */
	excludeReverted?: boolean;
}

function parseRawCommitRecord(rec: string): ParsedMemoryCommit | null {
	const clean = rec.trim();
	if (!clean) return null;
	const parts = clean.split("\x1f");
	if (parts.length < 4) return null;
	const [sha, date, subject, body] = [parts[0]!.trim(), parts[1]!.trim(), parts[2]!.trim(), parts[3]!.trim()];

	const reverts: string[] = [];
	for (const m of body.matchAll(/This reverts commit ([0-9a-f]{7,40})\./gi)) {
		reverts.push(m[1]!.toLowerCase());
	}
	for (const r of trailerAll(body, "Clue-Reverts")) {
		reverts.push(r.toLowerCase());
	}

	const action = trailerFirst(body, "Clue-Action");
	const idStr = trailerFirst(body, "Clue-Id");
	const idNum = idStr ? Number.parseInt(idStr, 10) : NaN;
	const idsRaw = trailerFirst(body, "Clue-Ids");
	const ids = idsRaw
		? idsRaw
				.split(",")
				.map(s => Number.parseInt(s.trim(), 10))
				.filter(n => Number.isInteger(n) && n > 0)
		: undefined;

	return {
		sha,
		shortSha: sha.slice(0, 7),
		date,
		subject,
		body,
		action,
		id: Number.isInteger(idNum) ? idNum : undefined,
		ids: ids && ids.length > 0 ? ids : undefined,
		kind: trailerFirst(body, "Clue-Kind") || undefined,
		scope: trailerFirst(body, "Clue-Scope") || "global",
		title: trailerFirst(body, "Clue-Title") || subject.replace(/^memory:\s*/i, ""),
		detail: trailerFirst(body, "Clue-Detail") || undefined,
		harness: trailerFirst(body, "Clue-Harness"),
		session: trailerFirst(body, "Clue-Session"),
		reverts,
	};
}

/**
 * Read structured memory commits from git history (oldest first), optionally filtered by
 * session, harness, or commit range. Automatically hides commits reverted by `clue undo`.
 */
export function queryMemoryCommits(memDir: string, q: CommitQuery = {}): ParsedMemoryCommit[] {
	try {
		if (!existsSync(join(memDir, ".git")) || !hasHead(memDir)) return [];
		const args = ["log", "--reverse", "--format=%H%x1f%aI%x1f%s%x1f%B%x1e"];
		if (q.sinceSha) args.push(`${q.sinceSha}..HEAD`);
		else if (q.sinceIso) args.push(`--since=${q.sinceIso}`);
		else args.push(`-${Math.max(1, q.limit ?? 40)}`);

		const raw = git(memDir, args);
		if (!raw) return [];

		const parsed: ParsedMemoryCommit[] = [];
		const revertedShas = new Set<string>();

		for (const rec of raw.split("\x1e")) {
			const item = parseRawCommitRecord(rec);
			if (!item) continue;
			for (const r of item.reverts) revertedShas.add(r);
			parsed.push(item);
		}

		const wantSession = q.session?.trim() || "";
		const wantHarness = q.harness?.trim().toLowerCase() || "";
		const skipReverted = q.excludeReverted !== false;

		return parsed.filter(c => {
			if (!c.action) return false;
			if (skipReverted) {
				const lower = c.sha.toLowerCase();
				for (const rev of revertedShas) {
					if (lower.startsWith(rev) || rev.startsWith(lower)) return false;
				}
			}
			if (wantSession) return c.session === wantSession;
			if (wantHarness) return c.harness.toLowerCase() === wantHarness;
			return true;
		});
	} catch {
		return [];
	}
}

export interface CommitFilter {
	harness?: string;
	session?: string;
}

/** Compact one-line-per-commit summary of writes since `sinceSha`, used by OMP/pi turn receipts. */
export function describeCommitsSince(memDir: string, sinceSha: string, filter?: CommitFilter): string {
	if (!sinceSha) return "";
	const commits = queryMemoryCommits(memDir, {
		sinceSha,
		session: filter?.session,
		harness: filter?.harness,
		excludeReverted: true,
	});
	if (commits.length === 0) return "";
	const actionWord: Record<string, string> = {
		added: "新增",
		updated: "更新",
		archived: "归档",
		restored: "恢复",
		pinned: "置顶",
		unpinned: "取消置顶",
		brief: "现状",
		"dream-apply": "整理",
		unpack: "导入",
	};
	return commits
		.map(c => {
			const act = actionWord[c.action] ?? c.action;
			const idPart = c.id !== undefined ? ` #${c.id}` : "";
			return `• ${act}${idPart} [${c.scope}] ${c.title} (${c.shortSha})`;
		})
		.join("\n");
}

export function countCommitsSince(memDir: string, sinceIso: string | null): number {
	try {
		if (!existsSync(join(memDir, ".git")) || !hasHead(memDir)) return 0;
		const args = ["rev-list", "--count", "HEAD"];
		if (sinceIso) args.splice(1, 0, `--since=${sinceIso}`);
		const n = Number.parseInt(git(memDir, args), 10);
		return Number.isFinite(n) ? n : 0;
	} catch {
		return 0;
	}
}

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

function tryLogicalUndo(
	memDir: string,
	targetCommit: ParsedMemoryCommit,
	readOnly: boolean,
): { handled: boolean; ok: boolean; message: string; commit?: string } {
	const parentRef = `${targetCommit.sha}^`;

	// 1. Record-level logical undo on memories.jsonl (single record OR atomic dream/unpack batch; 100% conflict-free)
	const targetIds =
		(targetCommit.action === "dream-apply" || targetCommit.action === "unpack") && targetCommit.ids && targetCommit.ids.length > 0
			? targetCommit.ids
			: MEMORY_RECORD_ACTIONS.has(targetCommit.action) && targetCommit.id !== undefined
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
				message: `memories.jsonl 第 ${current.corruptLine} 行 JSON 损坏，已中止撤回以避免覆盖数据；请先运行 \`clue restore\`。`,
			};
		}

		const parentRaw = readFileAtGitRef(memDir, parentRef, "memories.jsonl");
		const parent = parentRaw !== null ? parseJsonlById(parentRaw) : { byId: new Map<number, string>(), corruptLine: null };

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
				message: targetIds.length === 1 ? `记忆 #${targetIds[0]} 已无需重复撤回。` : "该整理提交涉及的记忆已与提交前一致，无需重复撤回。",
			};
		}

		const nextRaw = serializeJsonlById(nextMap);
		atomicWriteFileSync(memPath, nextRaw, { readOnly });
		const isBatch = targetIds.length > 1 || targetCommit.action === "dream-apply" || targetCommit.action === "unpack";
		const batchLabel = targetCommit.action === "unpack" ? "unpack" : "dream";
		const res = commitMemoryGitStrict(
			memDir,
			isBatch
				? `memory: undo ${targetCommit.shortSha} (${batchLabel} ${targetIds.length} items)`
				: `memory: undo ${targetCommit.shortSha} (#${targetIds[0]} ${targetCommit.title})`,
			[`Logical undo of ${targetCommit.sha} (${targetCommit.subject})`],
			{
				"Clue-Reverts": targetCommit.sha,
				...(isBatch ? { "Clue-Ids": targetIds.join(",") } : { "Clue-Id": targetIds[0] }),
				"Clue-Scope": targetCommit.scope,
			},
		);
		if (!res.ok) {
			atomicWriteFileSync(memPath, currentRaw, { readOnly });
			return { handled: true, ok: false, message: `撤回提交失败（已自动回滚文件）：${res.error ?? "未知错误"}` };
		}
		return {
			handled: true,
			ok: true,
			commit: res.sha ?? undefined,
			message: `已撤回记忆提交（${targetCommit.shortSha} ${targetCommit.subject}），生成回滚提交 ${res.sha ?? "(无变更)"}（历史完整保留）。`,
		};
	}

	// 2. Single-project logical undo on briefs.json
	if (targetCommit.action === "brief" && targetCommit.scope && targetCommit.scope !== "global") {
		const briefsPath = join(memDir, "briefs.json");
		const currentRaw = existsSync(briefsPath) ? readFileSync(briefsPath, "utf8") : "{}\n";
		let currentObj: Record<string, unknown>;
		try {
			currentObj = JSON.parse(currentRaw) as Record<string, unknown>;
		} catch {
			return { handled: true, ok: false, message: "briefs.json 损坏，已中止撤回；请先运行 `clue restore`。" };
		}
		const parentRaw = readFileAtGitRef(memDir, parentRef, "briefs.json");
		let parentObj: Record<string, unknown> = {};
		if (parentRaw) {
			try {
				parentObj = JSON.parse(parentRaw) as Record<string, unknown>;
			} catch {
				parentObj = {};
			}
		}

		const nextObj: Record<string, unknown> = { ...currentObj };
		if (Object.prototype.hasOwnProperty.call(parentObj, targetCommit.scope)) {
			nextObj[targetCommit.scope] = parentObj[targetCommit.scope];
		} else {
			delete nextObj[targetCommit.scope];
		}
		const sorted: Record<string, unknown> = {};
		for (const k of Object.keys(nextObj).sort()) sorted[k] = nextObj[k];
		atomicWriteFileSync(briefsPath, `${JSON.stringify(sorted, null, 2)}\n`, { readOnly });
		const res = commitMemoryGitStrict(
			memDir,
			`memory: undo ${targetCommit.shortSha} ([${targetCommit.scope}] brief)`,
			[`Logical undo of ${targetCommit.sha} (${targetCommit.subject})`],
			{
				"Clue-Reverts": targetCommit.sha,
				"Clue-Scope": targetCommit.scope,
			},
		);
		if (!res.ok) {
			atomicWriteFileSync(briefsPath, currentRaw, { readOnly });
			return { handled: true, ok: false, message: `撤回提交失败（已自动回滚文件）：${res.error ?? "未知错误"}` };
		}
		return {
			handled: true,
			ok: true,
			commit: res.sha ?? undefined,
			message: `已撤回项目现状卡提交（${targetCommit.shortSha} ${targetCommit.subject}），生成回滚提交 ${res.sha ?? "(无变更)"}（历史完整保留）。`,
		};
	}

	return { handled: false, ok: false, message: "" };
}

function undoCommitUnlocked(
	memDir: string,
	options?: { targetSha?: string; guardedFiles?: readonly string[]; restoreReadOnly?: boolean },
): { ok: boolean; message: string; commit?: string } {
	const guarded = options?.guardedFiles ?? [];
	const target = options?.targetSha?.trim() || "HEAD";
	const readOnly = options?.restoreReadOnly === true;
	try {
		if (!existsSync(join(memDir, ".git")) || !hasHead(memDir)) {
			return { ok: false, message: "记忆目录尚未初始化 Git，无可撤回记录。" };
		}
		const tampering = detectUnauthorizedChanges(memDir);
		if (tampering.dirty) {
			return {
				ok: false,
				message: `记忆文件有绕过 clue 的未提交改动（${tampering.files.join(", ")}），请先 \`clue restore\` 或 \`clue accept\` 再撤回。`,
			};
		}
		if (countCommitsSince(memDir, null) <= 1) {
			return { ok: false, message: "当前仅剩初始提交，为防止清空记忆，不允许继续 undo。" };
		}

		const raw = git(memDir, ["log", "-1", "--format=%H%x1f%aI%x1f%s%x1f%B%x1e", target]);
		const parsed = parseRawCommitRecord(raw.split("\x1e")[0] ?? "");
		if (parsed) {
			const logical = tryLogicalUndo(memDir, parsed, readOnly);
			if (logical.handled) {
				return { ok: logical.ok, message: logical.message, commit: logical.commit };
			}
		}

		// Fallback to git revert for non-structured / manual commits
		if (guarded.length > 0) unlockFilesWritable(guarded);
		const targetLine = git(memDir, ["log", "-1", "--oneline", target]);
		execFileSync("git", ["-C", memDir, "revert", "--no-edit", target], { stdio: ["ignore", "pipe", "pipe"] });
		const newSha = git(memDir, ["rev-parse", "--short", "HEAD"]);
		return {
			ok: true,
			commit: newSha,
			message: `已撤回记忆提交（${targetLine}），生成回滚提交 ${newSha}（历史完整保留）。`,
		};
	} catch (err: unknown) {
		try {
			execFileSync("git", ["-C", memDir, "revert", "--abort"], { stdio: "ignore" });
		} catch {
			// ignore
		}
		return { ok: false, message: `撤回失败：${err instanceof Error ? err.message : String(err)}` };
	} finally {
		if (readOnly && guarded.length > 0) lockFilesReadOnly(guarded);
	}
}

export function undoMemoryCommit(
	memDir: string,
	options?: { targetSha?: string; guardedFiles?: readonly string[]; restoreReadOnly?: boolean },
): { ok: boolean; message: string; commit?: string } {
	return withMemoryLock(join(memDir, ".clue.lock"), () => undoCommitUnlocked(memDir, options));
}

/** Revert every non-reverted memory commit belonging to a specific session (newest first, conflict-free). */
export function undoSessionCommits(
	memDir: string,
	session: string,
	options?: { guardedFiles?: readonly string[]; restoreReadOnly?: boolean },
): { ok: boolean; message: string; reverted: number } {
	if (!session.trim()) return { ok: false, message: "未检测到当前会话 ID，请使用 `clue undo` 撤回最近一条提交。", reverted: 0 };
	return withMemoryLock(join(memDir, ".clue.lock"), () => {
		const commits = queryMemoryCommits(memDir, { session, excludeReverted: true });
		if (commits.length === 0) {
			return { ok: false, message: "本次对话没有可撤回的记忆提交。", reverted: 0 };
		}
		const guarded = options?.guardedFiles ?? [];
		let count = 0;
		for (const c of [...commits].reverse()) {
			const res = undoCommitUnlocked(memDir, { targetSha: c.sha, guardedFiles: guarded, restoreReadOnly: false });
			if (!res.ok) {
				if (options?.restoreReadOnly && guarded.length > 0) lockFilesReadOnly(guarded);
				return { ok: false, message: `已撤回 ${count} 条，但在撤回 ${c.shortSha} 时失败：${res.message}`, reverted: count };
			}
			count++;
		}
		if (options?.restoreReadOnly && guarded.length > 0) lockFilesReadOnly(guarded);
		return { ok: true, message: `已整批撤回本次对话的 ${count} 条记忆提交（Git 历史完整保留）。`, reverted: count };
	});
}

export const undoLastMemoryCommit = (
	memDir: string,
	options?: { guardedFiles?: readonly string[]; restoreReadOnly?: boolean },
) => undoMemoryCommit(memDir, options);
