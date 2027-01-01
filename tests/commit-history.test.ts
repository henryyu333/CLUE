import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadClueConfig } from "../src/core/index.ts";
import { extractCommits, normalizeCommitSubject } from "../src/recall/commits.ts";
import { commitHistoryReport, queryCommitHistory } from "../src/recall/evidence.ts";
import { indexRecallSessions } from "../src/recall/indexer.ts";
import type { RawToolCall } from "../src/recall/observations.ts";

let root: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "clue-commit-"));
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

const GIT_ENV = {
	...process.env,
	GIT_AUTHOR_NAME: "clue-test",
	GIT_AUTHOR_EMAIL: "clue-test@local",
	GIT_COMMITTER_NAME: "clue-test",
	GIT_COMMITTER_EMAIL: "clue-test@local",
};

function git(repo: string, args: string[]): string {
	return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", env: GIT_ENV }).trim();
}

function commitRepo(repo: string, subject: string, iso: string): string {
	writeFileSync(join(repo, "note.txt"), `${subject} ${iso}\n`, "utf8");
	execFileSync("git", ["-C", repo, "add", "-A"], { stdio: "ignore", env: GIT_ENV });
	execFileSync("git", ["-C", repo, "commit", "-q", "-m", subject], {
		stdio: "ignore",
		env: { ...GIT_ENV, GIT_AUTHOR_DATE: iso, GIT_COMMITTER_DATE: iso },
	});
	return git(repo, ["rev-parse", "HEAD"]);
}

function initRepo(repo: string): string {
	mkdirSync(repo, { recursive: true });
	execFileSync("git", ["init", "-q", "-b", "main", repo], { stdio: "ignore", env: GIT_ENV });
	return commitRepo(repo, "Initial commit", "2026-12-20T09:50:00Z");
}

interface LogCall {
	name?: string;
	args: unknown;
	output?: string;
	error?: string;
	ts?: string;
}

interface LogStep {
	ask: string;
	ts?: string;
	calls?: LogCall[];
}

function writeOmpLog(id: string, cwd: string, steps: LogStep[]): string {
	const lines: unknown[] = [{ type: "session", id, cwd, timestamp: "2026-12-20T09:55:00.000Z" }];
	let n = 0;
	for (const [index, step] of steps.entries()) {
		const ts = step.ts ?? `2026-12-20T10:${String(index).padStart(2, "0")}:00.000Z`;
		lines.push({ type: "message", timestamp: ts, message: { role: "user", content: step.ask } });
		for (const call of step.calls ?? []) {
			const callTs = call.ts ?? ts;
			const callId = `${id}-call-${++n}`;
			lines.push({
				type: "message",
				timestamp: callTs,
				message: { role: "assistant", content: [{ type: "toolCall", id: callId, name: call.name ?? "bash", arguments: call.args }] },
			});
			lines.push({
				type: "message",
				timestamp: callTs,
				message: {
					role: "toolResult",
					toolCallId: callId,
					isError: call.error !== undefined,
					content: [{ type: "text", text: call.error ?? call.output ?? "" }],
				},
			});
		}
	}
	const path = join(root, ".omp", "agent", "sessions", "sample", `2026-12-20T09-55-00-000Z_${id}.jsonl`);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${lines.map(line => JSON.stringify(line)).join("\n")}\n`, "utf8");
	return path;
}

function appendOmpLines(path: string, id: string, steps: LogStep[]): void {
	const lines: unknown[] = [];
	let n = 0;
	for (const [index, step] of steps.entries()) {
		const ts = step.ts ?? `2026-12-20T10:${String(index + 20).padStart(2, "0")}:00.000Z`;
		lines.push({ type: "message", timestamp: ts, message: { role: "user", content: step.ask } });
		for (const call of step.calls ?? []) {
			const callTs = call.ts ?? ts;
			const callId = `${id}-append-${++n}`;
			lines.push({
				type: "message",
				timestamp: callTs,
				message: { role: "assistant", content: [{ type: "toolCall", id: callId, name: call.name ?? "bash", arguments: call.args }] },
			});
			lines.push({
				type: "message",
				timestamp: callTs,
				message: {
					role: "toolResult",
					toolCallId: callId,
					isError: call.error !== undefined,
					content: [{ type: "text", text: call.error ?? call.output ?? "" }],
				},
			});
		}
	}
	appendFileSync(path, `${lines.map(line => JSON.stringify(line)).join("\n")}\n`);
}

function writeClaudeLog(id: string, cwd: string, steps: LogStep[]): string {
	const lines: unknown[] = [];
	let n = 0;
	for (const [index, step] of steps.entries()) {
		const ts = step.ts ?? `2026-12-20T10:${String(index).padStart(2, "0")}:00.000Z`;
		lines.push({ type: "user", cwd, timestamp: ts, message: { role: "user", content: step.ask } });
		for (const call of step.calls ?? []) {
			const callTs = call.ts ?? ts;
			const callId = `${id}-tool-${++n}`;
			const toolName = call.name ?? "Bash";
			lines.push({
				type: "assistant",
				cwd,
				timestamp: callTs,
				message: { role: "assistant", content: [{ type: "tool_use", id: callId, name: toolName, input: call.args }] },
			});
			lines.push({
				type: "user",
				cwd,
				timestamp: callTs,
				message: {
					role: "user",
					content: [{ type: "tool_result", tool_use_id: callId, is_error: call.error !== undefined, content: call.error ?? call.output ?? "" }],
				},
			});
		}
	}
	const path = join(root, ".claude", "projects", "p", `${id}.jsonl`);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${lines.map(line => JSON.stringify(line)).join("\n")}\n`, "utf8");
	return path;
}

function rawCall(overrides: Partial<RawToolCall>): RawToolCall {
	const command = overrides.command ?? (typeof overrides.args === "string" ? "" : "");
	return {
		seq: 1,
		ts: "2026-12-20T10:00:00.000Z",
		tool: "bash",
		args: { command },
		command,
		output: "",
		exitCode: 0,
		failed: false,
		resolved: true,
		eventId: "event-1",
		...overrides,
	};
}

function snapshotTables(dbPath: string) {
	const db = new Database(dbPath, { readonly: true });
	try {
		return {
			sessions: db.query("SELECT * FROM sessions ORDER BY id").all(),
			messages: db.query("SELECT * FROM messages ORDER BY id").all(),
			chunks: db.query("SELECT * FROM message_chunks ORDER BY id").all(),
			tools: db.query("SELECT * FROM tool_events ORDER BY id").all(),
		};
	} finally {
		db.close();
	}
}

describe("extractCommits", () => {
	test("extracts output sha lines and script titles without duplicates or non-commit noise", () => {
		const calls: RawToolCall[] = [
			rawCall({ seq: 2, command: 'git commit -m "Add feature"', output: "[main abc1234] Add feature\n" }),
			rawCall({ seq: 3, command: "git commit -q -am 'Amended title'", output: "" }),
			rawCall({ seq: 4, command: 'git commit -q --message="Equals title"', output: "" }),
			rawCall({ seq: 5, command: "git commit -q -m \"First line\nSecond line\"", output: "" }),
			rawCall({
				seq: 6,
				command: "git commit -q -m \"$(cat <<'EOF'\nHeredoc title\n\nBody line\nEOF\n)\"",
				output: "",
			}),
			rawCall({
				seq: 7,
				tool: "eval",
				args: { code: 'await git.commit("Eval title\\nBody")' },
				command: "",
				output: "",
			}),
			rawCall({ seq: 8, command: 'git commit -m "First -m title" -m "Second -m title"', output: "" }),
			rawCall({ seq: 9, command: "git commit -m \"$TITLE\"", output: "" }),
			rawCall({ seq: 10, command: "git commit -m \"`title`\"", output: "" }),
			rawCall({ seq: 11, command: "git log --grep commit", output: "commit 1234567\nAuthor: sample\n" }),
			rawCall({ seq: 12, command: 'echo "git commit -m Fake"', output: "git commit -m Fake\n" }),
			rawCall({ seq: 13, command: 'git commit -m "Failed title"', output: "[main deadbeef] Failed title\n", failed: true }),
			rawCall({ seq: 14, command: 'git commit -m "Unresolved title"', output: "[main feedface] Unresolved title\n", resolved: false }),
			rawCall({ seq: 15, command: 'git commit -m "Duplicate sha"', output: "[main cafe123] Duplicate sha\n[main cafe123] Duplicate sha (copy)\n" }),
			rawCall({ seq: 16, command: 'git commit -m "Root title"', output: "[main (root-commit) 1111111] Root title\n" }),
			rawCall({ seq: 17, command: 'git commit -m "Detached title"', output: "[detached HEAD 2222222] Detached title\n" }),
			rawCall({ seq: 18, command: 'git commit -m "Root title"', output: "[main 1111111] Root title\n" }),
		];
		const rows = extractCommits(calls);
		expect(rows.map(row => [row.seq, row.sha, row.subject])).toEqual([
			[2, "abc1234", "Add feature"],
			[3, null, "Amended title"],
			[4, null, "Equals title"],
			[5, null, "First line"],
			[6, null, "Heredoc title"],
			[7, null, "Eval title"],
			[8, null, "First -m title"],
			[15, "cafe123", "Duplicate sha"],
			[16, "1111111", "Root title"],
			[17, "2222222", "Detached title"],
			[18, "1111111", "Root title"],
		]);
	});

	test("parses bundled short options and stdin heredocs, and ignores unsupported forms", () => {
		const rows = extractCommits([
			rawCall({ seq: 1, command: 'git commit -qm "quiet title"' }),
			rawCall({ seq: 2, command: 'git commit -qam "quiet all title"' }),
			rawCall({ seq: 3, command: "git commit -amx" }),
			rawCall({ seq: 4, command: 'git commit -qm"x"' }),
			rawCall({ seq: 5, command: 'git commit -m="equals title"' }),
			rawCall({ seq: 6, command: 'git commit -am="am equals title"' }),
			rawCall({ seq: 7, command: 'git commit --message="long equals title"' }),
			rawCall({ seq: 8, command: "git commit -F - <<EOF\nFile title\n\nBody line\nEOF\n" }),
			rawCall({ seq: 9, command: "git commit -F- <<'EOF'\nQuoted delimiter title\nEOF\n" }),
			rawCall({ seq: 10, command: 'git commit -qF - <<"EOF"\nDouble quoted delimiter title\nEOF\n' }),
			rawCall({ seq: 11, command: "git commit --file - <<-EOF\n\tTabbed title\n\tEOF\n" }),
			rawCall({ seq: 12, command: "git commit --file=- <<EOF\n\n\nFirst non-empty after blanks\nEOF\n" }),
			rawCall({ seq: 13, command: "git commit -Sm" }),
			rawCall({ seq: 14, command: "git commit -uno" }),
			rawCall({ seq: 15, command: "git commit -C HEAD" }),
			rawCall({ seq: 16, command: "git commit -qF file" }),
			rawCall({ seq: 17, command: "git commit -F file <<EOF\nUnused body\nEOF\n" }),
			rawCall({ seq: 18, command: 'git commit -F - <<< "Here string title"' }),
			rawCall({ seq: 19, command: "git commit -F - <<EOF\nEOF\n" }),
			rawCall({ seq: 20, command: "bash <<'EOF'\ngit commit -m \"Inside bash heredoc\"\nEOF\n" }),
			rawCall({
				seq: 21,
				command: "git commit -F - <<EOF\nReal file title\ngit commit -m \"Fake nested title\"\nEOF\n",
			}),
		]);
		expect(rows.map(row => [row.seq, row.subject])).toEqual([
			[1, "quiet title"],
			[2, "quiet all title"],
			[3, "x"],
			[4, "x"],
			[5, "equals title"],
			[6, "am equals title"],
			[7, "long equals title"],
			[8, "File title"],
			[9, "Quoted delimiter title"],
			[10, "Double quoted delimiter title"],
			[11, "Tabbed title"],
			[12, "First non-empty after blanks"],
			[20, "Inside bash heredoc"],
			[21, "Real file title"],
		]);
	});

	test("redacts secrets, drops fully redacted sha-less titles, and normalizes titles for matching", () => {
		const token = `ghp_${"a".repeat(36)}`;
		const rows = extractCommits([
			rawCall({ seq: 1, command: `git commit -q -m "rotate ${token}"` }),
			rawCall({ seq: 2, command: `git commit -q -m "${token}"` }),
			rawCall({ seq: 3, command: `git commit -m "private ${token}"`, output: `[main 3333333] private ${token}\n` }),
		]);
		expect(rows).toEqual([
			{ seq: 1, ts: "2026-12-20T10:00:00.000Z", sha: null, subject: "rotate [REDACTED]" },
			{ seq: 3, ts: "2026-12-20T10:00:00.000Z", sha: "3333333", subject: "private [REDACTED]" },
		]);
		expect(normalizeCommitSubject("  fix\n\t the   title  ")).toBe("fix the title");
		expect([...normalizeCommitSubject("界".repeat(250))]).toHaveLength(200);
	});
});

describe("commit history queries", () => {
	test("indexes and queries commits from OMP and Claude logs end to end", () => {
		const repo = join(root, "workspace", "alpha");
		initRepo(repo);
		const ompSha = commitRepo(repo, "Commit from OMP", "2026-12-20T10:00:00Z");
		const claudeSha = commitRepo(repo, "Commit from Claude", "2026-12-20T10:05:00Z");
		writeOmpLog("omp-one", repo, [
			{
				ask: "Please commit the OMP change",
				ts: "2026-12-20T10:00:00.000Z",
				calls: [{ args: { command: 'git commit -m "Commit from OMP"' }, output: `[main ${ompSha.slice(0, 7)}] Commit from OMP\n` }],
			},
		]);
		writeClaudeLog("claude-one", repo, [
			{
				ask: "Please commit the Claude change",
				ts: "2026-12-20T10:05:00.000Z",
				calls: [{ args: { command: 'git commit -m "Commit from Claude"' }, output: `[main ${claudeSha.slice(0, 7)}] Commit from Claude\n` }],
			},
		]);
		const db = join(root, "recall.db");
		indexRecallSessions(db, { homeDir: root, backfill: true });

		const ompWarnings: string[] = [];
		const omp = queryCommitHistory(db, ompSha, repo, { project: "alpha" }, ompWarnings);
		expect(ompWarnings).toEqual([]);
		expect(omp.total).toBe(1);
		expect(omp.commit).toMatchObject({ query: ompSha, sha: ompSha, subject: "Commit from OMP" });
		expect(omp.commit.committedAt?.startsWith("2026-12-20T10:00:00")).toBe(true);
		expect(omp.hits[0]).toMatchObject({
			sessionId: "omp:omp-one",
			harness: "omp",
			project: "alpha",
			match: "sha",
			seq: 1,
			at: "2026-12-20T10:00:00.000Z",
			requests: [{ seq: 1, text: "Please commit the OMP change" }],
		});

		const claudeWarnings: string[] = [];
		const claude = queryCommitHistory(db, claudeSha, repo, { project: "alpha" }, claudeWarnings);
		expect(claudeWarnings).toEqual([]);
		expect(claude.hits[0]).toMatchObject({
			sessionId: "claude:claude-one",
			harness: "claude",
			project: "alpha",
			match: "sha",
			requests: [{ seq: 1, text: "Please commit the Claude change" }],
		});

		const text = commitHistoryReport(db, ompSha, repo, { project: "alpha" }, false);
		expect(text).toContain(`提交 ${ompSha.slice(0, 7)}「Commit from OMP」（2026-12-20）来自 1 场会话：`);
		expect(text).toContain("提交 #1");
		expect(text).toContain("依据: 提交号一致");
		expect(text).toContain("起因: #1 Please commit the OMP change");
		const parsed = JSON.parse(commitHistoryReport(db, ompSha, repo, { project: "alpha" }, true));
		expect(parsed.total).toBe(1);
		expect(parsed.warnings).toEqual([]);
		expect(parsed.hits[0].isCurrent).toBeUndefined();
	});

	test("-q commits match by title within 15 minutes, include the request behind 可以，提交吧, and parse heredocs", () => {
		const repo = join(root, "workspace", "alpha");
		initRepo(repo);
		const firstSha = commitRepo(repo, "Initial commit", "2026-12-20T10:00:00Z");
		const quietSha = commitRepo(repo, "Add the export", "2026-12-20T10:05:00Z");
		const heredocSha = commitRepo(repo, "Heredoc subject", "2026-12-20T10:10:00Z");
		writeOmpLog("quiet", repo, [
			{
				ask: "Initialize the project",
				ts: "2026-12-20T10:00:00.000Z",
				calls: [{ args: { command: 'git commit -m "Initial commit"' }, output: `[main ${firstSha.slice(0, 7)}] Initial commit\n` }],
			},
			{ ask: "Add the export feature", ts: "2026-12-20T10:03:00.000Z" },
			{
				ask: "可以，提交吧",
				ts: "2026-12-20T10:05:00.000Z",
				calls: [{ args: { command: 'git commit -q -m "Add the export"' }, output: "" }],
			},
			{
				ask: "Use a heredoc for the next commit",
				ts: "2026-12-20T10:10:00.000Z",
				calls: [{
					args: { command: "git commit -q -m \"$(cat <<'EOF'\nHeredoc subject\n\nMore details\nEOF\n)\"" },
					output: "",
				}],
			},
		]);
		const db = join(root, "recall.db");
		indexRecallSessions(db, { homeDir: root, backfill: true });

		const warnings: string[] = [];
		const quiet = queryCommitHistory(db, quietSha, repo, { project: "alpha" }, warnings);
		expect(warnings).toEqual([]);
		expect(quiet.total).toBe(1);
		expect(quiet.hits[0]).toMatchObject({ match: "subject", seq: 3, at: "2026-12-20T10:05:00.000Z" });
		expect(quiet.hits[0]!.requests).toEqual([
			{ seq: 2, text: "Add the export feature" },
			{ seq: 3, text: "可以，提交吧" },
		]);
		const text = commitHistoryReport(db, quietSha, repo, { project: "alpha" }, false);
		expect(text).toContain("可能来自 1 场会话：");
		expect(text).toContain("依据: 提交标题一致、时间相近（没有记录到提交号）");
		expect(text).toContain("起因: #2 Add the export feature");
		expect(text).toContain("起因: #3 可以，提交吧");

		const heredoc = queryCommitHistory(db, heredocSha, repo, { project: "alpha" }, []);
		expect(heredoc.total).toBe(1);
		expect(heredoc.hits[0]).toMatchObject({
			match: "subject",
			requests: [{ seq: 4, text: "Use a heredoc for the next commit" }],
		});
	});

	test("sha matches suppress subject-only matches", () => {
		const repo = join(root, "workspace", "alpha");
		initRepo(repo);
		const sha = commitRepo(repo, "Shared subject", "2026-12-20T10:00:00Z");
		writeOmpLog("with-sha", repo, [
			{
				ask: "Commit with visible sha",
				ts: "2026-12-20T10:00:00.000Z",
				calls: [{ args: { command: 'git commit -m "Shared subject"' }, output: `[main ${sha.slice(0, 7)}] Shared subject\n` }],
			},
		]);
		writeOmpLog("without-sha", repo, [
			{
				ask: "Commit quietly with the same title",
				ts: "2026-12-20T10:00:00.000Z",
				calls: [{ args: { command: 'git commit -q -m "Shared subject"' }, output: "" }],
			},
		]);
		const db = join(root, "recall.db");
		indexRecallSessions(db, { homeDir: root, backfill: true });
		const result = queryCommitHistory(db, sha, repo, { project: "alpha" }, []);
		expect(result.total).toBe(1);
		expect(result.hits.map(hit => [hit.sessionId, hit.match])).toEqual([["omp:with-sha", "sha"]]);
	});

	test("matches only within 15 minutes and rejects later same-title commits", () => {
		const repo = join(root, "workspace", "alpha");
		initRepo(repo);
		const sha = commitRepo(repo, "Time bound subject", "2026-12-20T10:00:00Z");
		writeOmpLog("exact", repo, [
			{
				ask: "Exactly fifteen minutes later",
				ts: "2026-12-20T10:15:00.000Z",
				calls: [{ args: { command: 'git commit -q -m "Time bound subject"' }, output: "" }],
			},
		]);
		writeOmpLog("late", repo, [
			{
				ask: "Sixteen minutes later",
				ts: "2026-12-20T10:16:00.000Z",
				calls: [{ args: { command: 'git commit -q -m "Time bound subject"' }, output: "" }],
			},
		]);
		const db = join(root, "recall.db");
		indexRecallSessions(db, { homeDir: root, backfill: true });
		const result = queryCommitHistory(db, sha, repo, { project: "alpha" }, []);
		expect(result.hits.map(hit => hit.sessionId)).toEqual(["omp:exact"]);
	});

	test("finds resolved commits in other projects only when sha and title both agree", () => {
		const repo = join(root, "workspace", "alpha");
		initRepo(repo);
		const sha = commitRepo(repo, "Scoped subject", "2026-12-20T10:00:00Z");
		const mismatchedSha = commitRepo(repo, "Different subject", "2026-12-20T10:01:00Z");
		writeOmpLog("beta-session", join(root, "workspace", "beta"), [
			{
				ask: "Beta project asks for commit",
				ts: "2026-12-20T10:00:00.000Z",
				calls: [{ args: { command: 'git commit -m "Scoped subject"' }, output: `[main ${sha.slice(0, 7)}] Scoped subject\n` }],
			},
			{
				ask: "Same sha with a different title",
				ts: "2026-12-20T10:01:00.000Z",
				calls: [{ args: { command: 'git commit -m "Another title"' }, output: `[main ${mismatchedSha.slice(0, 7)}] Another title\n` }],
			},
		]);
		const db = join(root, "recall.db");
		indexRecallSessions(db, { homeDir: root, backfill: true });
		const found = queryCommitHistory(db, sha, repo, { project: "alpha" }, []);
		expect(found.total).toBe(1);
		expect(found.hits[0]).toMatchObject({ project: "beta", sessionId: "omp:beta-session", match: "sha" });
		expect(queryCommitHistory(db, mismatchedSha, repo, { project: "alpha" }, []).total).toBe(0);
	});

	test("uses title fallback locally first and adopts a single other-project session only", () => {
		const repo = join(root, "workspace", "alpha");
		initRepo(repo);
		const uniqueSha = commitRepo(repo, "Unique fallback", "2026-12-20T10:00:00Z");
		const ambiguousSha = commitRepo(repo, "Ambiguous fallback", "2026-12-20T10:05:00Z");
		writeOmpLog("beta-unique", join(root, "workspace", "beta"), [
			{
				ask: "Quiet unique commit",
				ts: "2026-12-20T10:00:00.000Z",
				calls: [{ args: { command: 'git commit -q -m "Unique fallback"' }, output: "" }],
			},
		]);
		writeOmpLog("beta-ambiguous-1", join(root, "workspace", "beta"), [
			{
				ask: "Quiet ambiguous commit one",
				ts: "2026-12-20T10:05:00.000Z",
				calls: [{ args: { command: 'git commit -q -m "Ambiguous fallback"' }, output: "" }],
			},
		]);
		writeOmpLog("gamma-ambiguous-2", join(root, "workspace", "gamma"), [
			{
				ask: "Quiet ambiguous commit two",
				ts: "2026-12-20T10:05:00.000Z",
				calls: [{ args: { command: 'git commit -q -m "Ambiguous fallback"' }, output: "" }],
			},
		]);
		const db = join(root, "recall.db");
		indexRecallSessions(db, { homeDir: root, backfill: true });
		const unique = queryCommitHistory(db, uniqueSha, repo, { project: "alpha" }, []);
		expect(unique.hits.map(hit => [hit.sessionId, hit.match])).toEqual([["omp:beta-unique", "subject"]]);
		expect(queryCommitHistory(db, ambiguousSha, repo, { project: "alpha" }, []).total).toBe(0);

		// A local match always wins over other-project title matches.
		writeOmpLog("local-wins", repo, [
			{
				ask: "Local quiet commit",
				ts: "2026-12-20T10:05:00.000Z",
				calls: [{ args: { command: 'git commit -q -m "Ambiguous fallback"' }, output: "" }],
			},
		]);
		indexRecallSessions(db, { homeDir: root, backfill: true });
		const local = queryCommitHistory(db, ambiguousSha, repo, { project: "alpha" }, []);
		expect(local.hits.map(hit => hit.sessionId)).toEqual(["omp:local-wins"]);
	});

	test("keeps unresolved prefix queries isolated unless allProjects is set and limits the hint", () => {
		const repo = join(root, "workspace", "alpha");
		initRepo(repo);
		writeOmpLog("beta-prefix", join(root, "workspace", "beta"), [
			{
				ask: "Prefix-only record",
				ts: "2026-12-20T10:00:00.000Z",
				calls: [{ args: { command: 'git commit -m "Unresolved title"' }, output: "[main deadbeef] Unresolved title\n" }],
			},
		]);
		const db = join(root, "recall.db");
		indexRecallSessions(db, { homeDir: root, backfill: true });
		const warnings: string[] = [];
		expect(queryCommitHistory(db, "deadbeef", repo, { project: "alpha" }, warnings).total).toBe(0);
		const hintReport = commitHistoryReport(db, "deadbeef", repo, { project: "alpha" }, false);
		expect(hintReport).toContain("默认只查本项目与全局会话，跨项目需显式放开。");
		const all = queryCommitHistory(db, "deadbeef", repo, { project: "alpha", allProjects: true }, []);
		expect(all.total).toBe(1);
		expect(all.hits[0]?.project).toBe("beta");
	});

	test("reports no user messages explicitly and hides resolved no-match project hint", () => {
		const repo = join(root, "workspace", "alpha");
		initRepo(repo);
		const sha = commitRepo(repo, "Assistant only commit", "2026-12-20T10:00:00Z");
		const emptySha = commitRepo(repo, "No session committed", "2026-12-20T10:05:00Z");
		const log = join(root, ".omp", "agent", "sessions", "sample", "2026-12-20T09-55-00-000Z_assistant-only.jsonl");
		mkdirSync(dirname(log), { recursive: true });
		const lines = [
			{ type: "session", id: "assistant-only", cwd: repo, timestamp: "2026-12-20T09:55:00.000Z" },
			{
				type: "message",
				timestamp: "2026-12-20T10:00:00.000Z",
				message: {
					role: "assistant",
					content: [
						{ type: "text", text: "Working alone" },
						{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: 'git commit -m "Assistant only commit"' } },
					],
				},
			},
			{
				type: "message",
				timestamp: "2026-12-20T10:00:00.000Z",
				message: {
					role: "toolResult",
					toolCallId: "call-1",
					isError: false,
					content: [{ type: "text", text: `[main ${sha.slice(0, 7)}] Assistant only commit\n` }],
				},
			},
		];
		writeFileSync(log, `${lines.map(line => JSON.stringify(line)).join("\n")}\n`, "utf8");
		const db = join(root, "recall.db");
		indexRecallSessions(db, { homeDir: root, backfill: true });
		const hit = queryCommitHistory(db, sha, repo, { project: "alpha" }, []);
		expect(hit.hits[0]?.requests).toEqual([]);
		expect(commitHistoryReport(db, sha, repo, { project: "alpha" }, false)).toContain("起因: 这场会话没有保存用户消息");
		const noMatch = commitHistoryReport(db, emptySha, repo, { project: "alpha" }, false);
		expect(noMatch).not.toContain("默认只查本项目与全局会话");
	});

	test("shows the missing-tools warning only when commit lookup finds nothing", () => {
		const repo = join(root, "workspace", "alpha");
		initRepo(repo);
		const sha = commitRepo(repo, "Warning commit", "2026-12-20T10:00:00Z");
		const missingSha = commitRepo(repo, "Missing session commit", "2026-12-20T10:05:00Z");
		writeOmpLog("warning-session", repo, [
			{
				ask: "Commit that is recorded",
				ts: "2026-12-20T10:00:00.000Z",
				calls: [{ args: { command: 'git commit -m "Warning commit"' }, output: `[main ${sha.slice(0, 7)}] Warning commit\n` }],
			},
		]);
		const db = join(root, "recall.db");
		indexRecallSessions(db, { homeDir: root, backfill: true });
		const raw = new Database(db);
		try {
			raw.exec("UPDATE sessions SET tools_indexed = 0");
		} finally {
			raw.close();
		}
		const foundWarnings: string[] = [];
		expect(queryCommitHistory(db, sha, repo, { project: "alpha" }, foundWarnings).total).toBe(1);
		expect(foundWarnings.join("\n")).not.toContain("没有可用的工具记录");
		const missingWarnings: string[] = [];
		expect(queryCommitHistory(db, missingSha, repo, { project: "alpha" }, missingWarnings).total).toBe(0);
		expect(missingWarnings.join("\n")).toContain("1 场会话没有可用的工具记录");
	});

	test("does not record failed commits or non-commit commands, and scrubs indexed titles", () => {
		const repo = join(root, "workspace", "alpha");
		initRepo(repo);
		const token = `ghp_${"b".repeat(36)}`;
		writeOmpLog("noise", repo, [
			{
				ask: "Failed commit should be ignored",
				ts: "2026-12-20T10:00:00.000Z",
				calls: [{ args: { command: 'git commit -m "Failed title"' }, error: "fatal: commit failed", output: "[main deadbeef] Failed title" }],
			},
			{
				ask: "Log grep is not a commit",
				ts: "2026-12-20T10:01:00.000Z",
				calls: [{ args: { command: "git log --grep commit" }, output: "commit 1234567\nAuthor: sample\n" }],
			},
			{
				ask: "Echo is not a commit",
				ts: "2026-12-20T10:02:00.000Z",
				calls: [{ args: { command: 'echo "git commit -m Fake"' }, output: "git commit -m Fake\n" }],
			},
			{
				ask: "Rotate the credential",
				ts: "2026-12-20T10:03:00.000Z",
				calls: [{ args: { command: `git commit -q -m "rotate ${token}"` }, output: "" }],
			},
		]);
		const db = join(root, "recall.db");
		indexRecallSessions(db, { homeDir: root, backfill: true });
		const raw = new Database(db, { readonly: true });
		try {
			const rows = raw.query("SELECT sha, subject FROM commit_records ORDER BY id").all() as Array<{ sha: string | null; subject: string }>;
			expect(rows).toEqual([{ sha: null, subject: "rotate [REDACTED]" }]);
			expect(JSON.stringify(rows)).not.toContain(token);
		} finally {
			raw.close();
		}
	});

	test("fails safely for inputs that start with a dash instead of passing them as git options", () => {
		const repo = join(root, "workspace", "alpha");
		initRepo(repo);
		const db = join(root, "recall.db");
		indexRecallSessions(db, { homeDir: root, backfill: true });
		expect(() => queryCommitHistory(db, "--help", repo, { project: "alpha" }, [])).toThrow("找不到提交 --help。");
		expect(() => queryCommitHistory(db, "-n", repo, { project: "alpha" }, [])).toThrow("找不到提交 -n。");
	});
});

describe("commit history indexing lifecycle", () => {
	test("resumed indexing appends new commit records without rereading old commits", async () => {
		const repo = join(root, "workspace", "alpha");
		initRepo(repo);
		const firstSha = commitRepo(repo, "First commit", "2026-12-20T10:00:00Z");
		const secondSha = commitRepo(repo, "Second commit", "2026-12-20T10:05:00Z");
		const log = writeOmpLog("resume", repo, [
			{
				ask: "First request",
				ts: "2026-12-20T10:00:00.000Z",
				calls: [{ args: { command: 'git commit -m "First commit"' }, output: `[main ${firstSha.slice(0, 7)}] First commit\n` }],
			},
		]);
		// Large ignored custom line makes the transcript resumable from a saved offset.
		appendFileSync(log, `${JSON.stringify({ type: "custom", data: { pad: "x".repeat(300_000) } })}\n`);
		const db = join(root, "recall.db");
		const first = indexRecallSessions(db, { homeDir: root, backfill: true });
		expect(first.indexedSessions).toBe(1);

		appendOmpLines(log, "resume", [
			{
				ask: "Second request",
				ts: "2026-12-20T10:05:00.000Z",
				calls: [{ args: { command: 'git commit -m "Second commit"' }, output: `[main ${secondSha.slice(0, 7)}] Second commit\n` }],
			},
		]);
		const second = indexRecallSessions(db, { homeDir: root, backfill: true });
		expect(second.indexedMessages).toBe(1);
		const raw = new Database(db, { readonly: true });
		try {
			const rows = raw.query("SELECT session_id, sha, subject FROM commit_records ORDER BY id").all();
			expect(rows).toEqual([
				{ session_id: "omp:resume", sha: firstSha.slice(0, 7), subject: "First commit" },
				{ session_id: "omp:resume", sha: secondSha.slice(0, 7), subject: "Second commit" },
			]);
		} finally {
			raw.close();
		}
	});

	test("upgrade backfill writes only commit_records, preserves existing tables and deleted-log sessions, and scans once", () => {
		const repo = join(root, "workspace", "alpha");
		initRepo(repo);
		const sha = commitRepo(repo, "Backfilled commit", "2026-12-20T10:00:00Z");
		const keptLog = writeOmpLog("kept-log", repo, [
			{ ask: "Add the file", ts: "2026-12-20T09:59:00.000Z", calls: [{ name: "write", args: { path: "src/app.ts" }, output: "ok" }] },
			{
				ask: "Commit the file",
				ts: "2026-12-20T10:00:00.000Z",
				calls: [{ args: { command: 'git commit -m "Backfilled commit"' }, output: `[main ${sha.slice(0, 7)}] Backfilled commit\n` }],
			},
		]);
		const deletedLog = writeOmpLog("deleted-log", repo, [{ ask: "This log will be deleted", ts: "2026-12-20T09:58:00.000Z" }]);
		const db = join(root, "recall.db");
		indexRecallSessions(db, { homeDir: root, backfill: true });
		rmSync(deletedLog);
		const raw = new Database(db);
		try {
			raw.exec("DROP TABLE commit_records; DROP TABLE commit_scan;");
		} finally {
			raw.close();
		}
		const before = snapshotTables(db);
		expect(before.sessions).toHaveLength(2);
		expect(before.tools.length).toBeGreaterThan(0);
		expect(before.chunks.length).toBeGreaterThan(0);
		const warnings: string[] = [];
		const beforeQuery = queryCommitHistory(db, sha, repo, { project: "alpha" }, warnings);
		expect(beforeQuery.total).toBe(0);
		expect(warnings).toContain("以前的会话还没有补录提交记录；运行一次 clue index 即可。");

		const summary = indexRecallSessions(db, { homeDir: root, backfill: true });
		expect(summary.warnings).toEqual([]);
		expect(snapshotTables(db)).toEqual(before);
		const check = new Database(db, { readonly: true });
		let scanTime = "";
		try {
			const rows = check.query("SELECT session_id, sha, subject FROM commit_records ORDER BY id").all();
			expect(rows).toEqual([{ session_id: "omp:kept-log", sha: sha.slice(0, 7), subject: "Backfilled commit" }]);
			const scanRows = check.query("SELECT finished_at FROM commit_scan").all() as Array<{ finished_at: string }>;
			expect(scanRows).toHaveLength(1);
			scanTime = scanRows[0]!.finished_at;
		} finally {
			check.close();
		}
		expect(queryCommitHistory(db, sha, repo, { project: "alpha" }, []).total).toBe(1);

		// Alter the log in place while keeping the indexed size and mtime. A second scan must not read it.
		const keptStat = statSync(keptLog);
		const original = readFileSync(keptLog, "utf8");
		writeFileSync(keptLog, original.replaceAll("Backfilled commit", "Altered! commit!!"), "utf8");
		const restoredMtime = new Date(Math.floor(keptStat.mtimeMs));
		utimesSync(keptLog, restoredMtime, restoredMtime);
		indexRecallSessions(db, { homeDir: root, backfill: true });
		const after = new Database(db, { readonly: true });
		try {
			expect(after.query("SELECT finished_at FROM commit_scan").all()).toEqual([{ finished_at: scanTime }]);
			expect(after.query("SELECT session_id, sha, subject FROM commit_records ORDER BY id").all()).toEqual([
				{ session_id: "omp:kept-log", sha: sha.slice(0, 7), subject: "Backfilled commit" },
			]);
		} finally {
			after.close();
		}
		expect(snapshotTables(db)).toEqual(before);
	});

	test("backfills OpenCode SQL sessions directly from existing session rows", () => {
		const opencodeDir = join(root, ".local", "share", "opencode");
		mkdirSync(opencodeDir, { recursive: true });
		const path = join(opencodeDir, "opencode.db");
		const sql = new Database(path);
		const time = Date.parse("2026-12-20T10:00:00.000Z");
		try {
			sql.exec(`
				CREATE TABLE session_v2 (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, parent_id TEXT, slug TEXT NOT NULL, directory TEXT NOT NULL, title TEXT, version TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL);
				CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
				CREATE TABLE session_part (message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL, type TEXT NOT NULL, call_id TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (message_id, ordinal));
			`);
			sql.query("INSERT INTO session_v2 VALUES ('oc1', 'project', NULL, 'slug', ?, 'SQL session', '2.4.0', ?, ?)").run(
				join(root, "workspace", "alpha"),
				time,
				time,
			);
			sql.query("INSERT INTO session_message VALUES ('m1', 'oc1', 'user', 1, ?, ?, ?)").run(
				time,
				time,
				JSON.stringify({ text: "Please commit from OpenCode" }),
			);
			sql.query("INSERT INTO session_message VALUES ('m2', 'oc1', 'assistant', 2, ?, ?, ?)").run(
				time + 1000,
				time + 1000,
				JSON.stringify({ content: [] }),
			);
			sql.query("INSERT INTO session_part VALUES ('m2', 'oc1', 0, 'tool', 'call-1', ?, ?, ?)").run(
				time + 1000,
				time + 1000,
				JSON.stringify({
					type: "tool",
					id: "call-1",
					name: "shell",
					time: { created: time + 1000, completed: time + 1000 },
					state: {
						status: "completed",
						input: { command: 'git commit -m "SQL commit"' },
						content: [{ type: "text", text: "[main 7777777] SQL commit" }],
						metadata: { exit: 0 },
					},
				}),
			);
		} finally {
			sql.close();
		}
		const db = join(root, "recall.db");
		indexRecallSessions(db, { homeDir: root, backfill: true, projectAliases: {} });
		// Drop only commit records and scan, keeping the indexed session row.
		const raw = new Database(db);
		try {
			raw.exec("DROP TABLE commit_records; DROP TABLE commit_scan;");
		} finally {
			raw.close();
		}
		const before = snapshotTables(db);
		indexRecallSessions(db, { homeDir: root, backfill: true, projectAliases: {} });
		expect(snapshotTables(db)).toEqual(before);
		const check = new Database(db, { readonly: true });
		try {
			expect(check.query("SELECT session_id, sha, subject FROM commit_records ORDER BY id").all()).toEqual([
				{ session_id: "opencode:oc1", sha: "7777777", subject: "SQL commit" },
			]);
			expect(readFileSync(path).length).toBeGreaterThan(0);
		} finally {
			check.close();
		}
	});

	test("re-runs legacy backfill once for new rules, keeps deleted-log commits, and migrates commit_scan.rules", () => {
		const repo = join(root, "workspace", "alpha");
		initRepo(repo);
		const firstSha = commitRepo(repo, "Old rules commit", "2026-12-20T10:00:00Z");
		const keptSha = commitRepo(repo, "Deleted log commit", "2026-12-20T10:05:00Z");
		const quietLog = writeOmpLog("legacy-rules", repo, [
			{
				ask: "Commit quietly with bundled options",
				ts: "2026-12-20T10:05:00.000Z",
				calls: [{ args: { command: 'git commit -qam "Recovered quiet commit"' }, output: "" }],
			},
		]);
		const deletedLog = writeOmpLog("deleted-commit-log", repo, [
			{
				ask: "Commit before the log is deleted",
				ts: "2026-12-20T10:00:00.000Z",
				calls: [{ args: { command: 'git commit -m "Deleted log commit"' }, output: `[main ${keptSha.slice(0, 7)}] Deleted log commit\n` }],
			},
		]);
		const db = join(root, "recall.db");
		indexRecallSessions(db, { homeDir: root, backfill: true });
		rmSync(deletedLog);
		// Simulate an index backfilled by old rules: legacy scan table without `rules`, missing quiet commit, kept deleted-log commit.
		const raw = new Database(db);
		try {
			raw.exec("DROP TABLE commit_scan; CREATE TABLE commit_scan (finished_at TEXT NOT NULL); INSERT INTO commit_scan (finished_at) VALUES ('2026-12-20T10:10:00.000Z');");
			raw.exec("DROP TABLE commit_records; CREATE TABLE commit_records (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, seq INTEGER NOT NULL, ts TEXT NOT NULL, sha TEXT, subject TEXT NOT NULL);");
			raw.query("INSERT INTO commit_records (session_id, seq, ts, sha, subject) VALUES ('omp:deleted-commit-log', 1, '2026-12-20T10:00:00.000Z', ?, 'Deleted log commit')")
				.run(keptSha.slice(0, 7));
		} finally {
			raw.close();
		}
		const warnings: string[] = [];
		const before = queryCommitHistory(db, firstSha, repo, { project: "alpha" }, warnings);
		expect(before.total).toBe(0);
		expect(warnings).toContain("以前的会话还没有补录提交记录；运行一次 clue index 即可。");
		const stillNoRules = new Database(db, { readonly: true });
		try {
			const cols = stillNoRules.query("PRAGMA table_info(commit_scan)").all() as Array<{ name: string }>;
			expect(cols.some(column => column.name === "rules")).toBe(false);
		} finally {
			stillNoRules.close();
		}

		indexRecallSessions(db, { homeDir: root, backfill: true });
		const afterSecond = new Database(db, { readonly: true });
		try {
			const scanRows = afterSecond.query("SELECT finished_at, rules FROM commit_scan ORDER BY rowid").all() as Array<{ rules: number }>;
			expect(scanRows.map(row => row.rules)).toEqual([1, 2]);
			expect(afterSecond.query("SELECT session_id, sha, subject FROM commit_records ORDER BY id").all()).toEqual([
				{ session_id: "omp:deleted-commit-log", sha: keptSha.slice(0, 7), subject: "Deleted log commit" },
				{ session_id: "omp:legacy-rules", sha: null, subject: "Recovered quiet commit" },
			]);
		} finally {
			afterSecond.close();
		}

		// A third run does not read the log again even if it changed in place with the same size and mtime.
		const keptStat = statSync(quietLog);
		const original = readFileSync(quietLog, "utf8");
		writeFileSync(quietLog, original.replace("Recovered quiet commit", "Altered!! quiet commit"), "utf8");
		const restoredMtime = new Date(Math.floor(keptStat.mtimeMs));
		utimesSync(quietLog, restoredMtime, restoredMtime);
		const third = indexRecallSessions(db, { homeDir: root, backfill: true });
		expect(third.warnings).toEqual([]);
		const afterThird = new Database(db, { readonly: true });
		try {
			expect(afterThird.query("SELECT session_id, sha, subject FROM commit_records ORDER BY id").all()).toEqual([
				{ session_id: "omp:deleted-commit-log", sha: keptSha.slice(0, 7), subject: "Deleted log commit" },
				{ session_id: "omp:legacy-rules", sha: null, subject: "Recovered quiet commit" },
			]);
			expect(afterThird.query("SELECT COUNT(*) AS n FROM commit_scan WHERE rules >= 2").get()).toEqual({ n: 1 });
		} finally {
			afterThird.close();
		}
		// An older clue inserting only `finished_at` keeps working on the upgraded table.
		const oldWriter = new Database(db);
		try {
			oldWriter.query("INSERT INTO commit_scan (finished_at) VALUES (?)").run("2026-12-20T11:00:00.000Z");
			expect(oldWriter.query("SELECT rules FROM commit_scan WHERE finished_at = '2026-12-20T11:00:00.000Z'").get()).toEqual({ rules: 1 });
		} finally {
			oldWriter.close();
		}
	});
});

describe("memory_recall commit parameter", () => {
	test("routes commit lookups and rejects mixed query/file/commit arguments over MCP", () => {
		const repo = join(root, "workspace", "alpha");
		initRepo(repo);
		const sha = commitRepo(repo, "MCP commit", "2026-12-20T10:00:00Z");
		writeOmpLog("mcp", repo, [
			{
				ask: "Commit via MCP test",
				ts: "2026-12-20T10:00:00.000Z",
				calls: [{ args: { command: 'git commit -m "MCP commit"' }, output: `[main ${sha.slice(0, 7)}] MCP commit\n` }],
			},
		]);
		const home = join(root, "memory");
		mkdirSync(home, { recursive: true });
		const config = loadClueConfig(home);
		const recallDbPath = join(home, "recall.db");
		indexRecallSessions(recallDbPath, { homeDir: root, backfill: true });
		const env: Record<string, string | undefined> = { ...process.env, HOME: root, USERPROFILE: root, CLUE_HOME: config.home };
		delete env.CLUE_ROLE;
		delete env.CLUE_SESSION;
		delete env.CLUE_HARNESS;
		delete env.CLUE_MODE;
		const call = (args: object, id: number) => ({
			jsonrpc: "2.0",
			id,
			method: "tools/call",
			params: { name: "memory_recall", arguments: { project: "alpha", cwd: repo, ...args } },
		});
		const requests = [
			call({ commit: sha }, 1),
			call({ commit: sha, file: "note.txt" }, 2),
			call({ commit: sha, query: "MCP" }, 3),
			call({}, 4),
		];
		const out = execFileSync(process.execPath, ["src/cli.ts", "mcp"], {
			env,
			encoding: "utf8",
			input: `${requests.map(request => JSON.stringify(request)).join("\n")}\n`,
		})
			.trim()
			.split("\n")
			.map(line => JSON.parse(line));
		const result = (id: number) => out.find(row => row.id === id).result;
		expect(result(1).isError).not.toBe(true);
		expect(result(1).content[0].text).toContain("MCP commit");
		expect(result(1).content[0].text).toContain("Commit via MCP test");
		for (const id of [2, 3, 4]) expect(result(id).isError).toBe(true);
	});
});
