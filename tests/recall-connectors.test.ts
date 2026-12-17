import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	editorGlobalStoragePaths,
	getRecallParsers,
	gooseSqlitePaths,
	indexRecallSessions,
	recallSessions,
	showSessionWindow,
	zedThreadsPath,
} from "../src/recall/index.ts";

const ENV_KEYS = ["XDG_DATA_HOME", "XDG_CONFIG_HOME", "APPDATA", "LOCALAPPDATA"];
let savedEnv: Record<string, string | undefined> = {};
let root: string;
let home: string;
let recallDb: string;

beforeEach(() => {
	savedEnv = {};
	for (const key of ENV_KEYS) {
		savedEnv[key] = process.env[key];
		delete process.env[key];
	}
	root = mkdtempSync(join(tmpdir(), "clue-recall-v3-"));
	home = join(root, "home");
	recallDb = join(root, "recall.db");
	mkdirSync(home, { recursive: true });
});

afterEach(() => {
	for (const key of ENV_KEYS) {
		const value = savedEnv[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	rmSync(root, { recursive: true, force: true });
});

function createDb(path: string, schema: string, seed?: (db: Database) => void): void {
	mkdirSync(dirname(path), { recursive: true });
	const db = new Database(path);
	try {
		db.exec(schema);
		seed?.(db);
	} finally {
		db.close();
	}
}

describe("v0.1.3 recall connectors and custom sources", () => {
	test("indexes Zed threads from JSON and zstd payloads with summary/title and folder_paths", () => {
		const dbPath = zedThreadsPath(home);
		createDb(
			dbPath,
			`CREATE TABLE threads (
				id TEXT PRIMARY KEY,
				summary TEXT,
				title TEXT,
				updated_at TEXT,
				data_type TEXT,
				data BLOB,
				folder_paths TEXT
			);`,
			db => {
				db.query("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?)").run(
					"z1",
					"Zed JSON chat",
					null,
					"2026-12-10T10:00:00.000Z",
					"json",
					JSON.stringify({
						messages: [
							{ role: "user", content: [{ type: "text", text: "ZED_JSON_USER_UNIQUE" }] },
							{ role: "assistant", content: "ZED_JSON_ASSISTANT_UNIQUE" },
						],
					}),
					JSON.stringify(["/Users/alice/workspace/zedproj"]),
				);
				db.query("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?)").run(
					"z2",
					null,
					"Zed zstd chat",
					"2026-12-10T11:00:00.000Z",
					"zstd",
					Bun.zstdCompressSync(
						Buffer.from(
							JSON.stringify({
								messages: [
									{ role: "user", content: "ZED_ZSTD_USER_UNIQUE" },
									{ role: "assistant", content: [{ type: "text", text: "ZED_ZSTD_ASSISTANT_UNIQUE" }] },
								],
							}),
						),
					),
					JSON.stringify(["/Users/alice/workspace/zedzstd"]),
				);
				// Corrupt row must be isolated without hurting the valid threads.
				db.query("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?)").run(
					"bad",
					"Broken thread",
					null,
					"2026-12-10T12:00:00.000Z",
					"zstd",
					Buffer.from("not-zstd-payload"),
					JSON.stringify(["/Users/alice/workspace/broken"]),
				);
			},
		);

		const first = indexRecallSessions(recallDb, { homeDir: home });
		expect(first.warnings).toHaveLength(0);
		expect(first.byHarness.zed?.sessions).toBe(2);

		const jsonHits = recallSessions(recallDb, { query: "ZED_JSON_USER_UNIQUE", project: "zedproj" });
		expect(jsonHits).toHaveLength(1);
		expect(jsonHits[0]!.sessionId).toBe("zed:z1");
		expect(jsonHits[0]!.title).toBe("Zed JSON chat");

		const zstdHits = recallSessions(recallDb, { query: "ZED_ZSTD_ASSISTANT_UNIQUE", project: "zedzstd" });
		expect(zstdHits).toHaveLength(1);
		expect(zstdHits[0]!.sessionId).toBe("zed:z2");
		expect(zstdHits[0]!.title).toBe("Zed zstd chat");

		const shown = showSessionWindow(recallDb, { idPrefix: "zed:z1", allProjects: true });
		expect(shown.ok).toBe(true);
		expect(shown.message).toContain("ZED_JSON_ASSISTANT_UNIQUE");

		const second = indexRecallSessions(recallDb, { homeDir: home });
		expect(second.indexedSessions).toBe(0);
		expect(second.skippedUnchanged).toBe(1);
	});

	test("indexes Goose SQLite and legacy JSONL with SQLite winning duplicate session IDs", () => {
		const sqlitePath = gooseSqlitePaths(home)[0]!;
		createDb(
			sqlitePath,
			`CREATE TABLE sessions (
				id TEXT PRIMARY KEY,
				description TEXT,
				created_at TEXT,
				updated_at TEXT,
				working_dir TEXT
			);
			CREATE TABLE messages (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				session_id TEXT,
				role TEXT,
				content TEXT,
				created_at TEXT
			);`,
			db => {
				db.query("INSERT INTO sessions VALUES (?, ?, ?, ?, ?)").run(
					"g1",
					"Goose SQLite chat",
					"2026-12-11T10:00:00.000Z",
					"2026-12-11T10:00:05.000Z",
					"/Users/alice/workspace/gooseproj",
				);
				db.query("INSERT INTO messages (session_id, role, content, created_at) VALUES (?, ?, ?, ?)").run(
					"g1",
					"user",
					"GOOSE_SQLITE_USER_UNIQUE",
					"2026-12-11T10:00:00.000Z",
				);
				db.query("INSERT INTO messages (session_id, role, content, created_at) VALUES (?, ?, ?, ?)").run(
					"g1",
					"assistant",
					"GOOSE_SQLITE_ASSISTANT_UNIQUE",
					"2026-12-11T10:00:05.000Z",
				);
			},
		);
		const legacyDir = dirname(sqlitePath);
		writeFileSync(
			join(legacyDir, "g1.jsonl"),
			[
				JSON.stringify({ role: "user", content: "GOOSE_LEGACY_DUPLICATE_SHOULD_LOSE" }),
				JSON.stringify({ role: "assistant", content: "legacy duplicate answer" }),
			].join("\n") + "\n",
		);
		writeFileSync(
			join(legacyDir, "g2.jsonl"),
			[
				JSON.stringify({ session_id: "g2", title: "Goose legacy", cwd: "/Users/alice/workspace/gooselegacy" }),
				JSON.stringify({ role: "user", content: "GOOSE_LEGACY_ONLY_UNIQUE" }),
				JSON.stringify({ role: "assistant", content: "GOOSE_LEGACY_ANSWER_UNIQUE" }),
			].join("\n") + "\n",
		);

		const summary = indexRecallSessions(recallDb, { homeDir: home });
		expect(summary.warnings).toHaveLength(0);
		expect(summary.byHarness.goose?.sessions).toBe(2);
		expect(recallSessions(recallDb, { query: "GOOSE_LEGACY_DUPLICATE_SHOULD_LOSE", allProjects: true })).toHaveLength(0);
		const sqliteHits = recallSessions(recallDb, { query: "GOOSE_SQLITE_USER_UNIQUE", project: "gooseproj" });
		expect(sqliteHits).toHaveLength(1);
		expect(sqliteHits[0]!.sessionId).toBe("goose:g1");
		const legacyHits = recallSessions(recallDb, { query: "GOOSE_LEGACY_ONLY_UNIQUE", project: "gooselegacy" });
		expect(legacyHits).toHaveLength(1);
		expect(legacyHits[0]!.sessionId).toBe("goose:g2");
		const shown = showSessionWindow(recallDb, { idPrefix: "goose:g1", allProjects: true });
		expect(shown.ok).toBe(true);
		expect(shown.message).toContain("GOOSE_SQLITE_ASSISTANT_UNIQUE");
	});

	test("indexes Gemini CLI JSONL, session JSON, and checkpoint JSON with mention-based project fallback", () => {
		const chatsDir = join(home, ".gemini", "tmp", "project-hash", "chats");
		mkdirSync(chatsDir, { recursive: true });
		const workspaceMention = "/Users/alice/workspace/gemproj/src/app.ts";
		// Deliberately no cwd: inference requires repeated workspace path mentions.
		writeFileSync(
			join(chatsDir, "chat1.jsonl"),
			[
				JSON.stringify({
					type: "user",
					content: `Check ${workspaceMention} and ${workspaceMention} again in ${workspaceMention}. GEMINI_JSONL_USER_UNIQUE`,
					timestamp: "2026-12-12T10:00:00.000Z",
				}),
				JSON.stringify({
					type: "gemini",
					content: "GEMINI_JSONL_MODEL_UNIQUE",
					timestamp: "2026-12-12T10:00:05.000Z",
				}),
			].join("\n") + "\n",
		);
		writeFileSync(
			join(chatsDir, "session-abc.json"),
			JSON.stringify({
				sessionId: "gem-session",
				cwd: "/Users/alice/workspace/gemjson",
				startTime: "2026-12-12T11:00:00.000Z",
				lastUpdated: "2026-12-12T11:00:05.000Z",
				messages: [
					{ role: "user", content: "GEMINI_SESSION_USER_UNIQUE" },
					{ role: "model", content: [{ text: "GEMINI_SESSION_MODEL_UNIQUE" }] },
				],
			}),
		);
		writeFileSync(
			join(chatsDir, "checkpoint-xyz.json"),
			JSON.stringify({
				sessionId: "gem-checkpoint",
				messages: [
					{ type: "user", content: "GEMINI_CHECKPOINT_USER_UNIQUE" },
					{ type: "model", content: "GEMINI_CHECKPOINT_MODEL_UNIQUE" },
				],
			}),
		);

		const summary = indexRecallSessions(recallDb, { homeDir: home });
		expect(summary.warnings).toHaveLength(0);
		expect(summary.byHarness.gemini?.sessions).toBe(3);

		const jsonlHits = recallSessions(recallDb, { query: "GEMINI_JSONL_USER_UNIQUE", project: "gemproj" });
		expect(jsonlHits).toHaveLength(1);
		expect(jsonlHits[0]!.sessionId).toBe("gemini:chat1");

		const sessionHits = recallSessions(recallDb, { query: "GEMINI_SESSION_MODEL_UNIQUE", project: "gemjson" });
		expect(sessionHits).toHaveLength(1);
		expect(sessionHits[0]!.sessionId).toBe("gemini:gem-session");

		const checkpointHits = recallSessions(recallDb, { query: "GEMINI_CHECKPOINT_USER_UNIQUE", allProjects: true });
		expect(checkpointHits).toHaveLength(1);
		expect(checkpointHits[0]!.sessionId).toBe("gemini:gem-checkpoint");
	});

	test("indexes Cline and Roo task histories, strips environment_details noise, and reads metadata", () => {
		const roots = editorGlobalStoragePaths(home);
		const clineTaskDir = join(roots[0]!, "saoudrizwan.claude-dev", "tasks", "task-1");
		const rooTaskDir = join(roots[1]!, "rooveterinaryinc.roo-cline", "tasks", "task-roo-1");
		mkdirSync(clineTaskDir, { recursive: true });
		mkdirSync(rooTaskDir, { recursive: true });
		writeFileSync(
			join(clineTaskDir, "api_conversation_history.json"),
			JSON.stringify([
				{
					role: "user",
					content: [
						{
							type: "text",
							text: "<environment_details>ENV_NOISE_SHOULD_NOT_INDEX</environment_details>\nCLINE_USER_UNIQUE",
						},
					],
				},
				{ role: "assistant", content: "CLINE_ASSISTANT_UNIQUE" },
			]),
		);
		writeFileSync(
			join(clineTaskDir, "task_metadata.json"),
			JSON.stringify({ title: "Cline task title", cwd: "/Users/alice/workspace/clineproj" }),
		);
		writeFileSync(
			join(rooTaskDir, "api_conversation_history.json"),
			JSON.stringify({
				messages: [
					{ role: "user", content: "ROO_USER_UNIQUE" },
					{ role: "assistant", content: "ROO_ASSISTANT_UNIQUE" },
				],
			}),
		);
		writeFileSync(
			join(rooTaskDir, "task_metadata.json"),
			JSON.stringify({ title: "Roo task", cwd: "/Users/alice/workspace/rooproj" }),
		);

		const summary = indexRecallSessions(recallDb, { homeDir: home });
		expect(summary.warnings).toHaveLength(0);
		expect(summary.byHarness.cline?.sessions).toBe(1);
		expect(summary.byHarness.roo?.sessions).toBe(1);

		expect(recallSessions(recallDb, { query: "ENV_NOISE_SHOULD_NOT_INDEX", allProjects: true })).toHaveLength(0);
		const clineHits = recallSessions(recallDb, { query: "CLINE_USER_UNIQUE", project: "clineproj" });
		expect(clineHits).toHaveLength(1);
		expect(clineHits[0]!.sessionId).toBe("cline:task-1");
		expect(clineHits[0]!.title).toBe("Cline task title");
		const rooHits = recallSessions(recallDb, { query: "ROO_ASSISTANT_UNIQUE", project: "rooproj" });
		expect(rooHits).toHaveLength(1);
		expect(rooHits[0]!.sessionId).toBe("roo:task-roo-1");
	});

	test("indexes Cursor agent-transcript JSONL and state.vscdb composer/bubble structures across versions", () => {
		const transcriptDir = join(home, ".cursor", "projects", "-Users-alice-workspace-curjsonl", "agent-transcripts");
		mkdirSync(transcriptDir, { recursive: true });
		writeFileSync(
			join(transcriptDir, "t1.jsonl"),
			[
				JSON.stringify({
					type: "user",
					cwd: "/Users/alice/workspace/curjsonl",
					content: "CURSOR_JSONL_USER_UNIQUE",
					timestamp: "2026-12-13T10:00:00.000Z",
				}),
				JSON.stringify({
					type: "assistant",
					cwd: "/Users/alice/workspace/curjsonl",
					content: "CURSOR_JSONL_ASSISTANT_UNIQUE",
					timestamp: "2026-12-13T10:00:05.000Z",
				}),
			].join("\n") + "\n",
		);

		const vscdbPath = join(editorGlobalStoragePaths(home, ["Cursor"])[0]!, "state.vscdb");
		createDb(vscdbPath, "CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value TEXT);", db => {
			db.query("INSERT INTO cursorDiskKV VALUES (?, ?)").run(
				"composerData:c1",
				JSON.stringify({
					composerId: "c1",
					name: "Cursor v19 chat",
					_v: 19,
					createdAt: "2026-12-13T11:00:00.000Z",
					lastUpdatedAt: "2026-12-13T11:00:10.000Z",
					conversation: ["b1", "b2"],
					cwd: "/Users/alice/workspace/curvscdb",
				}),
			);
			db.query("INSERT INTO cursorDiskKV VALUES (?, ?)").run(
				"composerConvHeaders:c1",
				JSON.stringify({ headers: [{ bubbleId: "b1", type: 1 }, { bubbleId: "b2", type: 2 }] }),
			);
			db.query("INSERT INTO cursorDiskKV VALUES (?, ?)").run(
				"bubbleId:c1:b1",
				JSON.stringify({
					bubbleId: "b1",
					type: 1,
					text: "CURSOR_V19_USER_UNIQUE",
					createdAt: "2026-12-13T11:00:00.000Z",
				}),
			);
			db.query("INSERT INTO cursorDiskKV VALUES (?, ?)").run(
				"bubbleId:c1:b2",
				JSON.stringify({
					bubbleId: "b2",
					type: 2,
					text: "CURSOR_V19_ASSISTANT_UNIQUE",
					createdAt: "2026-12-13T11:00:05.000Z",
				}),
			);
			db.query("INSERT INTO cursorDiskKV VALUES (?, ?)").run(
				"composerData:c2",
				JSON.stringify({
					composerId: "c2",
					title: "Cursor legacy chat",
					_v: 17,
					cwd: "/Users/alice/workspace/curlegacy",
					messages: [
						{ role: "user", text: "CURSOR_V17_USER_UNIQUE" },
						{ role: "assistant", content: "CURSOR_V17_ASSISTANT_UNIQUE" },
					],
				}),
			);
			db.query("INSERT INTO cursorDiskKV VALUES (?, ?)").run("composerData:broken", "{not-json");
		});

		const summary = indexRecallSessions(recallDb, { homeDir: home });
		expect(summary.warnings).toHaveLength(0);
		expect(summary.byHarness.cursor?.sessions).toBe(3);

		const jsonlHits = recallSessions(recallDb, { query: "CURSOR_JSONL_USER_UNIQUE", project: "curjsonl" });
		expect(jsonlHits).toHaveLength(1);
		expect(jsonlHits[0]!.sessionId).toBe("cursor:t1");

		const v19Hits = recallSessions(recallDb, { query: "CURSOR_V19_ASSISTANT_UNIQUE", project: "curvscdb" });
		expect(v19Hits).toHaveLength(1);
		expect(v19Hits[0]!.sessionId).toBe("cursor:c1");
		expect(v19Hits[0]!.title).toBe("Cursor v19 chat");

		const v17Hits = recallSessions(recallDb, { query: "CURSOR_V17_USER_UNIQUE", project: "curlegacy" });
		expect(v17Hits).toHaveLength(1);
		expect(v17Hits[0]!.sessionId).toBe("cursor:c2");
	});

	test("supports markdown-turns and jsonl custom sources with home paths and globs", () => {
		const notesDir = join(home, "notes", "nested");
		const logsDir = join(home, "logs");
		mkdirSync(notesDir, { recursive: true });
		mkdirSync(logsDir, { recursive: true });
		writeFileSync(
			join(home, "notes", "aider.md"),
			`# aider chat started\n#### user\nAIDERMDQUESTIONTOKEN\n#### assistant\nAIDERMDANSWERTOKEN\n`,
		);
		writeFileSync(
			join(notesDir, "spec.md"),
			`## User\nSPECMDQUESTIONTOKEN\n## Assistant\nSPECMDANSWERTOKEN\n`,
		);
		writeFileSync(
			join(logsDir, "chat.jsonl"),
			[
				JSON.stringify({
					message: { role: "user", content: "JSONLCUSTOMQUESTION" },
					ts: "2026-12-14T10:00:00.000Z",
					cwd: "/Users/alice/workspace/jsproj",
				}),
				JSON.stringify({
					message: { role: "assistant", content: "JSONLCUSTOMANSWER" },
					ts: "2026-12-14T10:00:05.000Z",
					cwd: "/Users/alice/workspace/jsproj",
				}),
			].join("\n") + "\n",
		);
		const customSources = [
			{ name: "aider", format: "markdown-turns" as const, paths: ["~/notes/**/*.md"], project: "customproj" },
			{
				name: "myjsonl",
				format: "jsonl" as const,
				paths: ["~/logs/*.jsonl"],
				roleField: "message.role",
				contentField: "message.content",
				timestampField: "ts",
				cwdField: "cwd",
			},
		];
		const parserNames = getRecallParsers(customSources).map(parser => parser.name);
		expect(parserNames).toContain("custom:aider");
		expect(parserNames).toContain("custom:myjsonl");

		const summary = indexRecallSessions(recallDb, { homeDir: home, customSources });
		expect(summary.warnings).toHaveLength(0);
		expect(summary.byHarness["custom:aider"]?.sessions).toBe(2);
		expect(summary.byHarness["custom:myjsonl"]?.sessions).toBe(1);

		const mdHits = recallSessions(recallDb, { query: "AIDERMDQUESTIONTOKEN", harness: "custom:aider", allProjects: true });
		expect(mdHits).toHaveLength(1);
		expect(mdHits[0]!.project).toBe("customproj");
		expect(mdHits[0]!.sessionId).toMatch(/^custom:aider:aider-[0-9a-f]{8}$/);
		const nestedHits = recallSessions(recallDb, { query: "SPECMDANSWERTOKEN", harness: "custom:aider", allProjects: true });
		expect(nestedHits).toHaveLength(1);
		expect(nestedHits[0]!.sessionId).toMatch(/^custom:aider:spec-[0-9a-f]{8}$/);
		const jsonlHits = recallSessions(recallDb, { query: "JSONLCUSTOMQUESTION", harness: "custom:myjsonl", allProjects: true });
		expect(jsonlHits).toHaveLength(1);
		expect(jsonlHits[0]!.project).toBe("jsproj");
		expect(jsonlHits[0]!.sessionId).toMatch(/^custom:myjsonl:chat-[0-9a-f]{8}$/);
	});

	test("custom sources disambiguate same-basename files across directories by short path hash", () => {
		const one = join(home, "hist", "one");
		const two = join(home, "hist", "two");
		mkdirSync(one, { recursive: true });
		mkdirSync(two, { recursive: true });
		writeFileSync(join(one, ".aider.chat.history.md"), "## User\nONE_PRIVATE_MARKER\n");
		writeFileSync(join(two, ".aider.chat.history.md"), "## User\nTWO_PRIVATE_MARKER\n");
		const customSources = [{ name: "aider", format: "markdown-turns" as const, paths: ["~/hist/**/*.md"] }];
		const summary = indexRecallSessions(recallDb, { homeDir: home, customSources });
		expect(summary.warnings).toHaveLength(0);
		expect(summary.byHarness["custom:aider"]?.sessions).toBe(2);

		const oneHits = recallSessions(recallDb, { query: "ONE_PRIVATE_MARKER", allProjects: true });
		const twoHits = recallSessions(recallDb, { query: "TWO_PRIVATE_MARKER", allProjects: true });
		expect(oneHits).toHaveLength(1);
		expect(twoHits).toHaveLength(1);
		const oneId = oneHits[0]!.sessionId;
		const twoId = twoHits[0]!.sessionId;
		expect(oneId).toMatch(/^custom:aider:\.aider\.chat\.history-[0-9a-f]{8}$/);
		expect(twoId).toMatch(/^custom:aider:\.aider\.chat\.history-[0-9a-f]{8}$/);
		expect(oneId).not.toBe(twoId);
	});

	test("Cline/Roo fall back to environment_details cwd when metadata lacks cwd and strip env details", () => {
		const roots = editorGlobalStoragePaths(home);
		const parenTask = join(roots[0]!, "saoudrizwan.claude-dev", "tasks", "task-paren");
		const colonTask = join(roots[1]!, "rooveterinaryinc.roo-cline", "tasks", "task-colon");
		const metaTask = join(roots[0]!, "saoudrizwan.claude-dev", "tasks", "task-meta");
		mkdirSync(parenTask, { recursive: true });
		mkdirSync(colonTask, { recursive: true });
		mkdirSync(metaTask, { recursive: true });
		writeFileSync(
			join(parenTask, "api_conversation_history.json"),
			JSON.stringify([
				{
					role: "user",
					content: [
						{
							type: "text",
							text: "CLINE_ENV_CWD_MARKER\n<environment_details>\n# Current Working Directory (/Users/alice/workspace/alpha)\n</environment_details>",
						},
					],
				},
			]),
		);
		writeFileSync(
			join(colonTask, "api_conversation_history.json"),
			JSON.stringify([
				{
					role: "user",
					content: "ROO_ENV_CWD_MARKER\n<environment_details>\nCurrent Working Directory: /Users/alice/workspace/gamma\n</environment_details>",
				},
			]),
		);
		writeFileSync(
			join(metaTask, "api_conversation_history.json"),
			JSON.stringify([
				{
					role: "user",
					content: "CLINE_META_WINS\n<environment_details>\n# Current Working Directory (/Users/alice/workspace/wrong)\n</environment_details>",
				},
			]),
		);
		writeFileSync(join(metaTask, "task_metadata.json"), JSON.stringify({ cwd: "/Users/alice/workspace/meta" }));

		const summary = indexRecallSessions(recallDb, { homeDir: home });
		expect(summary.warnings).toHaveLength(0);
		expect(recallSessions(recallDb, { query: "CLINE_ENV_CWD_MARKER", project: "beta", allProjects: false })).toHaveLength(0);
		const alphaHits = recallSessions(recallDb, { query: "CLINE_ENV_CWD_MARKER", project: "alpha", allProjects: false });
		expect(alphaHits).toHaveLength(1);
		expect(alphaHits[0]!.project).toBe("alpha");
		const alphaShown = showSessionWindow(recallDb, { idPrefix: alphaHits[0]!.sessionId, allProjects: true });
		expect(alphaShown.ok).toBe(true);
		expect(alphaShown.message).not.toContain("environment_details");

		const gammaHits = recallSessions(recallDb, { query: "ROO_ENV_CWD_MARKER", project: "gamma", allProjects: false });
		expect(gammaHits).toHaveLength(1);
		expect(gammaHits[0]!.project).toBe("gamma");

		const metaHits = recallSessions(recallDb, { query: "CLINE_META_WINS", project: "meta", allProjects: false });
		expect(metaHits).toHaveLength(1);
		expect(recallSessions(recallDb, { query: "CLINE_META_WINS", project: "wrong", allProjects: false })).toHaveLength(0);
	});

	test("skips unchanged SQLite sources without opening them, and isolates corrupt new-host databases", () => {
		const ocPath = join(home, ".local", "share", "opencode", "opencode.db");
		createDb(
			ocPath,
			`CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER, parent_id TEXT);
			 CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, seq INTEGER, type TEXT, time_created INTEGER, data TEXT);`,
			db => {
				db.query("INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, NULL)").run(
					"s1",
					"/Users/alice/workspace/statproj",
					"Stat source",
					1000,
					1000,
				);
				db.query("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)").run(
					"m1",
					"s1",
					1,
					"user",
					1000,
					JSON.stringify({ role: "user", text: "STAT_SKIP_OPENCODE_UNIQUE" }),
				);
			},
		);
		const hermesPath = join(home, ".hermes", "state.db");
		createDb(
			hermesPath,
			`CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, display_name TEXT, cwd TEXT, started_at REAL, ended_at REAL, parent_session_id TEXT);
			 CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, timestamp REAL, _compressed_summary INTEGER DEFAULT 0);`,
			db => {
				db.query("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?)").run(
					"h1",
					"cli",
					"Hermes stat",
					"/Users/alice/workspace/statproj",
					1000,
					1001,
					null,
				);
				db.query("INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)").run(
					"h1",
					"user",
					"STAT_SKIP_HERMES_UNIQUE",
					1000,
				);
			},
		);

		const first = indexRecallSessions(recallDb, { homeDir: home });
		expect(first.warnings).toHaveLength(0);
		expect(first.indexedSessions).toBe(2);

		// Replace both databases with same-size garbage and restore their mtimes: unchanged stat must avoid opening them.
		for (const dbPath of [ocPath, hermesPath]) {
			const original = statSync(dbPath);
			writeFileSync(dbPath, Buffer.from("A".repeat(original.size)));
			utimesSync(dbPath, new Date(), new Date(original.mtimeMs));
		}
		const second = indexRecallSessions(recallDb, { homeDir: home });
		expect(second.warnings).toHaveLength(0);
		expect(second.indexedSessions).toBe(0);
		expect(second.skippedUnchanged).toBe(2);

		// A corrupt Zed DB in a new temp home must warn and still let Gemini index.
		const isolatedRoot = mkdtempSync(join(tmpdir(), "clue-recall-isolated-"));
		try {
			const isolatedHome = join(isolatedRoot, "home");
			const zedPath = zedThreadsPath(isolatedHome);
			mkdirSync(dirname(zedPath), { recursive: true });
			writeFileSync(zedPath, "this is not a sqlite database");
			const geminiChats = join(isolatedHome, ".gemini", "tmp", "h", "chats");
			mkdirSync(geminiChats, { recursive: true });
			writeFileSync(
				join(geminiChats, "chat.jsonl"),
				JSON.stringify({ type: "user", content: "ISOLATED_GEMINI_SURVIVES_UNIQUE" }) + "\n",
			);
			const isolatedDb = join(isolatedRoot, "recall.db");
			const summary = indexRecallSessions(isolatedDb, { homeDir: isolatedHome });
			expect(summary.warnings.some(warning => warning.startsWith("zed:"))).toBe(true);
			const hits = recallSessions(isolatedDb, { query: "ISOLATED_GEMINI_SURVIVES_UNIQUE", allProjects: true });
			expect(hits).toHaveLength(1);
			expect(existsSync(zedPath)).toBe(true);
		} finally {
			rmSync(isolatedRoot, { recursive: true, force: true });
		}
	});

	test("handles Cursor fullConversationHeadersOnly ordering + isUser:false bubbles and Aider #### history format", () => {
		const extraRoot = mkdtempSync(join(tmpdir(), "clue-recall-edge-"));
		try {
			const extraHome = join(extraRoot, "home");
			const extraDb = join(extraRoot, "recall.db");
			const vscdbPath = join(
				extraHome,
				...(process.platform === "darwin"
					? ["Library", "Application Support", "Cursor", "User", "globalStorage", "state.vscdb"]
					: process.platform === "win32"
						? ["AppData", "Roaming", "Cursor", "User", "globalStorage", "state.vscdb"]
						: [".config", "Cursor", "User", "globalStorage", "state.vscdb"]),
			);
			createDb(
				vscdbPath,
				`CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value TEXT);`,
				db => {
					db.query("INSERT INTO cursorDiskKV VALUES (?, ?)").run(
						"composerData:edge-c1",
						JSON.stringify({
							_v: 17,
							composerId: "edge-c1",
							name: "Legacy Cursor Headers",
							cwd: "/Users/alice/workspace/edgeproj",
							fullConversationHeadersOnly: [
								{ bubbleId: "z-first", type: 1 },
								{ bubbleId: "a-second", type: 2 },
							],
						}),
					);
					db.query("INSERT INTO cursorDiskKV VALUES (?, ?)").run(
						"bubbleId:edge-c1:a-second",
						JSON.stringify({ isUser: false, type: 2, text: "CURSOR_ASSISTANT_SECOND_UNIQUE" }),
					);
					db.query("INSERT INTO cursorDiskKV VALUES (?, ?)").run(
						"bubbleId:edge-c1:z-first",
						JSON.stringify({ isUser: true, type: 1, text: "CURSOR_USER_FIRST_UNIQUE" }),
					);
				},
			);

			const aiderDir = join(extraHome, "aider-logs");
			mkdirSync(aiderDir, { recursive: true });
			writeFileSync(
				join(aiderDir, ".aider.chat.history.md"),
				[
					"# aider chat started at 2026-04-01 10:00:00",
					"",
					"#### AIDER_HEADING_USER_UNIQUE fix retry loop",
					"",
					"AIDER_HEADING_ASSISTANT_UNIQUE updated backoff logic.",
				].join("\n"),
			);

			const summary = indexRecallSessions(extraDb, {
				homeDir: extraHome,
				customSources: [
					{
						name: "aider-real",
						format: "markdown-turns",
						paths: [join(aiderDir, ".aider.chat.history.md")],
						project: "edgeproj",
					},
				],
			});
			expect(summary.warnings).toHaveLength(0);
			const shown = showSessionWindow(extraDb, { idPrefix: "cursor:edge-c1", allProjects: true });
			expect(shown.ok).toBe(true);
			const msgs = shown.messages ?? [];
			expect(msgs.map(m => m.role)).toEqual(["user", "assistant"]);
			expect(msgs[0]!.content).toContain("CURSOR_USER_FIRST_UNIQUE");
			expect(msgs[1]!.content).toContain("CURSOR_ASSISTANT_SECOND_UNIQUE");

			const aiderHits = recallSessions(extraDb, { query: "AIDER_HEADING_ASSISTANT_UNIQUE", allProjects: true });
			expect(aiderHits).toHaveLength(1);
			expect(aiderHits[0]!.role).toBe("assistant");
			expect(aiderHits[0]!.project).toBe("edgeproj");
		} finally {
			rmSync(extraRoot, { recursive: true, force: true });
		}
	});
});
