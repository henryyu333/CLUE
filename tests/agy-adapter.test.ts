import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { inspectHarnessAdapters } from "../src/adapters/install.ts";
import { Database } from "../src/core/sqlite.ts";
import {
	extractAgyUserText,
	indexRecallSessions,
	isSessionSourceStale,
	parseAgyFileUri,
	recallSessions,
	showSessionWindow,
} from "../src/recall/index.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");

let fakeHome: string;
let recallDb: string;

beforeEach(() => {
	fakeHome = mkdtempSync(join(tmpdir(), "clue-agy-test-"));
	recallDb = join(fakeHome, "recall.db");
});

afterEach(() => {
	rmSync(fakeHome, { recursive: true, force: true });
});

function createSummaryDb(
	dbPath: string,
	rows: Array<{
		conversation_id: string;
		title?: string;
		preview?: string;
		step_count?: number;
		last_modified_time?: string;
		workspace_uris?: string;
		parent_conversation_id?: string;
		app_data_dir?: string;
	}>,
	opts: { walMode?: boolean; legacyMinimalSchema?: boolean } = {},
): void {
	const db = new Database(dbPath);
	if (opts.walMode) db.exec("PRAGMA journal_mode = WAL;");
	if (opts.legacyMinimalSchema) {
		db.exec(`
			CREATE TABLE conversation_summaries (
				conversation_id TEXT PRIMARY KEY,
				title TEXT NOT NULL DEFAULT '',
				workspace_uris TEXT NOT NULL DEFAULT ''
			);
		`);
		const ins = db.query("INSERT INTO conversation_summaries (conversation_id, title, workspace_uris) VALUES (?, ?, ?)");
		for (const r of rows) {
			ins.run(r.conversation_id, r.title ?? "", r.workspace_uris ?? "");
		}
	} else {
		db.exec(`
			CREATE TABLE conversation_summaries (
				conversation_id TEXT PRIMARY KEY,
				title TEXT NOT NULL DEFAULT '',
				preview TEXT NOT NULL DEFAULT '',
				step_count INTEGER NOT NULL DEFAULT 0,
				last_modified_time TEXT NOT NULL DEFAULT '',
				workspace_uris TEXT NOT NULL DEFAULT '',
				parent_conversation_id TEXT NOT NULL DEFAULT '',
				app_data_dir TEXT NOT NULL DEFAULT ''
			);
		`);
		const ins = db.query(
			`INSERT INTO conversation_summaries
			 (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, parent_conversation_id, app_data_dir)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		);
		for (const r of rows) {
			ins.run(
				r.conversation_id,
				r.title ?? "",
				r.preview ?? "",
				r.step_count ?? 10,
				r.last_modified_time ?? "2026-12-20 10:00:00.000000+00:00",
				r.workspace_uris ?? "[]",
				r.parent_conversation_id ?? "",
				r.app_data_dir ?? "",
			);
		}
	}
	db.close();
}

function writeAgyLog(rootDir: string, convId: string, relFile: string, records: unknown[]): string {
	const filePath = join(rootDir, "brain", convId, ".system_generated", "logs", relFile);
	mkdirSync(resolve(filePath, ".."), { recursive: true });
	const content = records.map(r => (typeof r === "string" ? r : JSON.stringify(r))).join("\n");
	writeFileSync(filePath, content ? `${content}\n` : "", "utf8");
	return filePath;
}

describe("AGY metadata cleaning and cross-platform URI parsing", () => {
	test("extracts genuine user requests while preserving nested examples, XML tags, code blocks, and multiple blocks", () => {
		// 1. Standard envelope with ADDITIONAL_METADATA + USER_SETTINGS_CHANGE + omitted file
		const standard = [
			"<USER_REQUEST>",
			"请帮我排查 SQLite WAL 锁超时",
			"```tsx",
			"<UserCard id=\"1\">hello</UserCard>",
			"```",
			"</USER_REQUEST>",
			"<ADDITIONAL_METADATA>",
			"The current local time is: 2026-12-21T04:28:25+08:00.",
			"</ADDITIONAL_METADATA>",
			"<USER_SETTINGS_CHANGE>",
			"The user changed setting Model Selection.",
			"</USER_SETTINGS_CHANGE>",
			"",
			'[file "/Users/alice/.gemini/antigravity/brain/abc/.user_uploaded/a.mov" (uploaded as "demo.mov") was omitted because its type is unsupported]',
		].join("\n");
		const cleaned = extractAgyUserText(standard);
		expect(cleaned).toBe('请帮我排查 SQLite WAL 锁超时\n```tsx\n<UserCard id="1">hello</UserCard>\n```');
		expect(cleaned).not.toContain("ADDITIONAL_METADATA");
		expect(cleaned).not.toContain("USER_SETTINGS_CHANGE");
		expect(cleaned).not.toContain("was omitted");

		// 2. Nested literal <USER_REQUEST>...</USER_REQUEST> and <ADDITIONAL_METADATA> inside user's own prompt
		const nested = [
			"<USER_REQUEST>",
			"用户消息通常有如下结构：",
			"<USER_REQUEST>",
			"示例用户输入",
			"</USER_REQUEST>",
			"<ADDITIONAL_METADATA>",
			"示例元数据",
			"</ADDITIONAL_METADATA>",
			"请保留后面的全部中文说明与约束。",
			"</USER_REQUEST>",
			"<ADDITIONAL_METADATA>",
			"The current local time is: 2026-12-21T04:28:25+08:00.",
			"</ADDITIONAL_METADATA>",
		].join("\n");
		const cleanedNested = extractAgyUserText(nested);
		expect(cleanedNested).toContain("示例用户输入");
		expect(cleanedNested).toContain("请保留后面的全部中文说明与约束。");
		expect(cleanedNested).not.toContain("2026-12-21T04:28:25+08:00");

		// 3. Unbalanced literal </USER_REQUEST> in prose inside user prompt
		const unbalanced = [
			"<USER_REQUEST>",
			"AGY 会在末尾拼上 </USER_REQUEST> 来结束请求，别把这句截断。",
			"</USER_REQUEST>",
			"<ADDITIONAL_METADATA>time</ADDITIONAL_METADATA>",
		].join("\n");
		expect(extractAgyUserText(unbalanced)).toBe("AGY 会在末尾拼上 </USER_REQUEST> 来结束请求，别把这句截断。");

		// 4. Multiple top-level <USER_REQUEST> blocks in one record
		const multi = [
			"<USER_REQUEST>\n第一段问题\n</USER_REQUEST>",
			"<ADDITIONAL_METADATA>t1</ADDITIONAL_METADATA>",
			"<USER_REQUEST>\n第二段补充\n</USER_REQUEST>",
			"<ADDITIONAL_METADATA>t2</ADDITIONAL_METADATA>",
		].join("\n");
		expect(extractAgyUserText(multi)).toBe("第一段问题\n\n第二段补充");

		// 5. Artifact approval prefix before <USER_REQUEST>
		const withArtifactPrefix =
			"Comments on artifact URI: file:///Users/alice/.gemini/antigravity/brain/id/plan.md\n\nThe user has approved this document.\n\n\n<USER_REQUEST>\n按计划执行第二阶段\n</USER_REQUEST>\n<ADDITIONAL_METADATA>t</ADDITIONAL_METADATA>";
		expect(extractAgyUserText(withArtifactPrefix)).toBe("按计划执行第二阶段");

		// 6. Legacy unwrapped prompt with trailing metadata, plus ordinary prose mentioning tags
		expect(extractAgyUserText("旧格式直接文本\n<ADDITIONAL_METADATA>ts</ADDITIONAL_METADATA>")).toBe("旧格式直接文本");
		expect(extractAgyUserText("请检查 <Dialog> 组件与 <USER_REQUEST> 解析逻辑")).toBe(
			"请检查 <Dialog> 组件与 <USER_REQUEST> 解析逻辑",
		);
	});

	test("parses Windows encoded drive letters, UNC paths, and macOS CJK/space URIs accurately", () => {
		expect(parseAgyFileUri("file:///c%3A/Users/Alice/workspace/Demo%20App", "win32")).toBe(
			"C:\\Users\\Alice\\workspace\\Demo App",
		);
		expect(parseAgyFileUri("file:///C%3a/Users/%E4%B8%AD%E6%96%87/workspace/clue", "darwin")).toBe(
			"C:/Users/中文/workspace/clue",
		);
		expect(parseAgyFileUri("file://localhost/D:/Projects/My%20Tool", "win32")).toBe("D:\\Projects\\My Tool");
		expect(parseAgyFileUri("file://fileserver/team-share/repo%20name", "win32")).toBe(
			"\\\\fileserver\\team-share\\repo name",
		);
		expect(parseAgyFileUri("file:///Users/alice/workspace/Rakko%20Videos", "darwin")).toBe(
			"/Users/alice/workspace/Rakko Videos",
		);
		expect(parseAgyFileUri("file:///Users/alice/workspace/%E4%B8%AD%E6%96%87%20%E9%A1%B9%E7%9B%AE", "darwin")).toBe(
			"/Users/alice/workspace/中文 项目",
		);
		expect(parseAgyFileUri("vscode-remote://ssh-remote+box/home/alice/repo")).toBeNull();
	});
});

describe("AGY dual-source discovery, SQLite summaries, title search, and priority", () => {
	test("merges CLI + Desktop cross-indexed DBs, reads WAL-without-shm DBs safely, and deduplicates sessions", () => {
		const cliRoot = join(fakeHome, ".gemini", "antigravity-cli");
		const desktopRoot = join(fakeHome, ".gemini", "antigravity");
		mkdirSync(cliRoot, { recursive: true });
		mkdirSync(desktopRoot, { recursive: true });

		// CLI DB in WAL mode; delete -shm/-wal to simulate closed CLI DB that fails plain bun:sqlite readonly open.
		const cliDbPath = join(cliRoot, "conversation_summaries.db");
		createSummaryDb(
			cliDbPath,
			[
				{
					conversation_id: "cli-sess",
					title: "银河系调度器重建方案",
					workspace_uris: JSON.stringify(["file:///Users/alice/workspace/galaxydemo"]),
					last_modified_time: "2026-12-20 10:00:00+00:00",
					app_data_dir: "antigravity-cli",
				},
				{
					conversation_id: "shared-sess",
					title: "",
					workspace_uris: JSON.stringify(["file:///c%3A/Users/Alice/workspace/WinTarget"]),
					last_modified_time: "2026-12-20 09:00:00+00:00",
					app_data_dir: "antigravity",
				},
			],
			{ walMode: true },
		);
		rmSync(`${cliDbPath}-shm`, { force: true });
		rmSync(`${cliDbPath}-wal`, { force: true });

		// Desktop DB cross-indexes both sessions and has the newer real title for shared-sess + a subagent session.
		const desktopDbPath = join(desktopRoot, "conversation_summaries.db");
		createSummaryDb(desktopDbPath, [
			{
				conversation_id: "desktop-sess",
				title: "桌面版空间中文路径验证",
				workspace_uris: JSON.stringify([
					"file:///Users/alice/workspace",
					"file:///Users/alice/workspace/%E4%B8%AD%E6%96%87%20%E9%A1%B9%E7%9B%AE",
				]),
				last_modified_time: "2026-12-20 12:00:00+00:00",
				app_data_dir: "antigravity",
			},
			{
				conversation_id: "shared-sess",
				title: "Windows 盘符编码统一策略",
				workspace_uris: JSON.stringify(["file:///c%3A/Users/Alice/workspace/WinTarget"]),
				last_modified_time: "2026-12-20 11:00:00+00:00",
				app_data_dir: "antigravity",
			},
			{
				conversation_id: "subagent-sess",
				title: "内部子代理排查",
				workspace_uris: JSON.stringify(["file:///Users/alice/workspace/galaxydemo"]),
				parent_conversation_id: "cli-sess",
				app_data_dir: "antigravity",
			},
		]);

		// Write transcripts:
		// - cli-sess in CLI
		writeAgyLog(cliRoot, "cli-sess", "transcript_full.jsonl", [
			{
				step_index: 0,
				source: "USER_EXPLICIT",
				type: "USER_INPUT",
				created_at: "2026-12-20T10:00:00Z",
				content:
					"<USER_REQUEST>\n帮我整理第一版任务清单\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nlocal_time_poison_token\n</ADDITIONAL_METADATA>",
			},
			{
				step_index: 1,
				source: "MODEL",
				type: "PLANNER_RESPONSE",
				created_at: "2026-12-20T10:00:05Z",
				content: "已整理好基础清单。",
			},
			{
				step_index: 2,
				source: "USER_EXPLICIT",
				type: "USER_INPUT",
				created_at: "2026-12-20T10:01:00Z",
				content: "<USER_REQUEST>\n确认第二轮细节\n</USER_REQUEST>\n<ADDITIONAL_METADATA>meta2</ADDITIONAL_METADATA>",
			},
			{
				step_index: 3,
				source: "MODEL",
				type: "PLANNER_RESPONSE",
				created_at: "2026-12-20T10:01:05Z",
				content: "第二轮细节已确认。",
			},
		]);
		// - desktop-sess in Desktop
		writeAgyLog(desktopRoot, "desktop-sess", "transcript_full.jsonl", [
			{
				step_index: 0,
				source: "USER_EXPLICIT",
				type: "USER_INPUT",
				created_at: "2026-12-20T12:00:00Z",
				content: "<USER_REQUEST>\n测试桌面版中文目录归属\n</USER_REQUEST>\n<ADDITIONAL_METADATA>m</ADDITIONAL_METADATA>",
			},
		]);
		// - shared-sess exists in BOTH CLI (compact only) and Desktop (full): full MUST win!
		writeAgyLog(cliRoot, "shared-sess", "transcript.jsonl", [
			{
				step_index: 0,
				source: "USER_EXPLICIT",
				type: "USER_INPUT",
				created_at: "2026-12-20T09:00:00Z",
				content: "<USER_REQUEST>\ncompact_stale_copy\n</USER_REQUEST>",
			},
		]);
		writeAgyLog(desktopRoot, "shared-sess", "transcript_full.jsonl", [
			{
				step_index: 0,
				source: "USER_EXPLICIT",
				type: "USER_INPUT",
				created_at: "2026-12-20T11:00:00Z",
				content: "<USER_REQUEST>\nfull_desktop_winner_body\n</USER_REQUEST>",
			},
		]);
		// - subagent-sess in Desktop
		writeAgyLog(desktopRoot, "subagent-sess", "transcript_full.jsonl", [
			{
				step_index: 0,
				source: "USER_EXPLICIT",
				type: "USER_INPUT",
				created_at: "2026-12-20T10:05:00Z",
				content: "<USER_REQUEST>\nsubagent_unique_sentinel\n</USER_REQUEST>",
			},
		]);

		const sum = indexRecallSessions(recallDb, { homeDir: fakeHome, harness: "agy" });
		expect(sum.indexedSessions).toBe(4);
		expect(sum.byHarness.agy?.sessions).toBe(4);

		// 1. Metadata must not pollute search or stored messages
		expect(recallSessions(recallDb, { query: "ADDITIONAL_METADATA", allProjects: true })).toHaveLength(0);
		expect(recallSessions(recallDb, { query: "local_time_poison_token", allProjects: true })).toHaveLength(0);

		// 2. Title-only keyword search hits the session ONCE (even though cli-sess has 4 messages!)
		const titleHits = recallSessions(recallDb, { query: "银河系调度器", project: "galaxydemo" });
		expect(titleHits).toHaveLength(1);
		expect(titleHits[0]!.sessionId).toBe("agy:cli-sess");
		expect(titleHits[0]!.title).toBe("银河系调度器重建方案");
		expect(titleHits[0]!.project).toBe("galaxydemo");

		// 3. Project fence isolates galaxydemo from wintarget and 中文 项目
		expect(recallSessions(recallDb, { query: "银河系调度器", project: "wintarget" })).toHaveLength(0);
		const crossHits = recallSessions(recallDb, { query: "银河系调度器", project: "wintarget", allProjects: true });
		expect(crossHits).toHaveLength(1);

		// 4. Windows %3A drive URI mapped to wintarget and full transcript beat CLI compact copy
		const winHits = recallSessions(recallDb, { query: "Windows 盘符编码", project: "wintarget" });
		expect(winHits).toHaveLength(1);
		expect(winHits[0]!.sessionId).toBe("agy:shared-sess");
		expect(winHits[0]!.project).toBe("wintarget");
		expect(recallSessions(recallDb, { query: "full_desktop_winner_body", project: "wintarget" })).toHaveLength(1);
		expect(recallSessions(recallDb, { query: "compact_stale_copy", allProjects: true })).toHaveLength(0);

		// 5. macOS multi-URI with Chinese + spaces resolves to "中文 项目" instead of "global"
		const cjkProjHits = recallSessions(recallDb, { query: "桌面版空间中文路径验证", project: "中文 项目" });
		expect(cjkProjHits).toHaveLength(1);
		expect(cjkProjHits[0]!.project).toBe("中文 项目");

		// 6. Subagent marked as noise (hidden by default, visible with includeNoise)
		expect(recallSessions(recallDb, { query: "subagent_unique_sentinel", project: "galaxydemo" })).toHaveLength(0);
		expect(
			recallSessions(recallDb, { query: "subagent_unique_sentinel", project: "galaxydemo", includeNoise: true }),
		).toHaveLength(1);

		// 7. Async title update in conversation_summaries.db is picked up on incremental re-index (no --rebuild needed!)
		const dbUpdate = new Database(desktopDbPath);
		dbUpdate.query("UPDATE conversation_summaries SET title = ? WHERE conversation_id = ?").run(
			"异步更新后的独有标题凤凰",
			"desktop-sess",
		);
		dbUpdate.close();

		const inc = indexRecallSessions(recallDb, { homeDir: fakeHome, harness: "agy" });
		expect(inc.indexedSessions).toBe(1);
		expect(inc.skippedUnchanged).toBe(3);
		const asyncHits = recallSessions(recallDb, { query: "独有标题凤凰", allProjects: true });
		expect(asyncHits).toHaveLength(1);
		expect(asyncHits[0]!.sessionId).toBe("agy:desktop-sess");
	});

	test("honors transcript priority (full > chunks > compact), fallback on empty/corrupt files, step_index ordering, and DB degradation", () => {
		const root = join(fakeHome, ".gemini", "antigravity");
		mkdirSync(root, { recursive: true });

		// Corrupt conversation_summaries.db -> must degrade gracefully to annotations + history + mentions
		writeFileSync(join(root, "conversation_summaries.db"), "not a valid sqlite file", "utf8");
		mkdirSync(join(root, "annotations"), { recursive: true });
		writeFileSync(join(root, "annotations", "chunk-conv.pbtxt"), 'title: "分块日志回退标题"\n', "utf8");
		writeFileSync(
			join(root, "history.jsonl"),
			JSON.stringify({ conversationId: "chunk-conv", workspace: "/Users/alice/workspace/chunkproj" }) + "\n",
			"utf8",
		);

		// 1) chunk-conv: 0-byte transcript_full.jsonl -> must fall back to chunks/transcript_full/00000000.jsonl + 00000001.jsonl
		writeAgyLog(root, "chunk-conv", "transcript_full.jsonl", []);
		writeAgyLog(root, "chunk-conv", join("chunks", "transcript_full", "00000000.jsonl"), [
			// Out-of-order + duplicate step_index (last write wins) + truncated trailing line
			{
				step_index: 2,
				source: "MODEL",
				type: "PLANNER_RESPONSE",
				created_at: "2026-12-20T10:00:05Z",
				content: "旧版重复步骤内容",
			},
			{
				step_index: 0,
				source: "USER_EXPLICIT",
				type: "USER_INPUT",
				created_at: "2026-12-20T10:00:00Z",
				content: "<USER_REQUEST>\n第一条消息来自 chunk 0\n</USER_REQUEST>",
			},
			"{broken truncated json line",
		]);
		writeAgyLog(root, "chunk-conv", join("chunks", "transcript_full", "00000001.jsonl"), [
			{
				step_index: 2,
				source: "MODEL",
				type: "PLANNER_RESPONSE",
				created_at: "2026-12-20T10:00:06Z",
				content: "新版覆盖后的回复内容 chunk1_winner",
			},
		]);

		// 2) full-and-chunks: both transcript_full.jsonl and chunks exist -> must NOT double-read chunks!
		writeAgyLog(root, "full-and-chunks", "transcript_full.jsonl", [
			{
				step_index: 0,
				source: "USER_EXPLICIT",
				type: "USER_INPUT",
				created_at: "2026-12-20T11:00:00Z",
				content: "<USER_REQUEST>\n单一完整日志请求\n</USER_REQUEST>",
			},
		]);
		writeAgyLog(root, "full-and-chunks", join("chunks", "transcript_full", "00000000.jsonl"), [
			{
				step_index: 0,
				source: "USER_EXPLICIT",
				type: "USER_INPUT",
				created_at: "2026-12-20T11:00:00Z",
				content: "<USER_REQUEST>\n单一完整日志请求\n</USER_REQUEST>",
			},
		]);

		const res = indexRecallSessions(recallDb, { homeDir: fakeHome, harness: "agy" });
		expect(res.warnings).toHaveLength(0);
		expect(res.indexedSessions).toBe(2);

		// Verify chunk-conv recovered annotation title, history workspace, step_index ordering, and deduped step 2
		const shown = showSessionWindow(recallDb, { idPrefix: "agy:chunk-conv", project: "chunkproj", full: true });
		expect(shown.ok).toBe(true);
		expect(shown.session?.title).toBe("分块日志回退标题");
		expect(shown.session?.project).toBe("chunkproj");
		expect(shown.messages?.map(m => m.content)).toEqual([
			"第一条消息来自 chunk 0",
			"新版覆盖后的回复内容 chunk1_winner",
		]);

		// Verify chunks directory freshness probe works cleanly
		expect(isSessionSourceStale(recallDb, shown.session!)).toBe(false);
		const chunk1 = join(root, "brain", "chunk-conv", ".system_generated", "logs", "chunks", "transcript_full", "00000001.jsonl");
		const future = new Date(Date.now() + 5000);
		utimesSync(chunk1, future, future);
		expect(isSessionSourceStale(recallDb, shown.session!)).toBe(true);

		// Verify full-and-chunks was not duplicated
		const fullShown = showSessionWindow(recallDb, { idPrefix: "agy:full-and-chunks", allProjects: true });
		expect(fullShown.messages).toHaveLength(1);
	});

	test("supports custom ANTIGRAVITY_GEMINI_DIR, old DB schema without optional columns, and CLI-only adapter detection", () => {
		const customGemini = join(fakeHome, "custom-gemini");
		const cliRoot = join(customGemini, "antigravity-cli");
		mkdirSync(cliRoot, { recursive: true });
		createSummaryDb(
			join(cliRoot, "conversation_summaries.db"),
			[
				{
					conversation_id: "legacy-schema-conv",
					title: "旧版本数据库兼容标题",
					workspace_uris: JSON.stringify(["file:///Users/alice/workspace/legacyapp"]),
				},
			],
			{ legacyMinimalSchema: true },
		);
		writeAgyLog(cliRoot, "legacy-schema-conv", "transcript.jsonl", [
			{
				source: "USER_EXPLICIT",
				type: "USER_INPUT",
				created_at: "2026-12-20T08:00:00Z",
				content: "<USER_REQUEST>\n旧表结构测试\n</USER_REQUEST>",
			},
		]);

		const prevEnv = process.env.ANTIGRAVITY_GEMINI_DIR;
		process.env.ANTIGRAVITY_GEMINI_DIR = customGemini;
		try {
			const summary = indexRecallSessions(recallDb, { homeDir: fakeHome, harness: "agy" });
			expect(summary.indexedSessions).toBe(1);
			const hits = recallSessions(recallDb, { query: "旧版本数据库兼容标题", project: "legacyapp" });
			expect(hits).toHaveLength(1);
			expect(hits[0]!.project).toBe("legacyapp");
		} finally {
			if (prevEnv === undefined) delete process.env.ANTIGRAVITY_GEMINI_DIR;
			else process.env.ANTIGRAVITY_GEMINI_DIR = prevEnv;
		}

		// Adapter detection: CLI-only ~/.gemini/antigravity-cli + Gemini CLI settings.json -> BOTH detected
		const detectHome = join(fakeHome, "detect-home");
		mkdirSync(join(detectHome, ".gemini", "antigravity-cli"), { recursive: true });
		writeFileSync(join(detectHome, ".gemini", "settings.json"), "{}\n", "utf8");
		const statuses = inspectHarnessAdapters(detectHome, "darwin");
		expect(statuses.find(s => s.harness === "agy")?.detected).toBe(true);
		expect(statuses.find(s => s.harness === "gemini")?.detected).toBe(true);
	});
});

describe("On-demand tool history (--include-tools / includeTools) and lossless migration", () => {
	test("keeps tool outputs out of recall index, and pairs parallel tool calls on demand with redaction and no thinking", () => {
		const desktopRoot = join(fakeHome, ".gemini", "antigravity");
		mkdirSync(desktopRoot, { recursive: true });
		createSummaryDb(join(desktopRoot, "conversation_summaries.db"), [
			{
				conversation_id: "tools-conv",
				title: "工具调用按需回溯测试",
				workspace_uris: JSON.stringify(["file:///Users/alice/workspace/clue"]),
				app_data_dir: "antigravity",
			},
		]);
		const logPath = writeAgyLog(desktopRoot, "tools-conv", "transcript_full.jsonl", [
			{
				step_index: 0,
				source: "USER_EXPLICIT",
				type: "USER_INPUT",
				created_at: "2026-12-20T14:00:00Z",
				content: "<USER_REQUEST>\n运行构建并检查失败原因\n</USER_REQUEST>\n<ADDITIONAL_METADATA>ts</ADDITIONAL_METADATA>",
			},
			{
				step_index: 1,
				source: "MODEL",
				type: "PLANNER_RESPONSE",
				created_at: "2026-12-20T14:00:01Z",
				thinking: "SECRET_INTERNAL_THOUGHT_NEVER_SHOW",
				content: "",
				tool_calls: [
					{ name: "run_command", args: { CommandLine: "TOKEN=sk-proj-1234567890abcdefghijklmnop bun test" } },
					{ name: "run_command", args: { CommandLine: "bun run build" } },
				],
			},
			// Parallel completion: step 3 finishes before step 2!
			{
				step_index: 3,
				source: "MODEL",
				type: "GENERIC",
				created_at: "2026-12-20T14:00:03Z",
				status: "ERROR",
				content:
					"Created At: 2026-12-20T14:00:01Z\nCompleted At: 2026-12-20T14:00:03Z\nCreated At: 2026-12-20T14:00:01Z\nCompleted At: 2026-12-20T14:00:03Z\nTOOL_ONLY_OUTPUT_MARKER ghp_1234567890abcdefghijklmnopqrstuvwxyz",
				error: "exit status 1: build failed",
			},
			{
				step_index: 2,
				source: "MODEL",
				type: "GENERIC",
				created_at: "2026-12-20T14:00:04Z",
				status: "DONE",
				content: "Step Id: 2\nCreated At: 2026-12-20T14:00:01Z\nCompleted At: 2026-12-20T14:00:04Z\nAll 12 tests passed",
			},
			{
				step_index: 4,
				source: "MODEL",
				type: "PLANNER_RESPONSE",
				created_at: "2026-12-20T14:00:05Z",
				thinking: "ANOTHER_SECRET_THOUGHT",
				content: "测试通过，但构建失败，已定位错误。",
			},
		]);

		indexRecallSessions(recallDb, { homeDir: fakeHome, harness: "agy" });

		// Tool outputs and thinking must NOT be indexed into recall search
		expect(recallSessions(recallDb, { query: "TOOL_ONLY_OUTPUT_MARKER", allProjects: true })).toHaveLength(0);
		expect(recallSessions(recallDb, { query: "SECRET_INTERNAL_THOUGHT_NEVER_SHOW", allProjects: true })).toHaveLength(0);

		// Default show does NOT show tools or thinking
		const defaultShow = showSessionWindow(recallDb, { idPrefix: "agy:tools-conv", project: "clue", full: true });
		expect(defaultShow.ok).toBe(true);
		expect(defaultShow.messages).toHaveLength(2);
		expect(defaultShow.message).not.toContain("TOOL_ONLY_OUTPUT_MARKER");
		expect(defaultShow.message).not.toContain("SECRET_INTERNAL_THOUGHT_NEVER_SHOW");

		// Explicit includeTools shows paired tool calls/results, redacted, stripped headers, still no thinking
		const toolShow = showSessionWindow(recallDb, {
			idPrefix: "agy:tools-conv",
			project: "clue",
			includeTools: true,
			full: true,
		});
		expect(toolShow.ok).toBe(true);
		expect(toolShow.tools).toHaveLength(2);
		expect(toolShow.tools![0]!.toolName).toBe("run_command");
		expect(toolShow.tools![0]!.status).toBe("DONE");
		expect(toolShow.tools![0]!.outputText).toBe("All 12 tests passed");
		expect(toolShow.tools![0]!.argsText).toContain("[REDACTED]");
		expect(toolShow.tools![0]!.argsText).not.toContain("sk-proj-");

		expect(toolShow.tools![1]!.status).toBe("ERROR");
		expect(toolShow.tools![1]!.isError).toBe(true);
		expect(toolShow.tools![1]!.errorText).toContain("build failed");
		expect(toolShow.tools![1]!.outputText).toContain("TOOL_ONLY_OUTPUT_MARKER");
		expect(toolShow.tools![1]!.outputText).toContain("[REDACTED]");
		expect(toolShow.tools![1]!.outputText).not.toContain("ghp_");
		expect(toolShow.tools![1]!.outputText).not.toContain("Created At:");

		expect(toolShow.message).toContain("[TOOL #1 run_command | DONE");
		expect(toolShow.message).toContain("[TOOL #2 run_command | ERROR");
		expect(toolShow.message).not.toContain("SECRET_INTERNAL_THOUGHT_NEVER_SHOW");
		expect(toolShow.message).not.toContain("ANOTHER_SECRET_THOUGHT");

		// CLI --include-tools and MCP memory_show(includeTools: true) end-to-end smoke checks
		const env: Record<string, string | undefined> = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, CLUE_HOME: fakeHome };
		delete env.ANTIGRAVITY_GEMINI_DIR;
		delete env.ANTIGRAVITY_APP_DATA_DIR;
		const cliOut = execFileSync(
			process.execPath,
			[join(REPO_ROOT, "src", "cli.ts"), "show", "agy:tools-conv", "--no-refresh", "--all-projects", "--include-tools"],
			{ env, encoding: "utf8" },
		);
		expect(cliOut).toContain("[TOOL #2 run_command | ERROR");
		expect(cliOut).not.toContain("ghp_");

		const mcpReq = `${JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name: "memory_show", arguments: { sessionId: "agy:tools-conv", allProjects: true, includeTools: true } },
		})}\n`;
		const mcpOut = execFileSync(process.execPath, [join(REPO_ROOT, "src", "cli.ts"), "mcp", "--home", fakeHome], {
			env,
			encoding: "utf8",
			input: mcpReq,
		});
		expect(mcpOut).toContain("[TOOL #2 run_command | ERROR");
		expect(mcpOut).not.toContain("SECRET_INTERNAL_THOUGHT_NEVER_SHOW");

		// Graceful degradation if raw transcript was deleted later
		rmSync(logPath, { force: true });
		const missingShow = showSessionWindow(recallDb, { idPrefix: "agy:tools-conv", project: "clue", includeTools: true });
		expect(missingShow.ok).toBe(true);
		expect(missingShow.message).toContain("不可用");
		expect(missingShow.message).toContain("测试通过，但构建失败");
	});

	test("migrates an existing v3 recall.db via targeted AGY rebuild without duplicating sessions or touching other harnesses", () => {
		// Seed a v3 recall.db with:
		// 1) A polluted AGY session (global project, bad title, ADDITIONAL_METADATA in message)
		// 2) An archived AGY session whose log was deleted long ago (must survive rebuild!)
		// 3) A Claude session with a distinct title (must stay untouched AND become title-searchable via v3->v4!)
		const db = new Database(recallDb);
		db.exec(`
			CREATE TABLE index_sources (source_key TEXT PRIMARY KEY, harness TEXT NOT NULL, path TEXT NOT NULL, mtime_ms INTEGER NOT NULL, size_bytes INTEGER NOT NULL, indexed_at TEXT NOT NULL);
			CREATE TABLE sessions (id TEXT PRIMARY KEY, source_key TEXT NOT NULL, harness TEXT NOT NULL, project TEXT NOT NULL, cwd TEXT NOT NULL, title TEXT NOT NULL, first_user_msg TEXT NOT NULL DEFAULT '', last_user_msg TEXT NOT NULL DEFAULT '', source_path TEXT NOT NULL, started_at TEXT NOT NULL, updated_at TEXT NOT NULL, is_noise INTEGER NOT NULL DEFAULT 0, msg_count INTEGER NOT NULL DEFAULT 0);
			CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, seq INTEGER NOT NULL, role TEXT NOT NULL, ts TEXT NOT NULL, content TEXT NOT NULL);
			CREATE TABLE message_chunks (id INTEGER PRIMARY KEY AUTOINCREMENT, message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE, session_id TEXT NOT NULL, chunk_idx INTEGER NOT NULL, char_offset INTEGER NOT NULL, content TEXT NOT NULL, search_tokens TEXT NOT NULL DEFAULT '');
			CREATE VIRTUAL TABLE chunks_fts USING fts5(search_tokens, content='message_chunks', content_rowid='id', tokenize="unicode61 remove_diacritics 2 tokenchars '_'", prefix='2 3');
			CREATE TRIGGER chunks_ai AFTER INSERT ON message_chunks BEGIN INSERT INTO chunks_fts(rowid, search_tokens) VALUES (new.id, new.search_tokens); END;
			CREATE TRIGGER chunks_ad AFTER DELETE ON message_chunks BEGIN INSERT INTO chunks_fts(chunks_fts, rowid, search_tokens) VALUES ('delete', old.id, old.search_tokens); END;
			PRAGMA user_version = 3;
		`);
		const desktopRoot = join(fakeHome, ".gemini", "antigravity");
		mkdirSync(desktopRoot, { recursive: true });
		const logPath = writeAgyLog(desktopRoot, "migrate-1", "transcript_full.jsonl", [
			{
				step_index: 0,
				source: "USER_EXPLICIT",
				type: "USER_INPUT",
				created_at: "2026-12-18T10:00:00Z",
				content: "<USER_REQUEST>\n迁移前的第一条真实提问\n</USER_REQUEST>\n<ADDITIONAL_METADATA>old_poison</ADDITIONAL_METADATA>",
			},
			{
				step_index: 1,
				source: "MODEL",
				type: "PLANNER_RESPONSE",
				created_at: "2026-12-18T10:00:05Z",
				content: "迁移后的干净回复。",
			},
		]);
		createSummaryDb(join(desktopRoot, "conversation_summaries.db"), [
			{
				conversation_id: "migrate-1",
				title: "迁移恢复的真实标题麒麟",
				workspace_uris: JSON.stringify(["file:///Users/alice/workspace/clue"]),
				app_data_dir: "antigravity",
			},
		]);

		// Insert old polluted AGY row, deleted-log AGY row, and untouched Claude row
		db.query("INSERT INTO index_sources VALUES (?, ?, ?, ?, ?, ?)").run(
			`agy:${logPath}`,
			"agy",
			logPath,
			100,
			100,
			"2026-12-18T10:01:00Z",
		);
		db.query("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
			"agy:migrate-1",
			`agy:${logPath}`,
			"agy",
			"global",
			"",
			"迁移前的第一条真实提问</USER_REQUEST><ADDITIONAL_METADATA>",
			"old",
			"old",
			logPath,
			"2026-12-18T10:00:00Z",
			"2026-12-18T10:00:05Z",
			0,
			2,
		);
		db.query("INSERT INTO messages (session_id, seq, role, ts, content) VALUES (?, ?, ?, ?, ?)").run(
			"agy:migrate-1",
			1,
			"user",
			"2026-12-18T10:00:00Z",
			"迁移前的第一条真实提问</USER_REQUEST><ADDITIONAL_METADATA>old_poison</ADDITIONAL_METADATA>",
		);
		db.query("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
			"agy:deleted-archive",
			"agy:/gone/transcript.jsonl",
			"agy",
			"clue",
			"/Users/alice/workspace/clue",
			"已删原日志的归档标题白泽",
			"archived",
			"archived",
			"/gone/transcript.jsonl",
			"2026-11-01T00:00:00Z",
			"2026-11-01T00:00:00Z",
			0,
			1,
		);
		db.query("INSERT INTO messages (session_id, seq, role, ts, content) VALUES (?, ?, ?, ?, ?)").run(
			"agy:deleted-archive",
			1,
			"user",
			"2026-11-01T00:00:00Z",
			"deleted_archive_survives_marker\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\narchived_poison_token\n</ADDITIONAL_METADATA>",
		);
		db.query("INSERT INTO index_sources VALUES (?, ?, ?, ?, ?, ?)").run(
			"claude:/fake/c1.jsonl",
			"claude",
			"/fake/c1.jsonl",
			100,
			100,
			"2026-12-18T10:00:00Z",
		);
		db.query("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
			"claude:c1",
			"claude:/fake/c1.jsonl",
			"claude",
			"clue",
			"/Users/alice/workspace/clue",
			"Claude 独有标题玄武",
			"hi",
			"hi",
			"/fake/c1.jsonl",
			"2026-12-18T09:00:00Z",
			"2026-12-18T09:00:00Z",
			0,
			1,
		);
		db.query("INSERT INTO messages (session_id, seq, role, ts, content) VALUES (?, ?, ?, ?, ?)").run(
			"claude:c1",
			1,
			"user",
			"2026-12-18T09:00:00Z",
			"claude_untouched_body",
		);
		db.close();

		// Targeted AGY rebuild only
		const summary = indexRecallSessions(recallDb, { homeDir: fakeHome, harness: "agy", rebuild: true });
		expect(summary.indexedSessions).toBe(1);
		expect(summary.byHarness.agy?.sessions).toBe(2);
		expect(summary.byHarness.claude?.sessions).toBe(1);

		// Verify no duplicate rows, real title + project restored, metadata cleaned, seq preserved
		const checkDb = new Database(recallDb, { readonly: true });
		const agyRows = checkDb.query("SELECT id, project, title FROM sessions WHERE harness = 'agy' ORDER BY id").all() as Array<{
			id: string;
			project: string;
			title: string;
		}>;
		const claudeRows = checkDb.query("SELECT id FROM sessions WHERE harness = 'claude'").all();
		checkDb.close();
		expect(agyRows).toEqual([
			{ id: "agy:deleted-archive", project: "clue", title: "已删原日志的归档标题白泽" },
			{ id: "agy:migrate-1", project: "clue", title: "迁移恢复的真实标题麒麟" },
		]);
		expect(claudeRows).toEqual([{ id: "claude:c1" }]);

		// Polluted metadata gone (including archived deleted-log AGY rows); titles all searchable
		expect(recallSessions(recallDb, { query: "old_poison", allProjects: true })).toHaveLength(0);
		expect(recallSessions(recallDb, { query: "archived_poison_token", allProjects: true })).toHaveLength(0);
		expect(showSessionWindow(recallDb, { idPrefix: "agy:deleted-archive", project: "clue" }).messages?.[0]?.content).toBe(
			"deleted_archive_survives_marker",
		);
		expect(recallSessions(recallDb, { query: "真实标题麒麟", project: "clue" })[0]?.sessionId).toBe("agy:migrate-1");
		expect(recallSessions(recallDb, { query: "麒麟", project: "clue" }).map(h => h.sessionId)).toEqual([
			"agy:migrate-1",
		]);
		expect(recallSessions(recallDb, { query: "白泽", project: "clue" }).map(h => h.sessionId)).toEqual([
			"agy:deleted-archive",
		]);
		expect(recallSessions(recallDb, { query: "玄武", project: "clue" }).map(h => h.sessionId)).toEqual([
			"claude:c1",
		]);

		// Evidence seq stability: #1 is still user request, #2 is still assistant reply
		const shown = showSessionWindow(recallDb, { idPrefix: "agy:migrate-1", project: "clue" });
		expect(shown.messages?.map(m => [m.seq, m.role, m.content])).toEqual([
			[1, "user", "迁移前的第一条真实提问"],
			[2, "assistant", "迁移后的干净回复。"],
		]);
	});
});
