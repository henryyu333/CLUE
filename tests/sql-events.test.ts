import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqlite } from "../src/core/sqlite.ts";
import { readSqlEvents } from "../src/recall/sql-events.ts";

function extractSqlEvents(harness: string, path: string, sessionId: string) {
	const db = openSqlite(path, { readonly: true });
	try {
		return readSqlEvents(db, harness, sessionId);
	} finally {
		db.close();
	}
}

let root: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "clue-sql-events-"));
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

function createDb(name: string, schema: string, seed: (db: Database) => void): string {
	const path = join(root, name);
	const db = new Database(path);
	try {
		db.exec(schema);
		seed(db);
	} finally {
		db.close();
	}
	return path;
}

const OPENCODE_V2_SCHEMA = `
	CREATE TABLE session_v2 (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, parent_id TEXT, slug TEXT NOT NULL, directory TEXT NOT NULL, title TEXT, version TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL);
	CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
	CREATE TABLE session_part (message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL, type TEXT NOT NULL, call_id TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (message_id, ordinal));
`;

function addSession(db: Database, id: string, time: number): void {
	db.query("INSERT INTO session_v2 VALUES (?, 'project', NULL, 'slug', '/workspace/demo', ?, '2.4.0', ?, ?)").run(
		id,
		id,
		time,
		time,
	);
}

function addMessage(
	db: Database,
	id: string,
	sessionId: string,
	type: string,
	seq: number,
	time: number,
	data: Record<string, unknown>,
): void {
	db.query("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)").run(
		id,
		sessionId,
		type,
		seq,
		time,
		time,
		JSON.stringify(data),
	);
}

function addPart(
	db: Database,
	messageId: string,
	sessionId: string,
	ordinal: number,
	timeCreated: number,
	timeUpdated: number,
	data: Record<string, unknown>,
): void {
	db.query("INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
		messageId,
		sessionId,
		ordinal,
		String(data.type),
		typeof data.id === "string" ? data.id : null,
		timeCreated,
		timeUpdated,
		JSON.stringify(data),
	);
}

function toolPart(
	id: string,
	status: "completed" | "error" | "running",
	command: string,
	extra: { text?: string; exit?: unknown; error?: Record<string, unknown> } = {},
): Record<string, unknown> {
	const state: Record<string, unknown> = { status, input: { command } };
	if (extra.text !== undefined) state.content = [{ type: "text", text: extra.text }];
	if (status === "completed") state.metadata = extra.exit === undefined ? {} : { exit: extra.exit };
	if (extra.error) state.error = extra.error;
	return { type: "tool", id, name: "shell", state };
}

describe("SQLite tool event extraction", () => {
	test("extracts OpenCode v2 session_part evidence with parser-aligned seq, exit codes, and isolation", () => {
		const time = Date.parse("2026-12-18T10:00:00.000Z");
		const path = createDb("opencode.db", OPENCODE_V2_SCHEMA, db => {
			addSession(db, "oc1", time);
			addSession(db, "oc2", time);
			addMessage(db, "m1", "oc1", "user", 1, time, { text: "run tests" });
			addMessage(db, "m2", "oc1", "assistant", 2, time + 1000, { content: [] });
			addPart(db, "m2", "oc1", 0, time + 1100, time + 1500, {
				...toolPart("call_fail", "completed", "bun test --token=s3cret", {
					text: "fail output\nError: expected true",
					exit: 1,
				}),
				time: { created: time + 1100, completed: time + 1500 },
			});
			addPart(db, "m2", "oc1", 1, time + 1600, time + 1700, {
				...toolPart("call_unknown", "completed", "echo ok", { text: "ok" }),
				time: { created: time + 1600, completed: time + 1700 },
			});
			addPart(db, "m2", "oc1", 2, time + 1800, time + 1900, {
				...toolPart("call_err", "error", "rm -rf build", {
					error: { type: "ToolError", message: "permission denied" },
				}),
				time: { created: time + 1800, completed: time + 1900 },
			});
			addPart(db, "m2", "oc1", 3, time + 2000, time + 2000, toolPart("call_running", "running", "sleep 1"));
			addPart(db, "m2", "oc1", 4, time + 2100, time + 2100, {
				type: "tool",
				name: "shell",
				state: { status: "completed", input: { command: "echo no id" }, metadata: { exit: 0 } },
			});
			addPart(db, "m2", "oc1", 5, time + 2200, time + 2200, toolPart("call_string", "completed", "echo string", { exit: "0" }));
			db.query("INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
				"m2",
				"oc1",
				6,
				"tool",
				"call_corrupt",
				time + 2300,
				time + 2300,
				"{not-json",
			);
			addMessage(db, "m3", "oc1", "user", 3, time + 2400, { text: "try again" });
			addMessage(db, "m4", "oc1", "assistant", 4, time + 2500, { content: [] });
			addPart(db, "m4", "oc1", 0, time + 2500, time + 2500, { type: "text", text: "Retrying now" });
			addPart(db, "m4", "oc1", 1, time + 2600, time + 3000, {
				...toolPart("call_pass", "completed", "bun test", { text: "all pass", exit: 0 }),
				time: { created: time + 2600, completed: time + 3000 },
			});

			addMessage(db, "o1", "oc2", "user", 1, time, { text: "other session" });
			addMessage(db, "o2", "oc2", "assistant", 2, time + 10, { content: [] });
			addPart(db, "o2", "oc2", 0, time + 20, time + 30, toolPart("call_other", "completed", "echo OTHER_SESSION", { exit: 0 }));
		});

		const events = extractSqlEvents("opencode", path, "opencode:oc1");
		expect(events.map(event => event.eventId)).toEqual([
			"call_fail",
			"call_unknown",
			"call_err",
			"call_string",
			"call_pass",
		]);
		expect(events.map(event => event.seq)).toEqual([1, 1, 1, 1, 3]);
		expect(events.map(event => event.exitCode)).toEqual([1, null, null, null, 0]);
		expect(events[0]!.command).toContain("bun test");
		expect(events[0]!.command).not.toContain("s3cret");
		expect(events[0]!.error).toBe("Error: expected true");
		expect(events[0]!.ts).toBe(new Date(time + 1500).toISOString());
		expect(events[1]!.error).toBeNull();
		expect(events[2]!.error).toBe("permission denied");
		expect(events[4]!.ts).toBe(new Date(time + 3000).toISOString());

		const other = extractSqlEvents("opencode", path, "opencode:oc2");
		expect(other).toHaveLength(1);
		expect(other[0]!.eventId).toBe("call_other");
		expect(other[0]!.seq).toBe(1);
		expect(events.every(event => !event.command.includes("OTHER_SESSION"))).toBe(true);
		expect(extractSqlEvents("opencode", path, "opencode:missing")).toEqual([]);
		expect(extractSqlEvents("opencode", path, "hermes:oc1")).toEqual([]);
	});

	test("extracts OpenCode inline v2 and legacy tool evidence without using part ids as call ids", () => {
		const time = Date.parse("2026-12-18T11:00:00.000Z");
		const inlinePath = createDb(
			"opencode-inline.db",
			OPENCODE_V2_SCHEMA.replace(/CREATE TABLE session_part[^;]+;/, ""),
			db => {
				addSession(db, "inline", time);
				addMessage(db, "u1", "inline", "user", 1, time, { text: "inline prompt" });
				addMessage(db, "a1", "inline", "assistant", 2, time + 500, {
					content: [
						{ type: "text", text: "inline assistant" },
						{
							...toolPart("call_inline", "completed", "echo inline", { text: "inline", exit: 0 }),
							time: { created: time + 100, completed: time + 900 },
						},
					],
				});
			},
		);
		expect(extractSqlEvents("opencode", inlinePath, "opencode:inline")).toEqual([
			{
				seq: 2,
				ts: new Date(time + 900).toISOString(),
				command: "echo inline",
				exitCode: 0,
				error: null,
				eventId: "call_inline",
			},
		]);

		const legacyPath = createDb(
			"opencode-legacy.db",
			`CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER, parent_id TEXT);
			 CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
			 CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);`,
			db => {
				db.query("INSERT INTO session VALUES ('leg1', '/workspace/legacy', 'Legacy', ?, ?, NULL)").run(time, time);
				db.query("INSERT INTO message VALUES ('mu', 'leg1', ?, ?)").run(time, JSON.stringify({ role: "user" }));
				db.query(
					"INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)",
				).run("pu", "mu", "leg1", time, time, JSON.stringify({ type: "text", text: "legacy prompt" }));
				db.query("INSERT INTO message VALUES ('ma', 'leg1', ?, ?)").run(
					time + 1000,
					JSON.stringify({ role: "assistant" }),
				);
				db.query(
					"INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)",
				).run(
					"ptext",
					"ma",
					"leg1",
					time + 1000,
					time + 1000,
					JSON.stringify({ type: "text", text: "legacy assistant note" }),
				);
				db.query(
					"INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)",
				).run(
					"ptool",
					"ma",
					"leg1",
					time + 1100,
					time + 1500,
					JSON.stringify({
						type: "tool",
						callID: "call_legacy",
						tool: "bash",
						state: {
							status: "completed",
							input: { command: "git status" },
							output: "fatal: not a git repository",
							metadata: { exit: 128 },
							time: { start: time + 1100, end: time + 1500 },
						},
					}),
				);
				db.query(
					"INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)",
				).run(
					"pnocall",
					"ma",
					"leg1",
					time + 1700,
					time + 1700,
					JSON.stringify({
						type: "tool",
						id: "part-id-not-a-call-id",
						state: { status: "completed", input: { command: "echo wrong id" }, output: "", metadata: { exit: 0 } },
					}),
				);
			},
		);
		const legacy = extractSqlEvents("opencode", legacyPath, "opencode:leg1");
		expect(legacy).toHaveLength(1);
		expect(legacy[0]!.eventId).toBe("call_legacy");
		expect(legacy[0]!.seq).toBe(2);
		expect(legacy[0]!.command).toBe("git status");
		expect(legacy[0]!.exitCode).toBe(128);
		expect(legacy[0]!.ts).toBe(new Date(time + 1500).toISOString());
		expect(legacy[0]!.error).toContain("fatal");
	});

	test("extracts Hermes id-paired commands with aligned seq, unknown exits, and ambiguous evidence", () => {
		const path = createDb(
			"hermes.db",
			`CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT NOT NULL, display_name TEXT, started_at REAL NOT NULL, ended_at REAL, cwd TEXT, parent_session_id TEXT);
			 CREATE TABLE messages (
				id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, role TEXT NOT NULL,
				content TEXT, tool_call_id TEXT, tool_calls TEXT, tool_name TEXT, timestamp REAL NOT NULL,
				_compressed_summary INTEGER DEFAULT 0
			 );`,
			db => {
				db.query("INSERT INTO sessions VALUES ('h1', 'cli', 'Main', 1000, NULL, '/workspace/h', NULL)").run();
				db.query("INSERT INTO sessions VALUES ('h2', 'cli', 'Other', 2000, NULL, '/workspace/h', NULL)").run();
				const msg = (
					sessionId: string,
					role: string,
					content: string | null,
					timestamp: number,
					extra: { tool_call_id?: string; tool_calls?: unknown; compressed?: number } = {},
				) => {
					db.query(
						"INSERT INTO messages (session_id, role, content, tool_call_id, tool_calls, timestamp, _compressed_summary) VALUES (?, ?, ?, ?, ?, ?, ?)",
					).run(
						sessionId,
						role,
						content,
						extra.tool_call_id ?? null,
						extra.tool_calls === undefined ? null : JSON.stringify(extra.tool_calls),
						timestamp,
						extra.compressed ?? 0,
					);
				};
				const call = (id: string, command: string) => ({
					id,
					type: "function",
					function: { name: "terminal", arguments: JSON.stringify({ command }) },
				});

				msg("h1", "user", "fix build", 1000);
				msg("h1", "assistant", null, 1001, {
					tool_calls: [call("call_fail", "npm test"), call("call_unknown", "npm run lint"), call("call_unpaired", "echo never")],
				});
				msg("h1", "tool", JSON.stringify({ output: "FAIL\nError: expected 2", exit_code: 1, error: null }), 1002, {
					tool_call_id: "call_fail",
				});
				msg("h1", "tool", "plain output without exit code", 1003, { tool_call_id: "call_unknown" });
				msg("h1", "assistant", "I found the bug", 1005, { tool_calls: [call("call_pass", "bun test")] });
				msg("h1", "tool", JSON.stringify({ output: "all green", exit_code: 0, error: null }), 1006, {
					tool_call_id: "call_pass",
				});
				msg("h1", "tool", JSON.stringify({ output: "orphan", exit_code: 0 }), 1007, { tool_call_id: "call_orphan" });
				msg("h1", "assistant", null, 1008, {
					tool_calls: [
						{ id: "call_badargs", type: "function", function: { name: "terminal", arguments: "{not-json" } },
						{ type: "function", function: { name: "terminal", arguments: JSON.stringify({ command: "echo no id" }) } },
						call("call_errorenvelope", "unknown-tool"),
					],
				});
				msg("h1", "tool", JSON.stringify({ output: "bad args", exit_code: 0 }), 1009, {
					tool_call_id: "call_badargs",
				});
				msg("h1", "tool", JSON.stringify({ output: "", exit_code: null, error: "permission denied" }), 1010, {
					tool_call_id: "call_errorenvelope",
				});
				msg("h1", "assistant", null, 1011, { tool_calls: [call("call_string_exit", "false")] });
				msg("h1", "tool", JSON.stringify({ output: "error output", exit_code: "1", error: null }), 1012, {
					tool_call_id: "call_string_exit",
				});
				msg("h1", "assistant", "compressed summary", 1013, { compressed: 1 });
				msg("h1", "user", "thanks", 1014);
				msg("h1", "tool", JSON.stringify({ output: "cross", exit_code: 0 }), 1015, { tool_call_id: "call_h2_only" });
				msg("h1", "assistant", null, 1016, { tool_calls: [call("call_h1_only", "echo h1 only")] });

				msg("h2", "user", "other prompt", 2000);
				msg("h2", "assistant", null, 2001, { tool_calls: [call("call_h2_only", "echo h2")] });
				msg("h2", "tool", JSON.stringify({ output: "h2", exit_code: 0 }), 2002, { tool_call_id: "call_h2_only" });
				msg("h2", "tool", JSON.stringify({ output: "cross", exit_code: 0 }), 2003, { tool_call_id: "call_h1_only" });
			},
		);

		const events = extractSqlEvents("hermes", path, "hermes:h1");
		expect(events.map(event => event.eventId)).toEqual([
			"call_fail",
			"call_unknown",
			"call_pass",
			"call_errorenvelope",
			"call_string_exit",
		]);
		expect(events.map(event => event.seq)).toEqual([1, 1, 2, 2, 2]);
		expect(events.map(event => event.exitCode)).toEqual([1, null, 0, null, null]);
		expect(events[0]!.command).toBe("npm test");
		expect(events[0]!.error).toBe("Error: expected 2");
		expect(events[0]!.ts).toBe(new Date(1002 * 1000).toISOString());
		expect(events[1]!.error).toBeNull();
		expect(events[2]!.error).toBeNull();
		expect(events[2]!.ts).toBe(new Date(1006 * 1000).toISOString());
		expect(events[3]!.command).toBe("unknown-tool");
		expect(events[3]!.error).toBe("permission denied");
		expect(events[4]!.command).toBe("false");

		const other = extractSqlEvents("hermes", path, "hermes:h2");
		expect(other).toHaveLength(1);
		expect(other[0]!.eventId).toBe("call_h2_only");
		expect(other[0]!.seq).toBe(1);
		expect(other[0]!.command).toBe("echo h2");
		expect(other[0]!.exitCode).toBe(0);
		expect(extractSqlEvents("hermes", path, "hermes:missing")).toEqual([]);
		expect(extractSqlEvents("hermes", path, "opencode:h1")).toEqual([]);
	});

	test("reads Hermes schema without _compressed_summary and ignores blank pairing ids", () => {
		const path = createDb(
			"hermes-no-compressed.db",
			`CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT NOT NULL, started_at REAL NOT NULL, cwd TEXT);
			 CREATE TABLE messages (
				id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, role TEXT NOT NULL,
				content TEXT, tool_call_id TEXT, tool_calls TEXT, tool_name TEXT, timestamp REAL NOT NULL
			 );`,
			db => {
				db.query("INSERT INTO sessions VALUES ('new1', 'cli', 3000, '/workspace/new')").run();
				db.query("INSERT INTO messages (session_id, role, content, timestamp) VALUES ('new1', 'user', 'newer prompt', 3000)").run();
				db.query("INSERT INTO messages (session_id, role, content, tool_calls, timestamp) VALUES (?, ?, ?, ?, ?)").run(
					"new1",
					"assistant",
					null,
					JSON.stringify([
						{
							id: "call_new",
							call_id: "call_new",
							type: "function",
							function: { name: "terminal", arguments: JSON.stringify({ command: "echo newer" }) },
						},
					]),
					3001,
				);
				db.query("INSERT INTO messages (session_id, role, content, tool_call_id, timestamp) VALUES (?, ?, ?, ?, ?)").run(
					"new1",
					"tool",
					JSON.stringify({ output: "newer", exit_code: 0, error: null }),
					"call_new",
					3002,
				);
				db.query("INSERT INTO messages (session_id, role, content, tool_call_id, timestamp) VALUES (?, ?, ?, ?, ?)").run(
					"new1",
					"tool",
					JSON.stringify({ exit_code: 0 }),
					"   ",
					3003,
				);
			},
		);
		expect(extractSqlEvents("hermes", path, "hermes:new1")).toEqual([
			{
				seq: 1,
				ts: new Date(3002 * 1000).toISOString(),
				command: "echo newer",
				exitCode: 0,
				error: null,
				eventId: "call_new",
			},
		]);
		expect(extractSqlEvents("unknown", path, "unknown:new1")).toEqual([]);
	});
});
