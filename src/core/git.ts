import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { t } from "./i18n.ts";
import { lockFilesReadOnly, unlockFilesWritable, withMemoryLock } from "./lock.ts";
export { undoLastMemoryCommit, undoMemoryCommit, undoSessionCommits } from "./undo.ts";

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
	briefScopes?: string[];
	kind?: string;
	scope: string;
	title: string;
	detail?: string;
	harness: string;
	session: string;
	/** The user's own words behind this write, as passed by the caller. */
	quote?: string;
	/** True when this commit explicitly cleared a previously saved quote. */
	clearQuote?: boolean;
	/** Memory body recorded in this commit (stripped of `[scope] ` prefix), when present. */
	contentBody?: string;
	reverts: string[];
}

export interface GitCommitResult {
	ok: boolean;
	sha: string | null;
	error?: string;
}

export function gitExec(memDir: string, args: string[]): string {
	// trimEnd only: porcelain status lines start with a significant space (" M file").
	return execFileSync("git", ["-C", memDir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trimEnd();
}

function git(memDir: string, args: string[]): string {
	return gitExec(memDir, args);
}

export function ensureMemoryGit(memDir: string): void {
	if (existsSync(join(memDir, ".git"))) return;
	execFileSync("git", ["-C", memDir, "init", "-b", "main"], { stdio: "ignore" });
	execFileSync("git", ["-C", memDir, "config", "user.name", "clue-memory"], { stdio: "ignore" });
	execFileSync("git", ["-C", memDir, "config", "user.email", "clue@local"], { stdio: "ignore" });
	execFileSync("git", ["-C", memDir, "config", "core.autocrlf", "false"], { stdio: "ignore" });
	execFileSync("git", ["-C", memDir, "config", "core.quotepath", "false"], { stdio: "ignore" });
}

function indexMightTrackConfig(memDir: string): boolean {
	try {
		const indexPath = join(memDir, ".git", "index");
		if (!existsSync(indexPath)) return false;
		const buf = readFileSync(indexPath);
		// Index v2/v3 store uncompressed full paths; fall back on v4+ or split/unknown formats.
		const versionOk = buf.length >= 12 && buf[0] === 0x44 && buf[1] === 0x49 && buf[2] === 0x52 && buf[3] === 0x43 && buf[4] === 0 && buf[5] === 0 && buf[6] === 0 && (buf[7] ?? 9) <= 3;
		if (!versionOk) return true;
		return buf.indexOf("clue.config.json") !== -1;
	} catch {
		return true;
	}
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
		const untrackedConfig = indexMightTrackConfig(memDir);
		if (untrackedConfig) {
			execFileSync("git", ["-C", memDir, "rm", "--cached", "--quiet", "--ignore-unmatch", "--", "clue.config.json"], {
				stdio: ["ignore", "ignore", "pipe"],
			});
		}
		if (!files?.length) {
			execFileSync("git", ["-C", memDir, "add", "-u", "--", "."], { stdio: ["ignore", "ignore", "pipe"] });
			execFileSync("git", ["-C", memDir, "add", "--force", "--", ".gitignore", "memories.jsonl", "briefs.json"], {
				stdio: ["ignore", "ignore", "pipe"],
			});
		} else {
			execFileSync("git", ["-C", memDir, "add", "-A", "--force", "--", ...files], {
				stdio: ["ignore", "ignore", "pipe"],
			});
		}
		const trailerLines = Object.entries(trailers)
			.filter(([, v]) => v !== undefined && String(v).trim() !== "")
			.map(([k, v]) => `${k}: ${String(v).replace(/\r?\n/g, " ").trim()}`);
		const message = [
			subject,
			...(body.length > 0 ? ["", ...body] : []),
			...(trailerLines.length > 0 ? ["", ...trailerLines] : []),
		].join("\n");
		try {
			execFileSync("git", ["-C", memDir, "commit", "-q", "-F", "-"], {
				input: message,
				stdio: ["pipe", "ignore", "pipe"],
			});
		} catch (commitErr: unknown) {
			const statusArgs = ["status", "--porcelain", ...(files?.length && !untrackedConfig ? ["--", ...files] : [])];
			if (!git(memDir, statusArgs)) return { ok: true, sha: null };
			throw commitErr;
		}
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

export function resetMemoryGitIndex(memDir: string, files?: readonly string[]): void {
	try {
		if (!existsSync(join(memDir, ".git")) || !hasHead(memDir)) return;
		const args = files?.length ? ["reset", "-q", "HEAD", "--", ...files] : ["reset", "-q", "HEAD"];
		execFileSync("git", ["-C", memDir, ...args], { stdio: "ignore" });
	} catch {
		// Best-effort index rollback
	}
}

export function hasMemoryHead(memDir: string): boolean {
	try {
		const headPath = join(memDir, ".git", "HEAD");
		if (existsSync(headPath)) {
			const head = readFileSync(headPath, "utf8").trim();
			if (head.startsWith("ref: ")) {
				const refPath = join(memDir, ".git", head.slice(5).trim());
				if (existsSync(refPath) && /^[0-9a-f]{40,64}$/i.test(readFileSync(refPath, "utf8").trim())) {
					return true;
				}
			}
		}
		git(memDir, ["rev-parse", "--verify", "HEAD"]);
		return true;
	} catch {
		return false;
	}
}

function hasHead(memDir: string): boolean {
	return hasMemoryHead(memDir);
}

export function readFileAtGitRef(memDir: string, ref: string, filename: string): string | null {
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
		if (!report.dirty) return { ok: true, message: t("记忆文件与最近一次提交一致，无需还原。", "Memory files already match the latest commit; nothing to restore.") };
		const abs = report.files.map(f => join(memDir, f));
		unlockFilesWritable(abs);
		try {
			execFileSync("git", ["-C", memDir, "checkout", "HEAD", "--", ...report.files], { stdio: "ignore" });
		} catch (err) {
			return {
				ok: false,
				message: t(`还原失败：${err instanceof Error ? err.message : String(err)}`, `Restore failed: ${err instanceof Error ? err.message : String(err)}`),
			};
		} finally {
			if (readOnly) lockFilesReadOnly(abs);
		}
		return {
			ok: true,
			message: t(
				`已还原 ${report.files.join(", ")} 到最近一次提交。\n${report.diffSummary}`,
				`Restored ${report.files.join(", ")} to the latest commit.\n${report.diffSummary}`,
			),
		};
	});
}

/** Commit edits the user deliberately made by hand, so the integrity warning clears. */
export function acceptManualEdits(memDir: string, reason: string, readOnly: boolean): { ok: boolean; message: string } {
	return withMemoryLock(join(memDir, ".clue.lock"), () => {
		const report = detectUnauthorizedChanges(memDir);
		if (!report.dirty) return { ok: true, message: t("没有待接受的手动改动。", "No manual changes to accept.") };
		const res = commitMemoryGitStrict(memDir, `manual: ${reason.trim() || "accept hand edits"}`, [report.diffSummary], {
			"Clue-Harness": "manual",
		});
		if (readOnly) lockFilesReadOnly(report.files.map(f => join(memDir, f)));
		return res.ok && res.sha
			? {
					ok: true,
					message: t(
						`已接受手动改动（commit ${res.sha}）：${report.files.join(", ")}`,
						`Accepted manual changes (commit ${res.sha}): ${report.files.join(", ")}`,
					),
				}
			: {
					ok: false,
					message: t(
						`提交失败：${res.error ?? t("请检查 git 状态。", "check git status.")}`,
						`Commit failed: ${res.error ?? t("请检查 git 状态。", "check git status.")}`,
					),
				};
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

export function parseRawCommitRecord(rec: string): ParsedMemoryCommit | null {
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
	const briefsRaw = trailerFirst(body, "Clue-Briefs");
	const briefScopes = briefsRaw
		? briefsRaw
				.split(",")
				.map(s => s.trim().toLowerCase())
				.filter(Boolean)
		: undefined;

	const bodyLines = body.split(/\r?\n/).slice(1);
	let contentBody: string | undefined;
	for (const line of bodyLines) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		const m = trimmed.match(/^\[[^\]]+\]\s+(.+)$/);
		if (m) contentBody = m[1]!.trim();
		break;
	}
	const clearQuoteRaw = trailerFirst(body, "Clue-Quote-Clear").toLowerCase();

	return {
		sha,
		shortSha: sha.slice(0, 7),
		date,
		subject,
		body,
		action,
		id: Number.isInteger(idNum) ? idNum : undefined,
		ids: ids && ids.length > 0 ? ids : undefined,
		briefScopes: briefScopes && briefScopes.length > 0 ? briefScopes : undefined,
		kind: trailerFirst(body, "Clue-Kind") || undefined,
		scope: trailerFirst(body, "Clue-Scope") || "global",
		title: trailerFirst(body, "Clue-Title") || subject.replace(/^memory:\s*/i, ""),
		detail: trailerFirst(body, "Clue-Detail") || undefined,
		harness: trailerFirst(body, "Clue-Harness"),
		session: trailerFirst(body, "Clue-Session"),
		quote: trailerFirst(body, "Clue-Quote") || undefined,
		clearQuote: clearQuoteRaw === "true" || clearQuoteRaw === "1" ? true : undefined,
		contentBody,
		reverts,
	};
}

/**
 * Commits undone by a revert that is itself still in effect. Undoing an undo brings the original back.
 * `commits` must be oldest first.
 */
export function findReverted(commits: readonly ParsedMemoryCommit[]): Map<string, ParsedMemoryCommit> {
	const revertedBy = new Map<string, ParsedMemoryCommit>();
	for (let i = commits.length - 1; i >= 0; i--) {
		const reverter = commits[i]!;
		if (reverter.reverts.length === 0 || revertedBy.has(reverter.sha)) continue;
		for (const ref of reverter.reverts) {
			for (let j = i - 1; j >= 0; j--) {
				if (!commits[j]!.sha.startsWith(ref)) continue;
				revertedBy.set(commits[j]!.sha, reverter);
				break;
			}
		}
	}
	return revertedBy;
}

/** Every commit in the memory repository, oldest first, including reverts and hand edits. */
export function readMemoryLog(memDir: string, range: readonly string[] = []): ParsedMemoryCommit[] {
	if (!existsSync(join(memDir, ".git")) || !hasHead(memDir)) return [];
	const raw = git(memDir, ["log", "--reverse", "--format=%H%x1f%aI%x1f%s%x1f%B%x1e", ...range]);
	return raw.split("\x1e").map(parseRawCommitRecord).filter((c): c is ParsedMemoryCommit => c !== null);
}

/**
 * Read structured memory commits from git history (oldest first), optionally filtered by
 * session, harness, or commit range. Automatically hides commits reverted by `clue undo`.
 */
export function queryMemoryCommits(memDir: string, q: CommitQuery = {}): ParsedMemoryCommit[] {
	try {
		const range: string[] = [];
		if (q.sinceSha) range.push(`${q.sinceSha}..HEAD`);
		else if (q.sinceIso) range.push(`--since=${q.sinceIso}`);
		else if (q.limit !== 0) range.push(`-${Math.max(1, q.limit ?? (q.session ? 500 : 40))}`);

		const parsed = readMemoryLog(memDir, range);
		const reverted = q.excludeReverted === false ? null : findReverted(parsed);

		const wantSession = q.session?.trim() || "";
		const wantHarness = q.harness?.trim().toLowerCase() || "";

		return parsed.filter(c => {
			if (!c.action) return false;
			if (reverted?.has(c.sha)) return false;
			if (wantSession && c.session !== wantSession) return false;
			if (wantHarness && c.harness.toLowerCase() !== wantHarness) return false;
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
		get added() { return t("新增", "added"); },
		get updated() { return t("更新", "updated"); },
		get archived() { return t("归档", "archived"); },
		get restored() { return t("恢复", "restored"); },
		get pinned() { return t("置顶", "pinned"); },
		get unpinned() { return t("取消置顶", "unpinned"); },
		get brief() { return t("现状", "brief"); },
		get "dream-apply"() { return t("整理", "tidied"); },
		get unpack() { return t("导入", "imported"); },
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
