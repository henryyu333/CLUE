import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { findRemovedWorktreeRepo } from "../src/core/project.ts";
import {
	RECALL_SCHEMA_VERSION,
	deriveProjectFromPath,
	getRecallSources,
	getRecentProjectSessionAnchors,
	identifyPrompt,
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
	test("filter only the verified current prompt before ranking, not earlier turns or other sessions", () => {
		const dir = join(fakeHome, ".claude", "projects", "demo");
		mkdirSync(dir, { recursive: true });
		const prompt = "orioncheck nowmarker";
		for (const [id, messages] of [["current", ["orioncheck earlier", prompt]], ["other", [prompt]]] as const) {
			writeFileSync(join(dir, `${id}.jsonl`), messages.map(content =>
				JSON.stringify({ type: "user", cwd: "/Users/alice/workspace/demo", message: { role: "user", content } }),
			).join("\n"));
		}
		indexRecallSessions(recallDb, { homeDir: fakeHome });
		const sessionId = "claude:current";
		const currentPrompt = identifyPrompt(sessionId, prompt);
		const opts = { currentPrompt, includeNoise: true };
		const hits = recallSessions(recallDb, { ...opts, query: "orioncheck" });
		expect(hits.find(h => h.sessionId === sessionId)?.snippet).toContain("earlier");
		expect(hits.find(h => h.sessionId === "claude:other")?.seq).toBe(1);
		expect(recallSessions(recallDb, { ...opts, query: "nowmarker", limit: 1 })[0]?.sessionId).toBe("claude:other");
		expect(recallSessions(recallDb, { ...opts, role: "user", query: "" }).find(h => h.sessionId === sessionId)?.seq).toBe(1);
		const mismatch = identifyPrompt(sessionId, "not yet indexed");
		expect(recallSessions(recallDb, { ...opts, query: "nowmarker", currentPrompt: mismatch }).some(h => h.sessionId === sessionId)).toBe(true);
		expect(showSessionWindow(recallDb, { idPrefix: sessionId, around: 2 }).messages?.[1]?.content).toBe(prompt);
	});

	test("reports a broken full-text index instead of returning fewer hits", () => {
		const dir = join(fakeHome, ".claude", "projects", "demo");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "a.jsonl"), JSON.stringify({ type: "user", message: { role: "user", content: "brokenindexmarker 正文" } }));
		indexRecallSessions(recallDb, { homeDir: fakeHome });
		// Operators and punctuation must stay harmless: a query is never allowed to look like a broken index.
		for (const query of ["AND OR NOT", 'a" NEAR(b, 2)', "* ^ : ( )", "-x -- | ||", "foo*bar 'x' {y}", "\u0000 \ud83d"]) {
			expect(() => recallSessions(recallDb, { query, includeNoise: true })).not.toThrow();
		}
		const db = new Database(recallDb);
		db.exec("DROP TABLE chunks_fts");
		db.close();
		expect(() => recallSessions(recallDb, { query: "brokenindexmarker", includeNoise: true })).toThrow("chunks_fts");
	});

	test("reads an index restored from a backup without its WAL side files", () => {
		const dir = join(fakeHome, ".claude", "projects", "demo");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "a.jsonl"), JSON.stringify({ type: "user", message: { role: "user", content: "restoredmarker 正文" } }));
		indexRecallSessions(recallDb, { homeDir: fakeHome });
		const checkpoint = new Database(recallDb);
		checkpoint.exec("PRAGMA wal_checkpoint(TRUNCATE)");
		checkpoint.close();
		const restored = join(fakeHome, "restored", "recall.db");
		mkdirSync(join(fakeHome, "restored"));
		copyFileSync(recallDb, restored);
		expect(recallSessions(restored, { query: "restoredmarker", includeNoise: true })).toHaveLength(1);

		writeFileSync(join(fakeHome, "garbage.db"), "not a database".repeat(400));
		expect(() => recallSessions(join(fakeHome, "garbage.db"), { query: "x1" })).toThrow("无法打开会话索引库");
	});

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
		writeAgy("antigravity-acp", "acp-only", "transcript.jsonl", user("acpmigrationunique"));
		writeAgy("antigravity-acp", "acp-full", "transcript.jsonl", user("short transcript"));
		writeAgy("antigravity-acp", "acp-full", "transcript_full.jsonl", [user("full transcript request"), assistant("完整回复 ".repeat(100))].join("\n"));
		writeAgy("antigravity", "shared-id", "transcript.jsonl", user("legacyduplicatesample"));
		writeAgy("antigravity-acp", "shared-id", "transcript.jsonl", user("acpduplicatewinner"));
		writeAgy("antigravity", "thinking-only", "transcript.jsonl", JSON.stringify({ source: "MODEL", type: "PLANNER_RESPONSE", created_at: "2026-12-05T00:00:00Z", thinking: "内部推理不应索引" }));

		const first = indexRecallSessions(recallDb, { homeDir: fakeHome, harness: "agy", rebuild: true });
		expect(first.indexedSessions).toBe(4);
		expect(recallSessions(recallDb, { query: "terminalmigrationunique", includeNoise: true })).toHaveLength(1);
		expect(recallSessions(recallDb, { query: "acpmigrationunique", includeNoise: true })).toHaveLength(1);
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

	test("indexes OpenCode v2 and legacy sessions together, deduplicates user parts, and isolates unsupported schemas without blocking Hermes", () => {
		const ocDir = join(fakeHome, ".local", "share", "opencode");
		mkdirSync(ocDir, { recursive: true });
		const ocPath = join(ocDir, "opencode.db");
		const db = new Database(ocPath);
		db.exec(`
			CREATE TABLE session_v2 (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, parent_id TEXT, slug TEXT NOT NULL, directory TEXT NOT NULL, title TEXT, version TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL);
			CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
			CREATE TABLE session_part (message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL, type TEXT NOT NULL, call_id TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (message_id, ordinal));
		`);
		const time = Date.parse("2026-11-18T10:00:00Z");
		db.query("INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run("v2", "project", null, "slug", "/workspace/project", "V2", "2", time, time);
		db.query("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)").run("u", "v2", "user", 1, time, time, JSON.stringify({ text: "v2requestunique" }));
		// Also test user message having both meta.text and session_part text -> must not duplicate
		db.query("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)").run("u2", "v2", "user", 2, time, time, JSON.stringify({ text: "dedupuserprompt" }));
		db.query("INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run("u2", "v2", 0, "text", null, time, time, JSON.stringify({ type: "text", text: "dedupuserprompt" }));
		db.query("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)").run("a", "v2", "assistant", 3, time, time, JSON.stringify({}));
		db.query("INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run("a", "v2", 0, "text", null, time, time, JSON.stringify({ type: "text", text: "v2answerunique" }));
		db.query("INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run("a", "v2", 1, "reasoning", null, time, time, JSON.stringify({ type: "reasoning", text: "v2reasoningprivate" }));
		db.close();

		const summary1 = indexRecallSessions(recallDb, { homeDir: fakeHome });
		expect(summary1.warnings).toHaveLength(0);
		expect(recallSessions(recallDb, { query: "v2requestunique", includeNoise: true })).toHaveLength(1);
		expect(recallSessions(recallDb, { query: "v2answerunique", includeNoise: true })).toHaveLength(1);
		expect(recallSessions(recallDb, { query: "v2reasoningprivate", includeNoise: true })).toHaveLength(0);
		const shown = showSessionWindow(recallDb, { idPrefix: "opencode:v2", allProjects: true, full: true });
		expect(shown.ok).toBe(true);
		const dupMatches = (shown.messages?.find(m => m.content.includes("dedupuserprompt"))?.content.match(/dedupuserprompt/g) ?? []).length;
		expect(dupMatches).toBe(1);

		// Mixed v2 + legacy tables: v2 wins for shared session ID "v2", legacy-only "old" still indexed
		const mixed = new Database(ocPath);
		mixed.exec(`
			CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER, parent_id TEXT);
			CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
			CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, time_created INTEGER, data TEXT);
		`);
		mixed.query("INSERT INTO session VALUES (?, ?, ?, ?, ?, ?)").run("old", "/workspace/project", "Old", time, time, null);
		mixed.query("INSERT INTO message VALUES (?, ?, ?, ?)").run("oldmsg", "old", time, JSON.stringify({ role: "user" }));
		mixed.query("INSERT INTO part VALUES (?, ?, ?, ?)").run("oldpart", "oldmsg", time, JSON.stringify({ type: "text", text: "legacyrequestunique" }));
		mixed.query("INSERT INTO session VALUES (?, ?, ?, ?, ?, ?)").run("v2", "/workspace/project", "Duplicate", time, time, null);
		mixed.query("INSERT INTO message VALUES (?, ?, ?, ?)").run("duplicate", "v2", time, JSON.stringify({ role: "user" }));
		mixed.query("INSERT INTO part VALUES (?, ?, ?, ?)").run("duplicatepart", "duplicate", time, JSON.stringify({ type: "text", text: "duplicatestaleunique" }));
		mixed.close();

		const summary2 = indexRecallSessions(recallDb, { homeDir: fakeHome, rebuild: true });
		expect(summary2.warnings).toHaveLength(0);
		expect(recallSessions(recallDb, { query: "legacyrequestunique", includeNoise: true })).toHaveLength(1);
		expect(recallSessions(recallDb, { query: "v2answerunique", includeNoise: true })).toHaveLength(1);
		expect(recallSessions(recallDb, { query: "duplicatestaleunique", includeNoise: true })).toHaveLength(0);

		// Inline assistant content without session_part table
		rmSync(ocPath, { force: true });
		const inlineDb = new Database(ocPath);
		inlineDb.exec(`
			CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER, parent_id TEXT);
			CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT);
		`);
		inlineDb.query("INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?)").run("inline", "/workspace/project", "Inline", time, time, null);
		inlineDb.query("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)").run("inline-msg", "inline", "assistant", 1, time, JSON.stringify({ content: [{ type: "text", text: "inlineanswerunique" }] }));
		inlineDb.close();
		expect(indexRecallSessions(recallDb, { homeDir: fakeHome }).warnings).toHaveLength(0);
		expect(recallSessions(recallDb, { query: "inlineanswerunique", includeNoise: true })).toHaveLength(1);

		// Unsupported OpenCode schema must warn instead of crashing or starving Hermes (indexed after OpenCode)
		const hermesDir = join(fakeHome, ".hermes");
		mkdirSync(hermesDir, { recursive: true });
		const hermesDb = new Database(join(hermesDir, "state.db"));
		hermesDb.exec(`
			CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, display_name TEXT, cwd TEXT, started_at REAL, ended_at REAL, parent_session_id TEXT);
			CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, timestamp REAL, _compressed_summary INTEGER DEFAULT 0);
		`);
		const sec = Math.floor(time / 1000);
		hermesDb.query("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?)").run("h1", "cli", "Hermes chat", "/workspace/project", sec, sec, null);
		hermesDb.query("INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)").run("h1", "user", "hermessurvivesopencodeerror", sec);
		hermesDb.close();

		const broken = new Database(ocPath);
		broken.exec("DROP TABLE session_v2");
		broken.close();

		const summaryBroken = indexRecallSessions(recallDb, { homeDir: fakeHome });
		expect(summaryBroken.warnings.some(w => w.includes("opencode") && w.includes("Unsupported OpenCode database"))).toBe(true);
		expect(recallSessions(recallDb, { query: "hermessurvivesopencodeerror", includeNoise: true })).toHaveLength(1);
		expect(recallSessions(recallDb, { query: "inlineanswerunique", includeNoise: true })).toHaveLength(1);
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

		// Verify unified chunked FTS5 table and schema version v3 are populated
		const db = new Database(recallDb, { readonly: true });
		const chunkCount = (db.query("SELECT COUNT(*) AS n FROM message_chunks").get() as { n: number }).n;
		const ftsCount = (db.query("SELECT COUNT(*) AS n FROM chunks_fts").get() as { n: number }).n;
		const schemaVer = (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
		db.close();
		expect(schemaVer).toBe(RECALL_SCHEMA_VERSION);
		expect(chunkCount).toBeGreaterThanOrEqual(2);
		expect(ftsCount).toBe(chunkCount);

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

describe("removed git worktrees", () => {
	const gitEnv = {
		...process.env,
		GIT_AUTHOR_NAME: "clue-test",
		GIT_AUTHOR_EMAIL: "clue-test@local",
		GIT_COMMITTER_NAME: "clue-test",
		GIT_COMMITTER_EMAIL: "clue-test@local",
	};

	function git(repo: string, args: string[]): string {
		return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", env: gitEnv }).trim();
	}

	function initRepo(repo: string): void {
		mkdirSync(repo, { recursive: true });
		execFileSync("git", ["init", "-q", "-b", "main", repo], { stdio: "ignore", env: gitEnv });
		writeFileSync(join(repo, "note.txt"), "initial\n");
		execFileSync("git", ["-C", repo, "add", "-A"], { stdio: "ignore", env: gitEnv });
		execFileSync("git", ["-C", repo, "commit", "-q", "-m", "Initial"], { stdio: "ignore", env: gitEnv });
	}

	function writeLog(id: string, cwd: string, text: string, withCommit = false): void {
		const lines: unknown[] = [
			{ type: "session", id, cwd, timestamp: "2026-12-21T09:55:00.000Z" },
			{ type: "message", timestamp: "2026-12-21T10:00:00.000Z", message: { role: "user", content: text } },
		];
		if (withCommit) {
			const calls = [
				{ id: `${id}-call-1`, name: "bash", args: { command: 'git commit -m "Worktree commit"' }, output: "done" },
				{ id: `${id}-call-2`, name: "write", args: { path: "src/app.ts" }, output: "ok" },
			];
			for (const call of calls) {
				lines.push({
					type: "message",
					timestamp: "2026-12-21T10:00:01.000Z",
					message: {
						role: "assistant",
						content: [{ type: "toolCall", id: call.id, name: call.name, arguments: call.args }],
					},
				});
				lines.push({
					type: "message",
					timestamp: "2026-12-21T10:00:01.000Z",
					message: { role: "toolResult", toolCallId: call.id, isError: false, content: [{ type: "text", text: call.output }] },
				});
			}
		}
		const path = join(fakeHome, ".omp", "agent", "sessions", "sample", `2026-12-21T09-55-00-000Z_${id}.jsonl`);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, `${lines.map(line => JSON.stringify(line)).join("\n")}\n`, "utf8");
	}

	function snapshot(dbPath: string) {
		const db = new Database(dbPath, { readonly: true });
		try {
			return {
				sessions: db.query("SELECT * FROM sessions ORDER BY id").all() as Array<Record<string, unknown>>,
				messages: db.query("SELECT * FROM messages ORDER BY id").all(),
				chunks: db.query("SELECT * FROM message_chunks ORDER BY id").all(),
				tools: db.query("SELECT * FROM tool_events ORDER BY id").all(),
				commits: db.query("SELECT * FROM commit_records ORDER BY id").all(),
			};
		} finally {
			db.close();
		}
	}

	test("resolves deleted worktree sessions and subdirectories to the main repo and corrects old names", () => {
		const parent = join(fakeHome, "parent");
		const repo = join(parent, "app");
		initRepo(repo);
		const wtRoot = join(parent, "app-s5");
		const wtSuffix = join(parent, "app-s5-fix");
		git(repo, ["worktree", "add", "-q", "--detach", wtRoot]);
		git(repo, ["worktree", "add", "-q", "--detach", wtSuffix]);
		mkdirSync(join(wtRoot, "src", "deep"), { recursive: true });

		writeLog("wt-root", wtRoot, "oldworktreemarker root", true);
		writeLog("wt-second", wtSuffix, "secondworktreemarker", false);
		indexRecallSessions(recallDb, { homeDir: fakeHome, backfill: true });

		const raw = new Database(recallDb);
		try {
			raw.exec("UPDATE sessions SET project = 'parent/app' WHERE id = 'omp:wt-root'");
			raw.exec("UPDATE sessions SET project = 'parent/app-s5' WHERE id = 'omp:wt-second'");
		} finally {
			raw.close();
		}
		rmSync(wtRoot, { recursive: true, force: true });
		rmSync(wtSuffix, { recursive: true, force: true });

		expect(findRemovedWorktreeRepo(wtRoot, undefined, fakeHome)).toBe(repo);
		expect(findRemovedWorktreeRepo(join(wtRoot, "src"), undefined, fakeHome)).toBe(repo);
		expect(deriveProjectFromPath(wtRoot, undefined, undefined, {}, undefined, fakeHome)).toBe("app");
		expect(deriveProjectFromPath(join(wtRoot, "src", "deep"), undefined, undefined, {}, undefined, fakeHome)).toBe("app");
		expect(recallSessions(recallDb, { query: "oldworktreemarker", project: "app", includeNoise: true })).toHaveLength(0);

		const before = snapshot(recallDb);
		expect(before.tools.length).toBeGreaterThan(0);
		expect(before.commits.length).toBeGreaterThan(0);
		indexRecallSessions(recallDb, { homeDir: fakeHome, backfill: true });
		const after = snapshot(recallDb);
		const projects = Object.fromEntries(after.sessions.map(row => [row.id, row.project]));
		expect(projects["omp:wt-root"]).toBe("app");
		expect(projects["omp:wt-second"]).toBe("app");
		expect(
			after.sessions.map(row => ({ ...row, project: undefined })),
		).toEqual(before.sessions.map(row => ({ ...row, project: undefined })));
		expect(after.messages).toEqual(before.messages);
		expect(after.chunks).toEqual(before.chunks);
		expect(after.tools).toEqual(before.tools);
		expect(after.commits).toEqual(before.commits);
		expect(recallSessions(recallDb, { query: "oldworktreemarker", project: "app", includeNoise: true })).toHaveLength(1);
		expect(recallSessions(recallDb, { query: "oldworktreemarker", project: "parent/app", includeNoise: true })).toHaveLength(0);

		// Re-running the backfill makes no further changes.
		indexRecallSessions(recallDb, { homeDir: fakeHome, backfill: true });
		expect(snapshot(recallDb)).toEqual(after);

		// Sessions first parsed after deletion resolve through a worktree subdirectory too.
		writeLog("wt-late-root", wtRoot, "laterootmarker");
		writeLog("wt-late-sub", join(wtRoot, "src", "deep"), "latesubmarker");
		indexRecallSessions(recallDb, { homeDir: fakeHome, backfill: true });
		const lateProjects = Object.fromEntries(
			(snapshot(recallDb).sessions as Array<Record<string, unknown>>).map(row => [row.id, row.project]),
		);
		expect(lateProjects["omp:wt-late-root"]).toBe("app");
		expect(lateProjects["omp:wt-late-sub"]).toBe("app");
		expect(recallSessions(recallDb, { query: "latesubmarker", project: "app", includeNoise: true })).toHaveLength(1);
	});

	test("uses the main repo origin name and keeps old heuristic results when no repo is nearby", () => {
		const parent = join(fakeHome, "parent2");
		const repo = join(parent, "app");
		initRepo(repo);
		git(repo, ["remote", "add", "origin", "https://example.test/acme/remote-app.git"]);
		const wt = join(parent, "app-fix");
		git(repo, ["worktree", "add", "-q", "--detach", wt]);
		writeLog("wt-origin", wt, "originmarker");
		indexRecallSessions(recallDb, { homeDir: fakeHome, backfill: true });
		const raw = new Database(recallDb);
		try {
			raw.exec("UPDATE sessions SET project = 'parent2/app' WHERE id = 'omp:wt-origin'");
		} finally {
			raw.close();
		}
		rmSync(wt, { recursive: true, force: true });
		expect(deriveProjectFromPath(wt, undefined, undefined, {}, undefined, fakeHome)).toBe("remote-app");
		indexRecallSessions(recallDb, { homeDir: fakeHome, backfill: true });
		const db = new Database(recallDb, { readonly: true });
		try {
			expect(db.query("SELECT project FROM sessions WHERE id = 'omp:wt-origin'").get()).toEqual({ project: "remote-app" });
		} finally {
			db.close();
		}
		expect(recallSessions(recallDb, { query: "originmarker", project: "remote-app", includeNoise: true })).toHaveLength(1);

		const gone = join(fakeHome, "workspace", "ghost-fix");
		expect(findRemovedWorktreeRepo(gone, undefined, fakeHome)).toBeNull();
		expect(deriveProjectFromPath(gone, undefined, undefined, {}, undefined, fakeHome)).toBe("ghost");
	});

	test("does not rewrite stored names that were not hyphen prefixes of the deleted directory", () => {
		const parent = join(fakeHome, "parent3");
		const sibling = join(parent, "foo");
		initRepo(sibling);
		const gone = join(parent, "foo-bar");
		initRepo(gone);
		writeLog("gone-bar", gone, "counterbar");
		writeLog("gone-full", gone, "counterfull");
		rmSync(gone, { recursive: true, force: true });
		indexRecallSessions(recallDb, { homeDir: fakeHome, backfill: true });
		const raw = new Database(recallDb);
		try {
			raw.exec("UPDATE sessions SET project = 'bar' WHERE id = 'omp:gone-bar'");
			raw.exec("UPDATE sessions SET project = 'foo-bar' WHERE id = 'omp:gone-full'");
		} finally {
			raw.close();
		}
		indexRecallSessions(recallDb, { homeDir: fakeHome, backfill: true });
		const db = new Database(recallDb, { readonly: true });
		try {
			expect(db.query("SELECT project FROM sessions WHERE id = 'omp:gone-bar'").get()).toEqual({ project: "bar" });
			expect(db.query("SELECT project FROM sessions WHERE id = 'omp:gone-full'").get()).toEqual({ project: "foo-bar" });
		} finally {
			db.close();
		}

		// A qualified old name only matches when its parent segment names the missing directory's parent.
		const otherParent = join(fakeHome, "otherparent");
		const otherRepo = join(otherParent, "foo");
		initRepo(otherRepo);
		const otherGone = join(otherParent, "foo-bar");
		initRepo(otherGone);
		writeLog("wrong-parent", otherGone, "wrongparentmarker");
		rmSync(otherGone, { recursive: true, force: true });
		indexRecallSessions(recallDb, { homeDir: fakeHome, backfill: true });
		const raw2 = new Database(recallDb);
		try {
			raw2.exec("UPDATE sessions SET project = 'elsewhere/foo' WHERE id = 'omp:wrong-parent'");
		} finally {
			raw2.close();
		}
		indexRecallSessions(recallDb, { homeDir: fakeHome, backfill: true });
		const db2 = new Database(recallDb, { readonly: true });
		try {
			expect(db2.query("SELECT project FROM sessions WHERE id = 'omp:wrong-parent'").get()).toEqual({ project: "elsewhere/foo" });
		} finally {
			db2.close();
		}
	});
});
