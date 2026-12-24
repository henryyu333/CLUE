import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { inspectHarnessAdapters } from "../src/adapters/status.ts";
import { buildBootSnapshot, ensureClueStorage, loadClueConfig } from "../src/core/index.ts";
import { fileHistoryReport, queryFileHistory } from "../src/recall/evidence.ts";
import {
	RECALL_SCHEMA_VERSION,
	indexRecallSessions,
	noteWorkerSession,
	openRecallDb,
	recallSessions,
	showSessionWindow,
} from "../src/recall/index.ts";

let root: string;
let db: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "clue-tools-"));
	db = join(root, "recall.db");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function writeLines(path: string, lines: unknown[]): string {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, lines.map(line => JSON.stringify(line)).join("\n"));
	return path;
}

const at = (minute: number) => `2026-12-20T10:${String(minute).padStart(2, "0")}:00.000Z`;

/** OMP transcript: each step is a user request followed by tool calls. */
function writeOmp(
	id: string,
	cwd: string,
	steps: Array<{ ask: string; calls?: Array<{ name: string; args: unknown; error?: string; output?: string }> }>,
	dir = "sample",
): string {
	const lines: unknown[] = [{ type: "session", id, cwd, timestamp: at(0) }];
	let n = 0;
	for (const step of steps) {
		lines.push({ type: "message", timestamp: at(++n), message: { role: "user", content: step.ask } });
		for (const call of step.calls ?? []) {
			const callId = `${id}-${++n}`;
			lines.push({
				type: "message", timestamp: at(n),
				message: { role: "assistant", content: [{ type: "toolCall", id: callId, name: call.name, arguments: call.args }] },
			});
			lines.push({
				type: "message", timestamp: at(n),
				message: {
					role: "toolResult", toolCallId: callId, isError: call.error !== undefined,
					content: [{ type: "text", text: call.error ?? call.output ?? "ok" }],
				},
			});
		}
	}
	return writeLines(join(root, ".omp", "agent", "sessions", dir, `2026-12-20T10-00-00-000Z_${id}.jsonl`), lines);
}

describe("writes from another clue version", () => {
	/** The session upsert shipped in v0.2.1, which a host started before the upgrade keeps running. */
	function writeAsOlderBuild(content: string): void {
		const old = new Database(db);
		try {
			old.transaction(() => {
				old.query("DELETE FROM messages WHERE session_id = 'omp:one'").run();
				old.query(
					`INSERT INTO sessions (id, source_key, harness, project, cwd, title, first_user_msg, last_user_msg, source_path, started_at, updated_at, is_noise, msg_count, title_search_tokens)
					 VALUES ('omp:one', 'omp:/x', 'omp', 'global', '', ?, '', '', '/x', '', '', 0, 1, '')
					 ON CONFLICT(id) DO UPDATE SET project=excluded.project, title=excluded.title, source_key=excluded.source_key`,
				).run(content);
			})();
		} finally {
			old.close();
		}
	}

	test("a host still running an older clue cannot overwrite indexed sessions", () => {
		writeOmp("one", "/Users/sample/workspace/alpha", [{ ask: "keep the zebra parser" }]);
		indexRecallSessions(db, { homeDir: root });
		expect(() => writeAsOlderBuild("polluted")).toThrow("重启");
		const [hit] = recallSessions(db, { query: "zebra parser", project: "alpha" });
		expect(hit?.sessionId).toBe("omp:one");
		expect(hit?.project).toBe("alpha");
	});

	test("upgrading re-reads logs an older clue had marked unchanged", () => {
		writeOmp("one", "/Users/sample/workspace/alpha", [{ ask: "keep the zebra parser" }]);
		indexRecallSessions(db, { homeDir: root });
		const raw = new Database(db);
		raw.exec(`DROP TRIGGER sessions_writer_insert; DROP TRIGGER sessions_writer_update; DROP TABLE tool_events; DROP TABLE session_roles;
			UPDATE index_sources SET source_key = substr(source_key, instr(source_key, '|') + 1);
			UPDATE sessions SET source_key = substr(source_key, instr(source_key, '|') + 1), project = 'global';
			UPDATE messages SET content = 'polluted text'; PRAGMA user_version = 4;`);
		raw.close();
		expect(indexRecallSessions(db, { homeDir: root }).indexedSessions).toBe(1);
		expect(recallSessions(db, { query: "zebra parser", project: "alpha" })[0]?.project).toBe("alpha");
		expect(indexRecallSessions(db, { homeDir: root }).skippedUnchanged).toBe(1);
	});

	test("an index where a v2 build recreated its old full-text tables repairs itself", () => {
		const log = writeOmp("one", "/Users/sample/workspace/alpha", [{ ask: "keep the zebra parser" }]);
		indexRecallSessions(db, { homeDir: root });
		const raw = new Database(db);
		raw.exec(`CREATE VIRTUAL TABLE messages_fts USING fts5(content, content='messages', content_rowid='id', tokenize='trigram');
			CREATE TRIGGER messages_ad AFTER DELETE ON messages BEGIN
				INSERT INTO messages_fts(messages_fts, rowid, content) VALUES ('delete', old.id, old.content);
			END;`);
		raw.close();
		rmSync(log);
		writeOmp("one", "/Users/sample/workspace/alpha", [{ ask: "keep the giraffe parser" }]);
		expect(indexRecallSessions(db, { homeDir: root, rebuild: true }).indexedSessions).toBe(1);
		expect(recallSessions(db, { query: "giraffe parser", project: "alpha" })).toHaveLength(1);
		const check = new Database(db, { readonly: true });
		expect(check.query("SELECT name FROM sqlite_master WHERE name LIKE 'messages_fts%' OR name = 'messages_ad'").all()).toEqual([]);
		check.close();
	});

	test("ranking follows sessions written before the chunk lookup existed and by hosts that do not know it", () => {
		writeOmp("one", "/Users/sample/workspace/alpha", [{ ask: "keep the zebra parser" }, { ask: "zebra stripes later" }]);
		writeOmp("two", "/Users/sample/workspace/beta", [{ ask: "zebra parser elsewhere" }]);
		indexRecallSessions(db, { homeDir: root });
		const ids = (query: string, opts = {}) =>
			recallSessions(db, { query, project: "alpha", ...opts }).map(h => `${h.sessionId}#${h.seq}`);
		const expected = ids("zebra parser");
		expect(expected).toEqual(["omp:one#1"]);

		// An index last written by v0.2.6 has neither the table nor its triggers.
		const raw = new Database(db);
		raw.exec("DROP TRIGGER chunk_refs_ai; DROP TRIGGER chunk_refs_ad; DROP TABLE chunk_refs; DROP INDEX idx_sessions_filter;");
		raw.close();
		expect(ids("zebra parser")).toEqual(expected);
		expect(ids("zebra", { since: at(2) })).toEqual(["omp:one#2"]);
		expect(ids("zebra", { until: at(1) })).toEqual(["omp:one#1"]);
		expect(ids("zebra", { role: "assistant" })).toEqual([]);
		expect(ids("zebra parser", { allProjects: true }).sort()).toEqual(["omp:one#1", "omp:two#1"]);

		// v0.2.6 writes rows directly and knows nothing about the lookup.
		const old = new Database(db);
		old.exec("PRAGMA foreign_keys = ON");
		old.exec("DELETE FROM messages WHERE session_id = 'omp:one'");
		old.exec(`INSERT INTO messages (session_id, seq, role, ts, content) VALUES ('omp:one', 7, 'user', '', 'giraffe parser')`);
		old.exec(`INSERT INTO message_chunks (message_id, session_id, chunk_idx, char_offset, content, search_tokens)
			VALUES (last_insert_rowid(), 'omp:one', 0, 0, 'giraffe parser', 'giraffe parser')`);
		expect(old.query("SELECT count(*) AS n FROM chunk_refs WHERE chunk_id NOT IN (SELECT id FROM message_chunks)").get()).toEqual({ n: 0 });
		old.close();
		expect(ids("giraffe parser")).toEqual(["omp:one#7"]);
		// "stripes" was only in the deleted text; "zebra" would still match the session title.
		expect(ids("stripes")).toEqual([]);
	});

	test("an index from a newer clue stays searchable but is never written", () => {
		writeOmp("one", "/Users/sample/workspace/alpha", [{ ask: "keep the zebra parser" }]);
		indexRecallSessions(db, { homeDir: root });
		const raw = new Database(db);
		raw.exec(`PRAGMA user_version = ${RECALL_SCHEMA_VERSION + 1}`);
		raw.close();
		writeOmp("two", "/Users/sample/workspace/alpha", [{ ask: "another zebra parser" }]);
		const summary = indexRecallSessions(db, { homeDir: root });
		expect(summary.indexedSessions).toBe(0);
		expect(summary.warnings.join()).toContain("升级 clue");
		expect(recallSessions(db, { query: "zebra parser", project: "alpha" }).map(h => h.sessionId)).toEqual(["omp:one"]);
		expect(() => openRecallDb(db)).toThrow("升级 clue");
	});
});

describe("file history", () => {
	test("finds successful edits from every harness by repository path, across worktrees, with the request behind each", () => {
		const repo = join(root, "workspace", "alpha");
		const worktree = join(root, "workspace", "alpha-fix");
		mkdirSync(join(repo, ".git"), { recursive: true });
		mkdirSync(join(repo, "src"), { recursive: true });
		writeFileSync(join(repo, "src", "app.ts"), "");
		writeOmp("hashline", worktree, [
			{ ask: "Rename the button", calls: [{ name: "edit", args: { input: "[src/app.ts#1A2B]\nPUT 1.=1:\n+x" } }] },
			{ ask: "Only look at it", calls: [{ name: "read", args: { path: "src/app.ts" } }] },
			{ ask: "Make it blue", calls: [{ name: "edit", args: { path: "src/app.ts", old_string: "a", new_string: "b" } }] },
		]);
		writeOmp("failed", repo, [{ ask: "Broken edit", calls: [{ name: "edit", args: { path: "src/app.ts" }, error: "no match" }] }]);
		writeOmp("namesake", repo, [{ ask: "Other file", calls: [{ name: "write", args: { path: "lib/app.ts", content: "" } }] }]);
		writeOmp("elsewhere", join(root, "workspace", "beta"), [{ ask: "Beta", calls: [{ name: "write", args: { path: "src/app.ts" } }] }]);
		writeLines(join(root, ".claude", "projects", "p", "c1.jsonl"), [
			{ type: "user", cwd: repo, timestamp: at(1), message: { role: "user", content: "Claude request" } },
			{ type: "assistant", timestamp: at(2), message: { role: "assistant", content: [{ type: "tool_use", id: "t", name: "Edit", input: { file_path: join(repo, "src", "app.ts") } }] } },
			{ type: "user", timestamp: at(3), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "done" }] } },
		]);
		writeLines(join(root, ".codex", "sessions", "2026", "rollout-x.jsonl"), [
			{ type: "session_meta", timestamp: at(0), payload: { session_id: "x1", cwd: repo } },
			{ type: "response_item", timestamp: at(1), payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Codex request" }] } },
			{ type: "response_item", timestamp: at(2), payload: { type: "custom_tool_call", call_id: "k", name: "apply_patch", input: "*** Begin Patch\n*** Update File: src/app.ts\n@@\n-a\n+b\n*** End Patch" } },
			{ type: "response_item", timestamp: at(3), payload: { type: "custom_tool_call_output", call_id: "k", output: JSON.stringify({ output: "Success", metadata: { exit_code: 0 } }) } },
		]);
		writeLines(join(root, ".gemini", "antigravity", "brain", "g1", ".system_generated", "logs", "transcript_full.jsonl"), [
			{ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: at(1), content: `Work in ${repo} and ${repo}/src and ${repo}/docs` },
			{ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", created_at: at(2), tool_calls: [{ name: "edit_file", args: { Path: JSON.stringify(join(repo, "src", "app.ts")), Target: "a", Replacement: "b" } }] },
			{ step_index: 2, source: "MODEL", type: "GENERIC", created_at: at(3), status: "DONE", content: "ok" },
		]);
		indexRecallSessions(db, { homeDir: root });

		const scope = { project: "alpha", limit: 20 };
		const expected = ["agy:g1", "claude:c1", "codex:x1", "omp:hashline"];
		for (const [file, cwd] of [["src/app.ts", repo], ["app.ts", join(repo, "src")], [join(repo, "src", "app.ts"), root], [join(worktree, "src", "app.ts"), repo]] as const) {
			const { hits } = queryFileHistory(db, file, cwd, scope, []);
			if (file.startsWith(worktree)) expect(hits.map(h => h.sessionId)).toEqual(["omp:hashline"]);
			else expect(hits.map(h => h.sessionId).sort()).toEqual(expected);
		}
		const omp = queryFileHistory(db, "src/app.ts", repo, scope, []).hits.find(h => h.sessionId === "omp:hashline")!;
		expect(omp.edits).toBe(2);
		expect(omp.requests.map(r => r.text)).toEqual(["Rename the button", "Make it blue"]);
		expect(queryFileHistory(db, "src/app.ts", repo, { ...scope, allProjects: true }, []).hits.map(h => h.sessionId)).toContain("omp:elsewhere");
	});

	test("reports how many sessions modified the file even when the list is cut short", () => {
		const cwd = "/Users/sample/workspace/alpha";
		for (const id of ["a", "b", "c"]) writeOmp(id, cwd, [{ ask: id, calls: [{ name: "write", args: { path: "src/page.ts" } }] }]);
		indexRecallSessions(db, { homeDir: root });
		const report = (limit: number, json = false) => fileHistoryReport(db, "src/page.ts", root, { project: "alpha", limit }, json);
		expect(report(2).startsWith("3 场会话修改过 src/page.ts，以下是最近 2 场，")).toBe(true);
		expect(report(3).startsWith("3 场会话修改过 src/page.ts，按最近修改排列")).toBe(true);
		const parsed = JSON.parse(report(1, true));
		expect([parsed.total, parsed.hits.length]).toEqual([3, 1]);
	});

	test("memory_recall takes either a query or a file, and explains misuse", () => {
		const config = loadClueConfig(join(root, "memory"));
		const paths = ensureClueStorage(config);
		const env = { ...process.env, HOME: root, USERPROFILE: root, CLUE_HOME: paths.home, CLUE_ROLE: "", CLUE_MODE: "normal" };
		writeOmp("one", join(root, "workspace", "alpha"), [{ ask: "Add the page", calls: [{ name: "write", args: { path: "src/page.ts" } }] }]);
		const cli = (...args: string[]) => execFileSync(process.execPath, ["src/cli.ts", "recall", ...args, "--project", "alpha"], { env, encoding: "utf8" });
		expect(cli("--file", "src/page.ts")).toContain("起因: #1 Add the page");
		expect(JSON.parse(cli("--file", "src/page.ts", "--json")).hits[0].sessionId).toBe("omp:one");
		const call = (args: object, id: number) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "memory_recall", arguments: { project: "alpha", ...args } } });
		const input = `${[call({ file: "src/page.ts" }, 1), call({}, 2), call({ file: "a", query: "b" }, 3)].map(r => JSON.stringify(r)).join("\n")}\n`;
		const out = execFileSync(process.execPath, ["src/cli.ts", "mcp"], { env, encoding: "utf8", input }).trim().split("\n").map(l => JSON.parse(l));
		const result = (id: number) => out.find(r => r.id === id).result;
		expect(result(1).content[0].text).toContain("修改 1 次");
		expect(result(2).isError).toBe(true);
		expect(result(3).isError).toBe(true);
	});
});

test("show --include-tools pairs OMP, Claude and Codex calls with results and redacts them", () => {
	writeOmp("one", "/Users/sample/workspace/alpha", [
		{ ask: "Run it", calls: [
			{ name: "read", args: { path: "src/a.ts" }, output: "FILE BODY" },
			{ name: "bash", args: { command: "TOKEN=ghp_1234567890abcdefghijklmnopqrstuvwxyz run" }, error: "boom" },
		] },
	]);
	writeLines(join(root, ".claude", "projects", "p", "c1.jsonl"), [
		{ type: "user", cwd: "/Users/sample/workspace/alpha", timestamp: at(1), message: { role: "user", content: "Look around" } },
		{ type: "assistant", timestamp: at(2), message: { role: "assistant", content: [{ type: "thinking", thinking: "PRIVATE THOUGHT" }, { type: "tool_use", id: "t", name: "Grep", input: { pattern: "x" } }] } },
	]);
	indexRecallSessions(db, { homeDir: root });
	const omp = showSessionWindow(db, { idPrefix: "omp:one", project: "alpha", includeTools: true });
	expect(omp.tools?.map(t => [t.toolName, t.status])).toEqual([["read", "DONE"], ["bash", "ERROR"]]);
	expect(omp.message).toContain("FILE BODY");
	expect(omp.message).toContain("boom");
	expect(omp.message).not.toContain("ghp_");
	expect(recallSessions(db, { query: "FILE BODY", project: "alpha" })).toEqual([]);
	const claude = showSessionWindow(db, { idPrefix: "claude:c1", project: "alpha", includeTools: true });
	expect(claude.tools?.map(t => [t.toolName, t.status])).toEqual([["Grep", "PENDING"]]);
	expect(claude.message).not.toContain("PRIVATE THOUGHT");
});

describe("whose conversation a hit comes from", () => {
	test("labels the asking session and ranks delegated tasks below the user's own words without hiding them", () => {
		const cwd = "/Users/sample/workspace/alpha";
		writeOmp("mine", cwd, [{ ask: "Let us talk about the walrus cache" }]);
		writeOmp("byrole", cwd, [{ ask: "Implement the walrus cache, walrus cache first" }]);
		writeOmp("bymarker", cwd, [{ ask: "[task] walrus cache, walrus cache" }]);
		indexRecallSessions(db, { homeDir: root });
		noteWorkerSession(db, "omp:byrole");
		const hits = recallSessions(db, { query: "walrus cache", project: "alpha", currentSession: "omp:mine", dispatchedMarkers: ["[task]"] });
		expect([hits[0]!.sessionId, hits[0]!.isCurrent, hits[0]!.isDispatched]).toEqual(["omp:mine", true, false]);
		expect(hits.slice(1).map(h => [h.sessionId, h.isDispatched, h.isCurrent]).sort()).toEqual([
			["omp:bymarker", true, false],
			["omp:byrole", true, false],
		]);
		indexRecallSessions(db, { homeDir: root, rebuild: true });
		expect(recallSessions(db, { query: "walrus cache", project: "alpha" }).find(h => h.sessionId === "omp:byrole")?.isDispatched).toBe(true);
	});

	test("boot anchors prefer the user's conversations, and a worker hook records its own session", () => {
		const home = join(root, "memory");
		mkdirSync(home, { recursive: true });
		writeFileSync(join(home, "clue.config.json"), JSON.stringify({ recall: { dispatchedMarkers: ["[task]"] } }));
		const config = loadClueConfig(home);
		const paths = ensureClueStorage(config);
		const cwd = "/Users/sample/workspace/alpha";
		for (const [id, ask] of [["mine", "My own question"], ["t1", "[task] one"], ["t2", "[task] two"], ["t3", "[task] three"]] as const) {
			writeOmp(id, cwd, [{ ask }, { ask: `${ask} again` }]);
		}
		indexRecallSessions(paths.recallDbPath, { homeDir: root });
		expect(buildBootSnapshot(config, paths, cwd).block).toContain("My own question");
		execFileSync(process.execPath, ["src/cli.ts", "hook", "prompt", "--harness", "claude"], {
			env: { ...process.env, HOME: root, USERPROFILE: root, CLUE_HOME: home, CLUE_ROLE: "worker", CLUE_MODE: "" },
			input: JSON.stringify({ session_id: "w1", prompt: "do it", cwd }),
		});
		const raw = new Database(paths.recallDbPath, { readonly: true });
		expect(raw.query("SELECT session_id FROM session_roles").all()).toEqual([{ session_id: "claude:w1" }]);
		raw.close();
	});

	test("recall output tells the agent which hit is its own conversation", () => {
		const paths = ensureClueStorage(loadClueConfig(join(root, "memory")));
		writeOmp("mine", "/Users/sample/workspace/alpha", [{ ask: "walrus cache plan" }]);
		const env = { ...process.env, HOME: root, USERPROFILE: root, CLUE_HOME: paths.home, CLUE_ROLE: "", CLUE_HARNESS: "omp", CLUE_SESSION: "mine" };
		const input = `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_recall", arguments: { query: "walrus", project: "alpha" } } })}\n`;
		expect(execFileSync(process.execPath, ["src/cli.ts", "recall", "walrus", "--project", "alpha"], { env, encoding: "utf8" })).toContain("| 当前会话]");
		expect(execFileSync(process.execPath, ["src/cli.ts", "mcp"], { env, encoding: "utf8", input })).toContain("| 当前会话]");
	});
});

test("doctor flags a Codex hook whose approval no longer matches its command", () => {
	const codex = join(root, ".codex");
	mkdirSync(codex, { recursive: true });
	const command = "/bin/clue hook prompt --harness codex --with-boot";
	writeFileSync(join(codex, "hooks.json"), JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command, timeout: 5 }] }] } }));
	const status = () => inspectHarnessAdapters(root).find(a => a.harness === "codex")!;
	const approve = (cmd: string) => {
		const body = `{"event_name":"user_prompt_submit","hooks":[{"async":false,"command":${JSON.stringify(cmd)},"timeout":5,"type":"command"}]}`;
		writeFileSync(join(codex, "config.toml"), `[hooks.state."k"]\ntrusted_hash = "sha256:${createHash("sha256").update(body).digest("hex")}"\n`);
	};
	approve(`${command} --old`);
	expect(status().warnings).toContain("codex-hook-untrusted");
	expect(status().detail).toContain("/hooks");
	approve(command);
	expect(status().warnings).not.toContain("codex-hook-untrusted");
});
