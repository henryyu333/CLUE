import { describe, expect, test } from "bun:test";
import type { Memory } from "../src/core/memory-store.ts";
import type { ObservedSession, ToolObservation } from "../src/recall/observations.ts";
import {
	findRecurringProblems,
	formatErrorHistory,
	formatRecurringProblems,
	queryErrorHistory,
} from "../src/recall/recurrence.ts";

function ev(
	id: string,
	seq: number,
	command: string,
	error: string | null,
	extra: Partial<ToolObservation> = {},
): ToolObservation {
	return {
		seq,
		ts: `2026-12-18T08:00:${String(seq).padStart(2, "0")}.000Z`,
		command,
		exitCode: error ? 1 : 0,
		error,
		eventId: id,
		...extra,
	};
}

function session(
	id: string,
	project: string,
	events: ToolObservation[],
	opts: { harness?: string; fingerprint?: string } = {},
): ObservedSession {
	return {
		sessionId: id,
		harness: opts.harness ?? "omp",
		project,
		events,
		fingerprint: opts.fingerprint ?? `fp-${id}`,
	};
}

function pitfall(scope: string, title: string, body: string, extra: Partial<Memory> = {}): Memory {
	return {
		id: 1,
		scope,
		kind: "pitfall",
		title,
		body,
		tags: [],
		pinned: false,
		status: "active",
		source: "test",
		created_at: "2026-12-18T00:00:00.000Z",
		updated_at: "2026-12-18T00:00:00.000Z",
		...extra,
	};
}

const ENOENT = "ENOENT: no such file or directory, open 'src/config.ts'";
const TEST_ERR = "AssertionError: expected 1 to equal 2";

describe("findRecurringProblems", () => {
	test("reports 2+ independent sessions once and formats compact facts without commands or internal ids", () => {
		const a = session("s-alpha", "demo", [ev("evt-a-secret", 4, "cat private-secret-file", ENOENT)], {
			harness: "omp",
		});
		const b = session("s-beta", "demo", [ev("evt-b-secret", 7, "bun run private-build", ENOENT)], {
			harness: "claude",
		});
		const found = findRecurringProblems([a, b], []);
		expect(found).toHaveLength(1);
		expect(found[0]).toEqual({
			error: ENOENT,
			project: "demo",
			sessionCount: 2,
			harnesses: { claude: 1, omp: 1 },
			sessions: [
				{ sessionId: "s-alpha", seq: 4 },
				{ sessionId: "s-beta", seq: 7 },
			],
		});
		const serialized = JSON.stringify(found);
		expect(serialized).not.toContain("evt-a-secret");
		expect(serialized).not.toContain("evt-b-secret");
		expect(serialized).not.toContain("fp-s-alpha");
		const text = formatRecurringProblems(found);
		expect(text).toContain(ENOENT);
		expect(text).toContain("项目 demo");
		expect(text).toContain("独立会话 2 场");
		expect(text).toContain("来源分布：claude 1 场、omp 1 场");
		expect(text).toContain("s-alpha#4");
		expect(text).toContain("s-beta#7");
		expect(text).not.toContain("cat private-secret-file");
		expect(text).not.toContain("bun run private-build");
		expect(text).not.toContain("evt-a-secret");
		expect(text).not.toContain("fp-s-alpha");
		expect(text).not.toContain("clue ");
		expect(text).not.toContain("--apply");
	});

	test("does not count single-session retries, clones, or partial-fork copies", () => {
		const retry = session("retry-only", "demo", [
			ev("evt-r1", 1, "bun test", ENOENT),
			ev("evt-r2", 3, "bun test", ENOENT),
			ev("evt-r3", 5, "bun test", ENOENT),
		]);
		expect(findRecurringProblems([retry], [])).toEqual([]);

		const cloneA = session("clone-a", "demo", [ev("evt-c1", 2, "bun test", ENOENT)], { fingerprint: "fp-shared" });
		const cloneB = session("clone-b", "demo", [ev("evt-c2", 2, "bun test", ENOENT)], { fingerprint: "fp-shared" });
		expect(findRecurringProblems([cloneA, cloneB], [])).toEqual([]);

		const forkA = session("fork-a", "demo", [ev("evt-shared-1", 2, "bun test", ENOENT)]);
		const forkB = session("fork-b", "demo", [ev("evt-shared-1", 2, "bun test", ENOENT)]);
		expect(findRecurringProblems([forkA, forkB], [])).toEqual([]);

		const solo = session("solo", "demo", [ev("evt-solo-1", 9, "bun test", ENOENT)]);
		const found = findRecurringProblems([forkA, forkB, solo], []);
		expect(found).toHaveLength(1);
		expect(found[0]!.sessionCount).toBe(2);
		expect(found[0]!.sessions).toEqual([
			{ sessionId: "fork-a", seq: 2 },
			{ sessionId: "solo", seq: 9 },
		]);
	});

	test("keeps the same error separate across incompatible projects", () => {
		const events = (id: string) => [ev(id, 2, "bun test", ENOENT)];
		const a1 = session("a1", "proj-a", events("evt-a1"));
		const a2 = session("a2", "proj-a", events("evt-a2"));
		const b1 = session("b1", "proj-b", events("evt-b1"));
		const b2 = session("b2", "proj-b", events("evt-b2"));
		const c1 = session("c1", "proj-c", events("evt-c1"));
		expect(findRecurringProblems([a1, b1], [])).toEqual([]);
		const found = findRecurringProblems([a1, a2, b1, b2, c1], []);
		expect(found.map(c => [c.project, c.sessionCount, c.sessions.map(s => s.sessionId)])).toEqual([
			["proj-a", 2, ["a1", "a2"]],
			["proj-b", 2, ["b1", "b2"]],
		]);
	});

	test("suppresses only matching active pitfalls in same or global scope", () => {
		const a = session("p-a", "demo", [ev("evt-pa", 2, "bun test", ENOENT)]);
		const b = session("p-b", "demo", [ev("evt-pb", 2, "bun test", ENOENT)]);
		const sessions = [a, b];
		const matching = pitfall("global", "ENOENT 路径", "核对相对路径与工作目录");
		expect(findRecurringProblems(sessions, [matching])).toEqual([]);
		expect(findRecurringProblems(sessions, [{ ...matching, scope: "demo" }])).toEqual([]);
		expect(findRecurringProblems(sessions, [{ ...matching, scope: "other" }])).toHaveLength(1);
		expect(findRecurringProblems(sessions, [{ ...matching, kind: "decision" }])).toHaveLength(1);
		expect(findRecurringProblems(sessions, [{ ...matching, status: "archived" }])).toHaveLength(1);
		expect(findRecurringProblems(sessions, [pitfall("demo", "SQLite 锁超时", "增大 busy_timeout 重试")])).toHaveLength(1);
		expect(formatRecurringProblems([])).toContain("未发现");
	});

	test("skips ordinary assertion failures and tool boilerplate while keeping specific constraints", () => {
		const noise = [
			"error: expect(received).toBe(expected)",
			"error: expect(received).not.toEqual(expected)",
			"error: expect(received).resolves.toBe(expected)",
			"error: expect(received).rejects.toThrow(expected)",
			"AssertionError",
			"AssertionError [ERR_ASSERTION]:",
			"3 tests failed:",
			"2 fail",
			"There were sandbox errors that may or may not be related to the failure…",
		];
		for (const [index, error] of noise.entries()) {
			const a = session(`noise-a-${index}`, "demo", [ev(`evt-noise-a-${index}`, 2, "bun test", error)]);
			const b = session(`noise-b-${index}`, "demo", [ev(`evt-noise-b-${index}`, 2, "bun test", error)]);
			expect(findRecurringProblems([a, b], [])).toEqual([]);
		}
		const specific = "AssertionError: ledger version is missing";
		const a = session("specific-a", "demo", [ev("evt-specific-a", 2, "bun test", specific)]);
		const b = session("specific-b", "demo", [ev("evt-specific-b", 2, "bun test", specific)]);
		expect(findRecurringProblems([a, b], []).map(problem => problem.error)).toEqual([specific]);

		// Explicit error history still finds what recurring-problem discovery hides.
		const noisy = session("noisy-history", "demo", [
			ev("evt-noise-history", 2, "bun test", "error: expect(received).toBe(expected)"),
			ev("evt-summary-history", 3, "bun test", "2 tests failed"),
		]);
		expect(queryErrorHistory([noisy], "expect(received)")).toHaveLength(1);
		expect(queryErrorHistory([noisy], "tests failed")).toHaveLength(1);
	});
});

describe("queryErrorHistory", () => {
	test("matches error text, reports subsequent results and retry without success inference", () => {
		const s = session("hist-1", "demo", [
			ev("evt-secret-1", 2, "bun test", TEST_ERR, { exitCode: 1 }),
			ev("evt-secret-2", 4, "ls", null, { exitCode: 0 }),
			ev("evt-secret-3", 6, "bun test", null, { exitCode: 0 }),
		]);
		const hits = queryErrorHistory([s], "EXPECTED 1");
		expect(hits).toHaveLength(1);
		const { subsequent, ...facts } = hits[0]!;
		expect(facts).toEqual({
			error: TEST_ERR,
			project: "demo",
			sessionId: "hist-1",
			harness: "omp",
			seq: 2,
			command: "bun test",
			exitCode: 1,
			retry: "observed",
			recurrence: "not_observed",
			subsequentCount: 2,
		});
		expect(subsequent).toEqual([
			{ seq: 4, command: "ls", exitCode: 0, error: null, relation: "different", errorRecurred: false },
			{ seq: 6, command: "bun test", exitCode: 0, error: null, relation: "same", errorRecurred: false },
		]);
		const json = JSON.stringify(hits);
		expect(json).not.toContain("evt-secret-1");
		expect(json).not.toContain("fp-hist-1");
		const text = formatErrorHistory(hits);
		expect(text).toContain("hist-1#2");
		expect(text).toContain("bun test");
		expect(text).toContain("观察到原命令重跑");
		expect(text).toContain("后续未观察到相同错误");
		expect(text).toContain("#6 [同命令重跑]");
		expect(text).toContain("退出码 0");
		expect(text).toContain("不推断处理结果");
		expect(text).not.toContain("evt-secret-1");
		expect(text).not.toContain("fp-hist-1");
		expect(text).not.toMatch(/已修复|修复成功|已解决|fixed|success/i);
	});

	test("reports retry and recurrence when the same error appears again", () => {
		const s = session("hist-2", "demo", [
			ev("evt-r1", 1, "bun test", TEST_ERR, { exitCode: 1 }),
			ev("evt-r2", 3, "bun test", TEST_ERR, { exitCode: 1 }),
		]);
		const hits = queryErrorHistory([s], "expected 1 to equal 2");
		expect(hits).toHaveLength(2);
		const first = hits.find(h => h.seq === 1)!;
		expect(first.retry).toBe("observed");
		expect(first.recurrence).toBe("recurred");
		expect(first.subsequent[0]?.errorRecurred).toBe(true);
		expect(formatErrorHistory([first])).toContain("后续相同错误再现");
	});

	test("keeps retry evidence unknown for redacted or truncated commands", () => {
		const masked = session("masked", "demo", [
			ev("evt-m1", 1, "bun test --token [REDACTED]", TEST_ERR, { exitCode: 1 }),
			ev("evt-m2", 2, "bun test --token [REDACTED]", null, { exitCode: 0 }),
		]);
		const truncated = session("truncated", "demo", [
			ev("evt-t1", 1, `bun test --filter ${"x".repeat(20)}…`, TEST_ERR, { exitCode: 1 }),
			ev("evt-t2", 2, `bun test --filter ${"x".repeat(20)}…`, null, { exitCode: 0 }),
		]);
		const hits = queryErrorHistory([masked, truncated], "expected 1");
		expect(hits).toHaveLength(2);
		for (const hit of hits) {
			expect(hit.retry).toBe("unknown");
			expect(hit.subsequent[0]?.relation).toBe("possible");
		}
		const text = formatErrorHistory(hits);
		expect(text).toContain("重跑情况未知");
		expect(text).toContain("可能重跑（命令已脱敏或截断，无法确认）");
		expect(text).not.toContain("观察到原命令重跑");
		expect(text).not.toMatch(/已修复|修复成功|已解决|fixed|success/i);
	});

	test("marks missing evidence unknown and includes one-offs without pitfall suppression", () => {
		const oneOff = session("one-off", "demo", [
			ev("evt-o1", 5, "bun test", TEST_ERR, { exitCode: 1 }),
		]);
		const unrelated = session("other-project", "other", [
			ev("evt-x1", 1, "git status", null, { exitCode: 0 }),
		]);
		expect(findRecurringProblems([oneOff], [pitfall("demo", "AssertionError", "expected 1 to equal 2")])).toEqual([]);
		const hits = queryErrorHistory([oneOff, unrelated], "AssertionError");
		expect(hits).toHaveLength(1);
		expect(hits[0]?.sessionId).toBe("one-off");
		expect(hits[0]?.seq).toBe(5);
		expect(hits[0]?.retry).toBe("unknown");
		expect(hits[0]?.recurrence).toBe("unknown");
		expect(hits[0]?.subsequent).toEqual([]);
		const text = formatErrorHistory(hits);
		expect(text).toContain("重跑情况未知");
		expect(text).toContain("错误是否再现未知（证据不足）");
		expect(queryErrorHistory([oneOff], "")).toEqual([]);
		expect(queryErrorHistory([oneOff], "不存在的错误文本")).toEqual([]);
		expect(formatErrorHistory([])).toContain("未找到");
	});

	test("does not infer recurrence from a failed follow-up lacking error text", () => {
		const s = session("unclear", "demo", [
			ev("evt-u1", 1, "bun test", TEST_ERR, { exitCode: 1 }),
			ev("evt-u2", 2, "npm run build", null, { exitCode: 1 }),
		]);
		const [hit] = queryErrorHistory([s], "AssertionError");
		expect(hit?.retry).toBe("not_observed");
		expect(hit?.recurrence).toBe("unknown");
		expect(hit?.subsequent[0]).toEqual({
			seq: 2,
			command: "npm run build",
			exitCode: 1,
			error: null,
			relation: "different",
			errorRecurred: false,
		});
		expect(formatErrorHistory([hit!])).toContain("错误是否再现未知（证据不足）");
	});

	test("dedups copied events across clones and partial forks", () => {
		const err = "EPERM: operation not permitted, open 'locked.txt'";
		const cloneA = session("clone-a", "demo", [ev("evt-copy-a", 2, "bun test", err)], { fingerprint: "fp-clone" });
		const cloneB = session("clone-b", "demo", [ev("evt-copy-b", 2, "bun test", err)], { fingerprint: "fp-clone" });
		const forkA = session("fork-a", "demo", [ev("evt-fork", 4, "bun test", err)]);
		const forkB = session("fork-b", "demo", [ev("evt-fork", 4, "bun test", err)]);
		const cloneHits = queryErrorHistory([cloneA, cloneB], "EPERM");
		expect(cloneHits).toHaveLength(1);
		expect(cloneHits[0]?.sessionId).toBe("clone-a");
		const forkHits = queryErrorHistory([forkA, forkB], "EPERM");
		expect(forkHits).toHaveLength(1);
		expect(forkHits[0]?.sessionId).toBe("fork-a");
		const all = queryErrorHistory([cloneA, cloneB, forkA, forkB], "EPERM");
		expect(all).toHaveLength(2);
		const serialized = JSON.stringify(all);
		expect(serialized).not.toContain("evt-copy-a");
		expect(serialized).not.toContain("evt-copy-b");
		expect(serialized).not.toContain("evt-fork");
		expect(formatErrorHistory(all)).not.toContain("fp-clone");
	});

	test("a later verification result remains visible outside the initial follow-up preview", () => {
		const events = [
			ev("evt-cap-0", 1, "bun test", TEST_ERR, { exitCode: 1 }),
			...Array.from({ length: 5 }, (_, i) =>
				ev(`evt-cap-${i + 1}`, i + 2, `echo step-${i + 1}`, null, { exitCode: 0 }),
			),
			ev("evt-cap-6", 7, "bun test", null, { exitCode: 0 }),
		];
		const s = session("capped", "demo", events);
		const [hit] = queryErrorHistory([s], "AssertionError");
		expect(hit?.retry).toBe("observed");
		expect(hit?.subsequentCount).toBe(6);
		const text = formatErrorHistory([hit!]);
		expect(text).toContain("#2 [不同命令] echo step-1");
		expect(text).toContain("#6 [不同命令] echo step-5");
		expect(text).toContain("#7 [同命令重跑] bun test（退出码 0");
	});

	test("matches multi-token and CJK error queries", () => {
		const s = session("cn", "demo", [
			ev("evt-cn1", 3, "sqlite3 app.db", "SQLiteError: database is locked (SQLITE_BUSY)", { exitCode: 1 }),
			ev("evt-cn2", 6, "node app.js", "数据库被锁，写入超时", { exitCode: 1 }),
		]);
		expect(queryErrorHistory([s], "database locked")).toHaveLength(1);
		expect(queryErrorHistory([s], "sqlite busy")).toHaveLength(1);
		expect(queryErrorHistory([s], "数据库")).toHaveLength(1);
	});

	test("filters out one-off jq, shell syntax, and CLI usage/option typos from recurring candidates", () => {
		const s1 = session("s1", "demo", [
			ev("e1", 1, "jq '.a[' data.json", "jq: parse error: Invalid numeric literal at line 1, column 4", { exitCode: 4 }),
			ev("e2", 2, "bash -c 'if true'", "bash: syntax error near unexpected token `newline'", { exitCode: 2 }),
			ev("e3", 3, "git --bogus", "unknown option: --bogus", { exitCode: 129 }),
			ev("e4", 4, "tool", "usage: tool <subcommand> [options]", { exitCode: 2 }),
			ev("e5", 5, "curl http://127.0.0.1:9999", "ECONNREFUSED 127.0.0.1:9999", { exitCode: 7 }),
		]);
		const s2 = session("s2", "demo", [
			ev("e6", 1, "jq '.b[' other.json", "jq: parse error: Invalid numeric literal at line 1, column 4", { exitCode: 4 }),
			ev("e7", 2, "bash -c 'for x'", "bash: syntax error near unexpected token `newline'", { exitCode: 2 }),
			ev("e8", 3, "git --bogus", "unknown option: --bogus", { exitCode: 129 }),
			ev("e9", 4, "tool", "usage: tool <subcommand> [options]", { exitCode: 2 }),
			ev("e10", 5, "curl http://127.0.0.1:9999", "ECONNREFUSED 127.0.0.1:9999", { exitCode: 7 }),
		]);
		const candidates = findRecurringProblems([s1, s2], []);
		expect(candidates.map(c => c.error)).toEqual(["ECONNREFUSED 127.0.0.1:9999"]);
	});
});
