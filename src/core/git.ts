import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { lockFilesReadOnly, unlockFilesWritable } from "./lock.ts";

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
	kind?: string;
	scope: string;
	title: string;
	detail?: string;
	harness: string;
	session: string;
	reverts: string[];
}

function git(memDir: string, args: string[]): string {
	// trimEnd only: porcelain status lines start with a significant space (" M file").
	return execFileSync("git", ["-C", memDir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trimEnd();
}

export function ensureMemoryGit(memDir: string): void {
	if (existsSync(join(memDir, ".git"))) return;
	execFileSync("git", ["-C", memDir, "init", "-b", "main"], { stdio: "ignore" });
	execFileSync("git", ["-C", memDir, "config", "user.name", "clue-memory"], { stdio: "ignore" });
	execFileSync("git", ["-C", memDir, "config", "user.email", "clue@local"], { stdio: "ignore" });
}

/**
 * Commit everything in the memory dir. Trailers record structured metadata so session receipts
 * and selective undo stay 100% faithful to git history with zero sidecar drift.
 */
export function commitMemoryGit(
	memDir: string,
	subject: string,
	body: readonly string[] = [],
	trailers: Record<string, string | number | undefined> = {},
): string | null {
	try {
		ensureMemoryGit(memDir);
		execFileSync("git", ["-C", memDir, "add", "-A"], { stdio: "ignore" });
		if (!git(memDir, ["status", "--porcelain"])) return null;
		const trailerLines = Object.entries(trailers)
			.filter(([, v]) => v !== undefined && String(v).trim() !== "")
			.map(([k, v]) => `${k}: ${String(v).replace(/\r?\n/g, " ").trim()}`);
		const message = [
			subject,
			...(body.length > 0 ? ["", ...body] : []),
			...(trailerLines.length > 0 ? ["", ...trailerLines] : []),
		].join("\n");
		execFileSync("git", ["-C", memDir, "commit", "-q", "-F", "-"], { input: message, stdio: ["pipe", "ignore", "ignore"] });
		return git(memDir, ["rev-parse", "--short", "HEAD"]);
	} catch {
		return null;
	}
}

function hasHead(memDir: string): boolean {
	try {
		git(memDir, ["rev-parse", "--verify", "HEAD"]);
		return true;
	} catch {
		return false;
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
			.split("\n")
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
}

/** Commit edits the user deliberately made by hand, so the integrity warning clears. */
export function acceptManualEdits(memDir: string, reason: string, readOnly: boolean): { ok: boolean; message: string } {
	const report = detectUnauthorizedChanges(memDir);
	if (!report.dirty) return { ok: true, message: "没有待接受的手动改动。" };
	const sha = commitMemoryGit(memDir, `manual: ${reason.trim() || "accept hand edits"}`, [report.diffSummary], {
		"Clue-Harness": "manual",
	});
	if (readOnly) lockFilesReadOnly(report.files.map(f => join(memDir, f)));
	return sha
		? { ok: true, message: `已接受手动改动（commit ${sha}）：${report.files.join(", ")}` }
		: { ok: false, message: "提交失败，请检查 git 状态。" };
}

export function getRecentMemoryCommits(memDir: string, limit = 5): string[] {
	try {
		if (!existsSync(join(memDir, ".git"))) return [];
		const out = git(memDir, ["log", "--oneline", `-${Math.max(1, limit)}`]);
		return out ? out.split("\n") : [];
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
	/** Exclude commits that were later reverted by a `git revert`. Default: true. */
	excludeReverted?: boolean;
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
			const clean = rec.trim();
			if (!clean) continue;
			const parts = clean.split("\x1f");
			if (parts.length < 4) continue;
			const [sha, date, subject, body] = [parts[0]!.trim(), parts[1]!.trim(), parts[2]!.trim(), parts[3]!.trim()];

			const reverts: string[] = [];
			for (const m of body.matchAll(/This reverts commit ([0-9a-f]{7,40})\./gi)) {
				reverts.push(m[1]!.toLowerCase());
				revertedShas.add(m[1]!.toLowerCase());
			}
			for (const r of trailerAll(body, "Clue-Reverts")) {
				reverts.push(r.toLowerCase());
				revertedShas.add(r.toLowerCase());
			}

			const action = trailerFirst(body, "Clue-Action");
			const idStr = trailerFirst(body, "Clue-Id");
			const idNum = idStr ? Number.parseInt(idStr, 10) : NaN;

			parsed.push({
				sha,
				shortSha: sha.slice(0, 7),
				date,
				subject,
				body,
				action,
				id: Number.isInteger(idNum) ? idNum : undefined,
				kind: trailerFirst(body, "Clue-Kind") || undefined,
				scope: trailerFirst(body, "Clue-Scope") || "global",
				title: trailerFirst(body, "Clue-Title") || subject.replace(/^memory:\s*/i, ""),
				detail: trailerFirst(body, "Clue-Detail") || undefined,
				harness: trailerFirst(body, "Clue-Harness"),
				session: trailerFirst(body, "Clue-Session"),
				reverts,
			});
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

export function undoMemoryCommit(
	memDir: string,
	options?: { targetSha?: string; guardedFiles?: readonly string[]; restoreReadOnly?: boolean },
): { ok: boolean; message: string; commit?: string } {
	const guarded = options?.guardedFiles ?? [];
	const target = options?.targetSha?.trim() || "HEAD";
	try {
		if (!existsSync(join(memDir, ".git")) || !hasHead(memDir)) {
			return { ok: false, message: "记忆目录尚未初始化 Git，无可撤回记录。" };
		}
		if (countCommitsSince(memDir, null) <= 1) {
			return { ok: false, message: "当前仅剩初始提交，为防止清空记忆，不允许继续 undo。" };
		}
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
		if (options?.restoreReadOnly && guarded.length > 0) lockFilesReadOnly(guarded);
	}
}

/** Revert every non-reverted memory commit belonging to a specific session (newest first). */
export function undoSessionCommits(
	memDir: string,
	session: string,
	options?: { guardedFiles?: readonly string[]; restoreReadOnly?: boolean },
): { ok: boolean; message: string; reverted: number } {
	if (!session.trim()) return { ok: false, message: "未检测到当前会话 ID，请使用 `clue undo` 撤回最近一条提交。", reverted: 0 };
	const commits = queryMemoryCommits(memDir, { session, excludeReverted: true });
	if (commits.length === 0) {
		return { ok: false, message: "本次对话没有可撤回的记忆提交。", reverted: 0 };
	}
	const guarded = options?.guardedFiles ?? [];
	let count = 0;
	for (const c of [...commits].reverse()) {
		const res = undoMemoryCommit(memDir, { targetSha: c.sha, guardedFiles: guarded, restoreReadOnly: false });
		if (!res.ok) {
			if (options?.restoreReadOnly && guarded.length > 0) lockFilesReadOnly(guarded);
			return { ok: false, message: `已撤回 ${count} 条，但在撤回 ${c.shortSha} 时失败：${res.message}`, reverted: count };
		}
		count++;
	}
	if (options?.restoreReadOnly && guarded.length > 0) lockFilesReadOnly(guarded);
	return { ok: true, message: `已整批撤回本次对话的 ${count} 条记忆提交（Git 历史完整保留）。`, reverted: count };
}

export const undoLastMemoryCommit = (
	memDir: string,
	options?: { guardedFiles?: readonly string[]; restoreReadOnly?: boolean },
) => undoMemoryCommit(memDir, options);
