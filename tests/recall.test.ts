import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	getRecallSources,
	getRecentProjectSessionAnchors,
	indexRecallSessions,
	recallSessions,
	redactSecrets,
	showSessionWindow,
} from "../src/recall/index.ts";

let fakeHome: string;
let recallDb: string;

beforeEach(() => {
	fakeHome = mkdtempSync(join(tmpdir(), "clue-recall-test-"));
	recallDb = join(fakeHome, "recall.db");
});

afterEach(() => {
	rmSync(fakeHome, { recursive: true, force: true });
});

describe("cross-harness recall & redaction", () => {
	test("redacts secrets before indexing", () => {
		const cleaned = redactSecrets("use key sk-proj-1234567890abcdefghijklmnop and ghp_1234567890abcdefghijklmnopqrstuvwxyz");
		expect(cleaned).not.toContain("sk-proj-");
		expect(cleaned).not.toContain("ghp_");
		expect(cleaned).toContain("[REDACTED]");
	});

	test("rebuild re-parses sources but keeps sessions whose transcript has since been deleted", () => {
		const agyDir = join(fakeHome, ".gemini", "antigravity", "brain", "gone-1", ".system_generated", "logs");
		mkdirSync(agyDir, { recursive: true });
		writeFileSync(
			join(agyDir, "transcript.jsonl"),
			JSON.stringify({ source: "USER_EXPLICIT", type: "USER_INPUT", created_at: "2026-11-01T00:00:00Z", content: "唯一的 Zephyr 迁移讨论" }),
		);
		indexRecallSessions(recallDb, { homeDir: fakeHome });
		rmSync(join(fakeHome, ".gemini"), { recursive: true, force: true });
		indexRecallSessions(recallDb, { homeDir: fakeHome, rebuild: true });
		expect(recallSessions(recallDb, { query: "Zephyr", includeNoise: true }).length).toBe(1);
	});

	test("indexes AGY, Claude, and zstd-compressed Codex transcripts incrementally and supports --around show", () => {
		// 1) AGY transcript
		const agyDir = join(fakeHome, ".gemini", "antigravity", "brain", "conv-agy-1", ".system_generated", "logs");
		mkdirSync(agyDir, { recursive: true });
		writeFileSync(
			join(agyDir, "transcript.jsonl"),
			[
				JSON.stringify({
					step_index: 0,
					source: "USER_EXPLICIT",
					type: "USER_INPUT",
					created_at: "2026-11-18T10:00:00Z",
					content: "<USER_REQUEST>\n我们讨论一下 Acme Billing webhook 签名验证方案\n</USER_REQUEST>",
				}),
				JSON.stringify({
					step_index: 1,
					source: "MODEL",
					type: "PLANNER_RESPONSE",
					created_at: "2026-11-18T10:00:05Z",
					content: "Acme Billing webhook 需要验签，秘钥 sk-proj-1234567890abcdefghijklmnop 绝不能明文保存。",
				}),
			].join("\n"),
			"utf8",
		);

		// 2) Codex zstd-compressed session
		const codexDir = join(fakeHome, ".codex", "sessions", "2026", "11", "18");
		mkdirSync(codexDir, { recursive: true });
		const codexJsonl = [
			JSON.stringify({
				timestamp: "2026-11-18T11:00:00Z",
				type: "session_meta",
				payload: { session_id: "codex-demo-99", cwd: "/Users/alice/workspace/acme-fix" },
			}),
			JSON.stringify({
				timestamp: "2026-11-18T11:00:01Z",
				type: "response_item",
				payload: {
					type: "message",
					role: "user",
					content: [{ type: "input_text", text: "如何修复弹窗隐藏后 focus trap 仍然拦截点击的问题" }],
				},
			}),
			JSON.stringify({
				timestamp: "2026-11-18T11:00:08Z",
				type: "response_item",
				payload: {
					type: "message",
					role: "assistant",
					content: [{ type: "output_text", text: "给隐藏容器移除子树指针事件即可阻断命中测试。" }],
				},
			}),
		].join("\n");
		writeFileSync(join(codexDir, "rollout-demo.jsonl.zst"), Bun.zstdCompressSync(Buffer.from(codexJsonl)));

		// First index run
		const s1 = indexRecallSessions(recallDb, { homeDir: fakeHome });
		expect(s1.indexedSessions).toBe(2);
		expect(s1.byHarness.agy?.sessions).toBe(1);
		expect(s1.byHarness.codex?.sessions).toBe(1);

		// Second index run should skip unchanged files completely
		const s2 = indexRecallSessions(recallDb, { homeDir: fakeHome });
		expect(s2.indexedSessions).toBe(0);
		expect(s2.skippedUnchanged).toBe(2);

		// Recall AGY session & verify secret was redacted
		const billingHits = recallSessions(recallDb, { query: "Acme Billing" });
		expect(billingHits.length).toBe(1);
		expect(billingHits[0]!.harness).toBe("agy");

		const window = showSessionWindow(recallDb, { idPrefix: "agy:conv-agy-1", around: 1, window: 2 });
		expect(window.ok).toBe(true);
		expect(window.message).toContain("[REDACTED]");
		expect(window.message).not.toContain("sk-proj-");

		// Recall Codex zstd session & verify worktree normalization (acme-fix -> acme)
		const codexHits = recallSessions(recallDb, { query: "focus trap" });
		expect(codexHits.length).toBe(1);
		expect(codexHits[0]!.harness).toBe("codex");
		expect(codexHits[0]!.project).toBe("acme");

		// Empty query with --role assistant should return assistant messages cleanly
		const assistantOnly = recallSessions(recallDb, { query: "", role: "assistant" });
		expect(assistantOnly.length).toBe(2);
		expect(assistantOnly[0]!.role).toBe("assistant");

		// Recent project anchors include firstUserMsg and lastUserMsg
		const anchors = getRecentProjectSessionAnchors(recallDb, "acme", { limit: 2 });
		expect(anchors.length).toBe(1);
		expect(anchors[0]!.firstUserMsg).toContain("focus trap");
	});

	test("discovers CLI and ACP AGY transcripts, prefers full copies, and deduplicates UUIDs", () => {
		const writeAgy = (mode: string, id: string, file: string, content: string) => {
			const dir = join(fakeHome, ".gemini", mode, "brain", id, ".system_generated", "logs");
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, file), content);
		};
		const user = (text: string) => JSON.stringify({ source: "USER_EXPLICIT", type: "USER_INPUT", created_at: "2026-12-05T00:00:00Z", content: text });
		const assistant = (text: string) => JSON.stringify({ source: "MODEL", type: "PLANNER_RESPONSE", created_at: "2026-12-05T00:00:01Z", content: text });
		writeAgy("antigravity-cli", "cli-only", "transcript.jsonl", user("terminalmigrationunique"));
		writeAgy("antigravity-acp", "acp-only", "transcript.jsonl", user("zeronmigrationunique"));
		writeAgy("antigravity-acp", "acp-full", "transcript.jsonl", user("short transcript"));
		writeAgy("antigravity-acp", "acp-full", "transcript_full.jsonl", [user("full transcript request"), assistant("完整回复 ".repeat(100))].join("\n"));
		writeAgy("antigravity", "shared-id", "transcript.jsonl", user("legacyduplicatesample"));
		writeAgy("antigravity-acp", "shared-id", "transcript.jsonl", user("acpduplicatewinner"));
		writeAgy("antigravity", "thinking-only", "transcript.jsonl", JSON.stringify({ source: "MODEL", type: "PLANNER_RESPONSE", created_at: "2026-12-05T00:00:00Z", thinking: "内部推理不应索引" }));

		const first = indexRecallSessions(recallDb, { homeDir: fakeHome, harness: "agy", rebuild: true });
		expect(first.indexedSessions).toBe(4);
		expect(recallSessions(recallDb, { query: "terminalmigrationunique", includeNoise: true })).toHaveLength(1);
		expect(recallSessions(recallDb, { query: "zeronmigrationunique", includeNoise: true })).toHaveLength(1);
		const fullHits = recallSessions(recallDb, { query: "完整回复", includeNoise: true });
		expect(fullHits).toHaveLength(1);
		expect(fullHits[0]!.sessionId).toBe("agy:acp-full");
		expect(showSessionWindow(recallDb, { idPrefix: "agy:acp-full", around: 1, window: 2 }).message).toContain("完整回复");
		expect(recallSessions(recallDb, { query: "acpduplicatewinner", includeNoise: true })).toHaveLength(1);
		expect(recallSessions(recallDb, { query: "legacyduplicatesample", includeNoise: true })).toHaveLength(0);
		expect(recallSessions(recallDb, { query: "内部推理", includeNoise: true })).toHaveLength(0);
		const db = new Database(recallDb, { readonly: true });
		const second = indexRecallSessions(recallDb, { homeDir: fakeHome, harness: "agy" });
		expect(second.indexedSessions).toBe(0);
		expect(second.skippedUnchanged).toBe(5);
		const source = db.query("SELECT source_path FROM sessions WHERE id = 'agy:acp-full'").get() as { source_path: string };
		expect(source.source_path.endsWith("transcript_full.jsonl")).toBe(true);

		// A later mode copy must replace both the messages and source metadata.
		writeAgy("antigravity-cli", "shared-id", "transcript.jsonl", user("clireplacementwinner"));
		const third = indexRecallSessions(recallDb, { homeDir: fakeHome, harness: "agy" });
		expect(third.indexedSessions).toBe(1);
		expect(recallSessions(recallDb, { query: "acpduplicatewinner", includeNoise: true })).toHaveLength(0);
		expect(recallSessions(recallDb, { query: "clireplacementwinner", includeNoise: true })).toHaveLength(1);
		const replaced = db.query("SELECT source_path FROM sessions WHERE id = 'agy:shared-id'").get() as { source_path: string };
		expect(replaced.source_path).toContain("antigravity-cli");
		db.close();
	});

	test("filters noise sessions unless includeNoise is true and incrementally syncs OpenCode SQLite", () => {
		const ocDir = join(fakeHome, ".local", "share", "opencode");
		mkdirSync(ocDir, { recursive: true });
		const ocDbPath = join(ocDir, "opencode.db");
		const ocDb = new Database(ocDbPath);
		ocDb.exec(`
			CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER, parent_id TEXT);
			CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
			CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, time_created INTEGER, data TEXT);
		`);
		const t1 = Date.parse("2026-11-18T10:00:00Z");
		const t2 = Date.parse("2026-11-18T11:00:00Z");
		ocDb.query("INSERT INTO session VALUES (?, ?, ?, ?, ?, ?)").run("s1", "/Users/alice/workspace/acme", "Main chat", t1, t1, null);
		ocDb.query("INSERT INTO session VALUES (?, ?, ?, ?, ?, ?)").run("s2", "/Users/alice/workspace/acme", "Subagent", t2, t2, "s1");
		ocDb.query("INSERT INTO message VALUES (?, ?, ?, ?)").run("m1", "s1", t1, JSON.stringify({ role: "user" }));
		ocDb.query("INSERT INTO part VALUES (?, ?, ?, ?)").run("p1", "m1", t1, JSON.stringify({ type: "text", text: "alpha protocol handshake design" }));
		ocDb.query("INSERT INTO message VALUES (?, ?, ?, ?)").run("m2", "s2", t2, JSON.stringify({ role: "user" }));
		ocDb.query("INSERT INTO part VALUES (?, ?, ?, ?)").run("p2", "m2", t2, JSON.stringify({ type: "text", text: "alpha protocol subagent noise" }));
		ocDb.close();

		const run1 = indexRecallSessions(recallDb, { homeDir: fakeHome, harness: "opencode" });
		expect(run1.indexedSessions).toBe(2);

		// Default recall hides noise subagent session
		const cleanHits = recallSessions(recallDb, { query: "alpha protocol" });
		expect(cleanHits.length).toBe(1);
		expect(cleanHits[0]!.sessionId).toBe("opencode:s1");

		// includeNoise: true returns both
		const allHits = recallSessions(recallDb, { query: "alpha protocol", includeNoise: true });
		expect(allHits.length).toBe(2);

		// Add a 3rd session in opencode.db; incremental sync should only index the 1 new session (skip s1 & s2)
		const ocDb2 = new Database(ocDbPath);
		const t3 = Date.parse("2026-11-19T12:00:00Z");
		ocDb2.query("INSERT INTO session VALUES (?, ?, ?, ?, ?, ?)").run("s3", "/Users/alice/workspace/acme", "Second chat", t3, t3, null);
		ocDb2.query("INSERT INTO message VALUES (?, ?, ?, ?)").run("m3", "s3", t3, JSON.stringify({ role: "user" }));
		ocDb2.query("INSERT INTO part VALUES (?, ?, ?, ?)").run("p3", "m3", t3, JSON.stringify({ type: "text", text: "beta incremental check" }));
		ocDb2.close();

		const run2 = indexRecallSessions(recallDb, { homeDir: fakeHome, harness: "opencode" });
		expect(run2.indexedSessions).toBe(1);
		expect(run2.skippedUnchanged).toBe(2);
	});

	test("marks temp-directory sessions as noise and excludes noise from latestActiveUpdated", () => {
		const realDir = join(fakeHome, ".claude", "projects", "-Users-alice-workspace-demo");
		const tmpDir = join(fakeHome, ".claude", "projects", "-private-var-folders-k3-xyz-T--tmp1234");
		mkdirSync(realDir, { recursive: true });
		mkdirSync(tmpDir, { recursive: true });

		writeFileSync(
			join(realDir, "real-chat.jsonl"),
			JSON.stringify({
				type: "user",
				cwd: "/Users/alice/workspace/demo",
				timestamp: "2026-11-30T10:00:00.000Z",
				message: { role: "user", content: "real interactive session" },
			}),
		);
		writeFileSync(
			join(tmpDir, "title-helper.jsonl"),
			JSON.stringify({
				type: "user",
				cwd: "/private/var/folders/k3/xyz/T/.tmp1234",
				timestamp: "2026-12-03T10:00:00.000Z",
				message: { role: "user", content: "You generate title_noise_sentinel." },
			}),
		);

		indexRecallSessions(recallDb, { homeDir: fakeHome, harness: "claude", rebuild: true });
		const sources = getRecallSources(recallDb);
		const claude = sources.find(s => s.harness === "claude");
		expect(claude?.latestUpdated).toBe("2026-12-03T10:00:00.000Z");
		expect(claude?.latestActiveUpdated).toBe("2026-11-30T10:00:00.000Z");
		expect(recallSessions(recallDb, { query: "title_noise_sentinel" })).toHaveLength(0);
		expect(recallSessions(recallDb, { query: "title_noise_sentinel", includeNoise: true })).toHaveLength(1);
	});

	test("uses indexed CJK bigram FTS5 for 2-char Chinese recall and enforces project privacy fence", () => {
		const alphaDir = join(fakeHome, ".claude", "projects", "-Users-alice-workspace-alpha");
		const betaDir = join(fakeHome, ".claude", "projects", "-Users-alice-workspace-beta");
		mkdirSync(alphaDir, { recursive: true });
		mkdirSync(betaDir, { recursive: true });

		writeFileSync(
			join(alphaDir, "alpha-chat.jsonl"),
			JSON.stringify({
				type: "user",
				cwd: "/Users/alice/workspace/alpha",
				timestamp: "2026-12-08T10:00:00.000Z",
				message: { role: "user", content: "今天排查窗口置顶异常和回滚策略" },
			}),
		);
		writeFileSync(
			join(betaDir, "beta-secret.jsonl"),
			JSON.stringify({
				type: "user",
				cwd: "/Users/alice/workspace/beta",
				timestamp: "2026-12-08T11:00:00.000Z",
				message: { role: "user", content: "机密项目回滚方案和私有商业报价" },
			}),
		);

		indexRecallSessions(recallDb, { homeDir: fakeHome, harness: "claude", rebuild: true });

		// Verify bigram FTS5 table is populated
		const db = new Database(recallDb, { readonly: true });
		const biCount = (db.query("SELECT COUNT(*) AS n FROM messages_fts_bi").get() as { n: number }).n;
		db.close();
		expect(biCount).toBeGreaterThanOrEqual(2);

		// 2-char CJK query scoped to project alpha must NOT leak beta's private conversation
		const scoped = recallSessions(recallDb, { query: "回滚", project: "alpha" });
		expect(scoped.map(h => h.project)).toEqual(["alpha"]);

		// Explicit allProjects: true unlocks cross-project recall
		const cross = recallSessions(recallDb, { query: "回滚", project: "alpha", allProjects: true });
		expect(cross.map(h => h.project).sort()).toEqual(["alpha", "beta"]);

		// showSessionWindow must also enforce the project fence
		const betaHit = cross.find(h => h.project === "beta")!;
		const blockedShow = showSessionWindow(recallDb, { idPrefix: betaHit.sessionId, project: "alpha" });
		expect(blockedShow.ok).toBe(false);
		expect(blockedShow.message).toContain("属于其他项目");

		const allowedShow = showSessionWindow(recallDb, { idPrefix: betaHit.sessionId, project: "alpha", allProjects: true });
		expect(allowedShow.ok).toBe(true);
		expect(allowedShow.message).toContain("私有商业报价");
	});

	test("collapses hyphenated worktrees to primary repo project during indexing", () => {
		const wtDir = join(fakeHome, ".claude", "projects", "-Users-alice-workspace-demo-app-fix");
		mkdirSync(wtDir, { recursive: true });
		writeFileSync(
			join(wtDir, "wt-chat.jsonl"),
			JSON.stringify({
				type: "user",
				cwd: "/Users/alice/workspace/demo-app-fix",
				timestamp: "2026-12-09T10:00:00.000Z",
				message: { role: "user", content: "修复窗口阴影异常 worktree_unify_sentinel" },
			}),
		);

		indexRecallSessions(recallDb, { homeDir: fakeHome, harness: "claude", rebuild: true });
		const hits = recallSessions(recallDb, { query: "worktree_unify_sentinel", project: "demo-app" });
		expect(hits).toHaveLength(1);
		expect(hits[0]!.project).toBe("demo-app");
	});
});
