import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
	DEFAULT_LIMITS,
	ENGLISH_LIMITS,
	buildBootSnapshot,
	buildDreamPlan,
	buildDreamPacket,
	buildReceiptData,
	buildTurnNotice,
	classifyPromptIntent,
	ensureClueStorage,
	formatDreamJson,
	formatMemoryList,
	formatMemorySearch,
	getMemoriesByIds,
	getReadOnlyGuardedFiles,
	isMergedEntry,
	loadClueConfig,
	mergedFrom,
	parseLanguageValue,
	rememberMemory,
	renderReceiptText,
	searchMemories,
	setLanguage,
	currentLanguage,
	setMemoryArchived,
	undoLastMemoryCommit,
	updateMemory,
	evaluateMemoryHealth,
} from "../src/core/index.ts";
import { detectUiLanguage, discoverSetup, formatDiscoveryReport, formatSetupReport, runSetup } from "../src/core/setup.ts";
import { answerRecall, showCurrentSession } from "../src/recall/answer.ts";
import { commitHistoryReport, errorHistoryReport, fileHistoryReport } from "../src/recall/evidence.ts";
import { indexRecallSessions } from "../src/recall/indexer.ts";
import { formatErrorHistory, formatRecurringProblems } from "../src/recall/recurrence.ts";

const CLI = resolve(import.meta.dir, "..", "src", "cli.ts");

afterEach(() => setLanguage("zh"));

function patchEnv(values: Record<string, string | undefined>): () => void {
	const previous = new Map<string, string | undefined>();
	for (const [key, value] of Object.entries(values)) {
		previous.set(key, process.env[key]);
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	return () => {
		for (const [key, value] of previous) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	};
}

function quietTemp(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

function expectNoHan(text: string | null | undefined): void {
	expect(text ?? "").not.toMatch(/[\u3400-\u9fff]/);
}

function runCli(root: string, memory: string, args: string[], extraEnv: Record<string, string | undefined> = {}) {
	const env: Record<string, string | undefined> = {
		...process.env,
		HOME: root,
		USERPROFILE: root,
		CLUE_HOME: memory,
	};
	for (const key of ["CLUE_LANG", "CLUE_ROLE", "CLUE_SESSION", "CLUE_HARNESS", "CLUE_MODE", "CLUE_CLEAN"]) delete env[key];
	for (const [key, value] of Object.entries(extraEnv)) {
		if (value === undefined) delete env[key];
		else env[key] = value;
	}
	return spawnSync(process.execPath, [CLI, ...args], {
		encoding: "utf8",
		cwd: root,
		env: env as Record<string, string>,
	});
}

function writeOmpLog(
	root: string,
	id: string,
	cwd: string,
	steps: Array<{ ask: string; calls?: Array<{ name?: string; args: unknown; output?: string; error?: string }>; ts: string }>,
): void {
	const lines: unknown[] = [{ type: "session", id, cwd, timestamp: "2026-12-20T09:55:00.000Z" }];
	let n = 0;
	for (const step of steps) {
		lines.push({ type: "message", timestamp: step.ts, message: { role: "user", content: step.ask } });
		for (const call of step.calls ?? []) {
			const callId = `${id}-call-${++n}`;
			lines.push({
				type: "message",
				timestamp: step.ts,
				message: { role: "assistant", content: [{ type: "toolCall", id: callId, name: call.name ?? "bash", arguments: call.args }] },
			});
			lines.push({
				type: "message",
				timestamp: step.ts,
				message: {
					role: "toolResult",
					toolCallId: callId,
					isError: call.error !== undefined,
					content: [{ type: "text", text: call.error ?? call.output ?? "ok" }],
				},
			});
		}
	}
	const path = join(root, ".omp", "agent", "sessions", "sample", `2026-12-20T09-55-00-000Z_${id}.jsonl`);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${lines.map(line => JSON.stringify(line)).join("\n")}\n`, "utf8");
}

function initRepo(repo: string): string {
	mkdirSync(repo, { recursive: true });
	const git = (args: string[], env: Record<string, string> = {}) =>
		execFileSync("git", ["-C", repo, ...args], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, ...env },
		}).trim();
	git(["init", "-q", "-b", "main"]);
	git(["config", "user.name", "clue-language-test"]);
	git(["config", "user.email", "clue-language-test@local"]);
	writeFileSync(join(repo, "note.txt"), "first\n", "utf8");
	git(["add", "-A"]);
	git(["commit", "-q", "-m", "English commit"], {
		GIT_AUTHOR_DATE: "2026-12-20T10:00:00Z",
		GIT_COMMITTER_DATE: "2026-12-20T10:00:00Z",
	});
	return git(["rev-parse", "HEAD"]);
}

describe("language selection and English limits", () => {
	test("CLUE_LANG, config, and default follow strict priority", () => {
		const dir = quietTemp("clue-lang-priority-");
		const restore = patchEnv({ CLUE_LANG: undefined });
		try {
			expect(loadClueConfig(dir).language).toBe("zh");
			expect(currentLanguage()).toBe("zh");
			writeFileSync(join(dir, "clue.config.json"), JSON.stringify({ language: "en" }));
			expect(loadClueConfig(dir).language).toBe("en");
			expect(currentLanguage()).toBe("en");
			process.env.CLUE_LANG = "zh";
			expect(loadClueConfig(dir).language).toBe("zh");
			process.env.CLUE_LANG = "fr";
			expect(loadClueConfig(dir).language).toBe("en");
			writeFileSync(join(dir, "clue.config.json"), JSON.stringify({ language: "de" }));
			delete process.env.CLUE_LANG;
			expect(loadClueConfig(dir).language).toBe("zh");
			expect(parseLanguageValue(" EN ")).toBe("en");
			expect(parseLanguageValue("fr")).toBeNull();
		} finally {
			restore();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("English defaults raise limits while explicit user limits win", () => {
		const dir = quietTemp("clue-lang-limits-");
		const restore = patchEnv({ CLUE_LANG: undefined });
		try {
			writeFileSync(
				join(dir, "clue.config.json"),
				JSON.stringify({ language: "en", limits: { titleChars: 120, boundaryChars: 70, dreamMaxWrites: 4 } }),
			);
			const en = loadClueConfig(dir);
			expect(en.language).toBe("en");
			expect(en.limits.titleChars).toBe(120);
			expect(en.limits.boundaryChars).toBe(70);
			expect(en.limits.dreamMaxWrites).toBe(4);
			expect(en.limits.bodyChars).toBe(ENGLISH_LIMITS.bodyChars);
			expect(en.limits.briefChars).toBe(ENGLISH_LIMITS.briefChars);
			expect(en.limits.bootCoreChars).toBe(2800);
			expect(en.limits.bootIndexChars).toBe(4000);

			writeFileSync(join(dir, "clue.config.json"), JSON.stringify({ language: "zh" }));
			const zh = loadClueConfig(dir);
			expect(zh.limits).toEqual(DEFAULT_LIMITS);
		} finally {
			restore();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("setup language detection covers macOS, Windows, Linux, and existing memories", () => {
		const calls: string[][] = [];
		expect(
			detectUiLanguage({
				platform: "darwin",
				run: (command, args) => {
					calls.push([command, ...args]);
					return '("zh-Hans-US", "en-US")';
				},
			}),
		).toBe("zh");
		expect(calls[0]).toEqual(["defaults", "read", "-g", "AppleLanguages"]);
		expect(detectUiLanguage({ platform: "darwin", run: () => '("en-US", "zh-Hans")' })).toBe("en");

		expect(
			detectUiLanguage({
				platform: "win32",
				run: (command, args) => {
					calls.push([command, ...args]);
					return "HKEY_CURRENT_USER\\Control Panel\\International\n    LocaleName    REG_SZ    zh-CN";
				},
			}),
		).toBe("zh");
		expect(calls.at(-1)).toEqual(["reg", "query", "HKCU\\Control Panel\\International", "/v", "LocaleName"]);
		expect(
			detectUiLanguage({
				platform: "win32",
				run: () => "HKEY_CURRENT_USER\\Control Panel\\International\n    LocaleName    REG_SZ    en-US",
			}),
		).toBe("en");

		expect(
			detectUiLanguage({
				platform: "linux",
				env: { LC_ALL: "zh_CN.UTF-8", LC_MESSAGES: "en_US.UTF-8", LANG: "en_US.UTF-8" },
			}),
		).toBe("zh");
		expect(
			detectUiLanguage({
				platform: "linux",
				env: { LC_ALL: "", LC_MESSAGES: "en_US.UTF-8", LANG: "zh_CN.UTF-8" },
			}),
		).toBe("en");
		expect(detectUiLanguage({ platform: "linux", env: { LANG: "zh_CN.UTF-8" } })).toBe("zh");
		expect(detectUiLanguage({ platform: "linux", env: {} })).toBe("en");
		expect(
			detectUiLanguage({
				platform: "linux",
				env: {},
				run: () => {
					throw new Error("unavailable");
				},
			}),
		).toBe("en");

		expect(
			detectUiLanguage({
				platform: "linux",
				env: { LANG: "en_US.UTF-8" },
				memoryTitles: ["中文标题一", "中文标题二", "English title"],
			}),
		).toBe("zh");
		expect(
			detectUiLanguage({
				platform: "linux",
				env: { LANG: "en_US.UTF-8" },
				memoryTitles: ["中文标题一", "English title two", "English title three"],
			}),
		).toBe("en");
	});

	test("clue lang preserves config fields, reports current language, and refuses bad files", () => {
		const root = quietTemp("clue-lang-cli-");
		const memory = join(root, "memory");
		mkdirSync(memory, { recursive: true });
		const configPath = join(memory, "clue.config.json");
		writeFileSync(
			configPath,
			JSON.stringify({ language: "zh", autoRecall: true, limits: { titleChars: 64 }, note: "keep-me" }),
		);
		try {
			const shown = runCli(root, memory, ["lang"]);
			expect(shown.status).toBe(0);
			expect(shown.stdout.trim()).toBe("zh");

			const set = runCli(root, memory, ["lang", "en"]);
			expect(set.status).toBe(0);
			expect(set.stdout).toContain("Language set to English.");
			const saved = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
			expect(saved).toMatchObject({
				language: "en",
				autoRecall: true,
				limits: { titleChars: 64 },
				note: "keep-me",
			});

			expect(runCli(root, memory, ["lang"]).stdout.trim()).toBe("en");
			expect(runCli(root, memory, ["lang"], { CLUE_LANG: "zh" }).stdout.trim()).toBe("zh");

			const worker = runCli(root, memory, ["lang", "zh"], { CLUE_ROLE: "worker" });
			expect(worker.status).toBe(1);
			expect(worker.stderr).toContain("Read-only workers cannot change the interface language.");

			writeFileSync(configPath, "{broken\n");
			const bad = runCli(root, memory, ["lang", "zh"]);
			expect(bad.status).toBe(1);
			expect(readFileSync(configPath, "utf8")).toBe("{broken\n");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("setup detects language without writing during discovery/dry-run and writes on real setup", () => {
		const root = quietTemp("clue-lang-setup-");
		const memory = join(root, "memory");
		const homeDir = join(root, "home");
		mkdirSync(homeDir, { recursive: true });
		const restore = patchEnv({
			CLUE_LANG: undefined,
			LC_ALL: undefined,
			LC_MESSAGES: undefined,
			LANG: "en_US.UTF-8",
			HOME: root,
			USERPROFILE: root,
			CLUE_HOME: memory,
		});
		try {
			const configPath = join(memory, "clue.config.json");

			const discovered = discoverSetup({ home: memory, homeDir, platform: "linux" });
			expect(discovered.language).toBe("en");
			expect(currentLanguage()).toBe("en");
			expect(existsSync(configPath)).toBe(false);
			const discoveryText = formatDiscoveryReport(discovered);
			expect(discoveryText).toContain("Language: English (switch to Chinese: clue lang zh)");
			expectNoHan(discoveryText);

			const dryRun = runSetup({ home: memory, homeDir, platform: "linux", dryRun: true, targets: [] });
			expect(dryRun.language).toBe("en");
			expect(formatSetupReport(dryRun)).toContain("Language: English (switch to Chinese: clue lang zh)");
			expect(existsSync(configPath)).toBe(false);

			const applied = runSetup({ home: memory, homeDir, platform: "linux", targets: [] });
			expect(applied.ok).toBe(true);
			expect(applied.language).toBe("en");
			expect(formatSetupReport(applied)).toContain("Language: English (switch to Chinese: clue lang zh)");
			expect(JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>).toMatchObject({ language: "en" });

			const zhRoot = join(root, "explicit");
			mkdirSync(join(zhRoot, "memory"), { recursive: true });
			mkdirSync(join(zhRoot, "home"), { recursive: true });
			process.env.CLUE_LANG = "zh";
			const explicit = discoverSetup({ home: join(zhRoot, "memory"), homeDir: join(zhRoot, "home"), platform: "linux" });
			expect(explicit.language).toBe("zh");
		} finally {
			restore();
			setLanguage("zh");
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("English prompts and outputs", () => {
	test("English tidy and undo triggers are requests only at clause start", () => {
		for (const phrase of [
			"Tidy up my memories.",
			"tidy memories",
			"clean up the memories",
			"organize all memories",
			"Consolidate my memory",
			"Please tidy up my memories.",
		]) {
			expect(classifyPromptIntent(phrase).isDream).toBe(true);
		}
		for (const phrase of [
			"How do I tidy up my memories?",
			"The tidy up memories feature is broken",
			"Tidy up my memories is the name of a test",
			"讨论一下 tidy up my memories",
		]) {
			expect(classifyPromptIntent(phrase).isDream).toBe(false);
		}
		for (const phrase of ["Undo that memory.", "undo the memory", "undo my memory", "undo last memory", "Please undo that memory."]) {
			expect(classifyPromptIntent(phrase).isExplicitMemoryEdit).toBe(true);
		}
		for (const phrase of [
			"How do I undo that memory?",
			"The undo that memory feature is broken",
			"Undo that memory is a command name",
		]) {
			expect(classifyPromptIntent(phrase).isExplicitMemoryEdit).toBe(false);
		}
	});

	test("English store surfaces never print Chinese UI text", () => {
		const root = quietTemp("clue-lang-output-");
		const restore = patchEnv({
			CLUE_LANG: undefined,
			CLUE_ROLE: undefined,
			CLUE_MODE: undefined,
			CLUE_CLEAN: undefined,
			HOME: root,
			USERPROFILE: root,
		});
		try {
			const memory = join(root, "memory");
			mkdirSync(memory, { recursive: true });
			writeFileSync(join(memory, "clue.config.json"), JSON.stringify({ language: "en", limits: { dreamMaxWrites: 1 } }));
			const config = loadClueConfig(memory);
			expect(config.language).toBe("en");
			const paths = ensureClueStorage(config);
			const cwd = join(root, "workspace", "alpha");
			mkdirSync(cwd, { recursive: true });
			const invoker = { harness: "claude", session: "sess-en" };

			const saved = rememberMemory(
				config,
				paths,
				{
					kind: "preference",
					scope: "alpha",
					title: "Use dark mode",
					body: "Keep the editor in dark mode.",
					boundary: "Applies to all projects",
					tags: ["editor"],
					source: "sess-en",
					quote: "I like dark mode.",
				},
				{ defaultScope: "alpha", invoker },
			);
			expect(saved.ok).toBe(true);
			expectNoHan(saved.message);
			const id = saved.memory!.id;

			const viewText = formatMemoryList(getMemoriesByIds(paths, [id], true), new Map());
			expect(viewText).toContain("Use dark mode");
			expectNoHan(viewText);

			const boot = buildBootSnapshot(config, paths, cwd);
			expect(boot.block).toContain("Use dark mode");
			expectNoHan(boot.block);

			const searchNone = formatMemorySearch(
				searchMemories(paths, { query: "xylophone missing term", scope: "alpha" }),
				new Map(),
				["xylophone missing term"],
			);
			expectNoHan(searchNone);
			// Recall refreshes the index first, and Bun fixes the home directory at startup: only a separate process stays out of the real one.
			const recalled = runCli(root, memory, ["recall", "xylophone missing term"]);
			expect(recalled.stdout).toContain("No past conversation matches");
			expectNoHan(recalled.stdout);
			expectNoHan(answerRecall(config, paths, { query: "x", file: "note.txt", cwd, project: "alpha" }).text);

			const receipt = buildReceiptData(paths, { project: "alpha", session: "sess-en" });
			const receiptText = renderReceiptText(receipt);
			expect(receiptText).toContain("Use dark mode");
			expectNoHan(receiptText);

			const health = evaluateMemoryHealth(config, paths, { projectKey: "alpha", cwd });
			expect(health.status).toBe("attention");
			expectNoHan(health.reasons.join("\n"));
			expectNoHan(health.hint);

			expectNoHan(buildDreamPacket(config, paths, { projectKey: "alpha", cwd, full: true }));
			expectNoHan(formatDreamJson(buildDreamPlan(config, paths, { projectKey: "alpha", cwd })));
			expectNoHan(formatRecurringProblems([]));
			expectNoHan(formatErrorHistory([]));

			const dreamNotice = buildTurnNotice(config, paths, "Tidy up my memories.", cwd);
			expect(dreamNotice).toContain("[clue memory review]");
			expectNoHan(dreamNotice);
			const wrapNotice = buildTurnNotice(config, paths, "wrap up", cwd);
			expect(wrapNotice).toContain("[clue wrap-up]");
			expectNoHan(wrapNotice);

			const updated = updateMemory(config, paths, { id, body: "Keep the editor in dark mode everywhere." }, { invoker });
			expect(updated.ok).toBe(true);
			expectNoHan(updated.message);
			const archived = setMemoryArchived(config, paths, id, true, { invoker, reason: "done" });
			expect(archived.ok).toBe(true);
			expectNoHan(archived.message);

			const undo = undoLastMemoryCommit(paths.home, {
				guardedFiles: getReadOnlyGuardedFiles(paths),
				restoreReadOnly: false,
			});
			expect(undo.ok).toBe(true);
			expectNoHan(undo.message);
		} finally {
			restore();
			setLanguage("zh");
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("English file, commit, and error history outputs contain no Chinese UI text", () => {
		const root = quietTemp("clue-lang-history-");
		const restore = patchEnv({
			CLUE_LANG: "en",
			CLUE_ROLE: undefined,
			CLUE_MODE: undefined,
			CLUE_CLEAN: undefined,
			HOME: root,
			USERPROFILE: root,
		});
		try {
			const memory = join(root, "memory");
			mkdirSync(memory, { recursive: true });
			writeFileSync(join(memory, "clue.config.json"), JSON.stringify({ language: "en" }));
			const config = loadClueConfig(memory);
			const paths = ensureClueStorage(config);
			const repo = join(root, "workspace", "alpha");
			const sha = initRepo(repo);
			writeOmpLog(root, "lang-history", repo, [
				{
					ask: "Add the page",
					ts: "2026-12-20T10:01:00.000Z",
					calls: [{ name: "write", args: { path: "src/page.ts" }, output: "written" }],
				},
				{
					ask: "Please commit the change",
					ts: "2026-12-20T10:02:00.000Z",
					calls: [{ name: "bash", args: { command: 'git commit -m "English commit"' }, output: `[main ${sha.slice(0, 7)}] English commit\n` }],
				},
				{
					ask: "Investigate the failing build",
					ts: "2026-12-20T10:03:00.000Z",
					calls: [{ name: "bash", args: { command: "npm test" }, error: "Error: build failed with code 42" }],
				},
			]);
			indexRecallSessions(paths.recallDbPath, { homeDir: root, backfill: true });
			const scope = { project: "alpha", includeNoise: true };
			const file = fileHistoryReport(paths.recallDbPath, "src/page.ts", repo, scope, false);
			expect(file).toContain("modified src/page.ts");
			expect(file).toContain("Add the page");
			expectNoHan(file);

			const commit = commitHistoryReport(paths.recallDbPath, sha, repo, scope, false);
			expect(commit).toContain(`Commit ${sha.slice(0, 7)}`);
			expect(commit).toContain("English commit");
			expect(commit).toContain("matching commit hash");
			expect(commit).toContain("Please commit the change");
			expectNoHan(commit);

			const error = errorHistoryReport(paths.recallDbPath, "build failed", scope, false);
			expect(error).toContain("build failed with code 42");
			expect(error).toContain("Source:");
			expectNoHan(error);
		} finally {
			restore();
			setLanguage("zh");
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("merged entries are recognized in both languages and cross-project rejection works in English", () => {
		const root = quietTemp("clue-lang-merge-");
		const restore = patchEnv({
			CLUE_LANG: undefined,
			CLUE_ROLE: undefined,
			CLUE_MODE: undefined,
			CLUE_CLEAN: undefined,
			HOME: root,
			USERPROFILE: root,
		});
		try {
			const memory = join(root, "memory");
			mkdirSync(memory, { recursive: true });
			writeFileSync(join(memory, "clue.config.json"), JSON.stringify({ language: "zh" }));
			const config = loadClueConfig(memory);
			expect(mergedFrom([1, 2])).toBe("合并自 #1、#2");
			expect(isMergedEntry({ source: mergedFrom([1, 2]) })).toBe(true);

			setLanguage("en");
			expect(mergedFrom([1, 2])).toBe("Merged from #1, #2");
			expect(isMergedEntry({ source: "合并自 #1、#2" })).toBe(true);
			expect(isMergedEntry({ source: mergedFrom([1, 2]) })).toBe(true);

			const paths = ensureClueStorage(config);
			writeOmpLog(root, "beta-session", join(root, "workspace", "beta"), [
				{ ask: "Review the beta report", ts: "2026-12-20T10:00:00.000Z" },
			]);
			indexRecallSessions(paths.recallDbPath, { homeDir: root });

			const rejected = showCurrentSession(config, paths, {
				idPrefix: "omp:beta-session",
				project: "alpha",
			});
			expect(rejected.ok).toBe(false);
			expect(rejected.code).toBe("other_project");
			expect(rejected.message).toContain("belongs to another project");
			expectNoHan(rejected.message);
		} finally {
			restore();
			setLanguage("zh");
			rmSync(root, { recursive: true, force: true });
		}
	});
});

/** Extract Chinese string/template chunks outside the first argument of a call to `t(...)`. */
function findChineseStringsOutsideT(source: string): Array<{ line: number; text: string }> {
	const hits: Array<{ line: number; text: string }> = [];
	let i = 0;
	let line = 1;
	const stack: Array<{ kind: "paren" | "bracket" | "brace" | "templateExpr"; isT: boolean; arg: 0 | 1 }> = [];
	let pendingT = false;
	let previous: { kind: "id" | "value" | "punct"; text: string } | null = null;
	const n = source.length;
	const insideTFirst = () => stack.some(frame => frame.isT && frame.arg === 0);
	const record = (startLine: number, value: string) => {
		if (/[\u3400-\u9fff]/.test(value) && !insideTFirst()) {
			hits.push({ line: startLine, text: value.replace(/\n/g, " ").slice(0, 120) });
		}
	};
	function skipSpaceAndComments(): void {
		while (i < n) {
			const c = source[i]!;
			if (c === "\n") {
				line++;
				i++;
				continue;
			}
			if (/\s/.test(c)) {
				i++;
				continue;
			}
			if (c === "/" && source[i + 1] === "/") {
				i += 2;
				while (i < n && source[i] !== "\n") i++;
				continue;
			}
			if (c === "/" && source[i + 1] === "*") {
				i += 2;
				while (i < n && !(source[i] === "*" && source[i + 1] === "/")) {
					if (source[i] === "\n") line++;
					i++;
				}
				i += 2;
				continue;
			}
			break;
		}
	}
	function scanString(quote: string): void {
		const startLine = line;
		i++;
		let value = "";
		while (i < n) {
			const c = source[i]!;
			if (c === "\\") {
				if (source[i + 1] === "\n") line++;
				value += source.slice(i, i + 2);
				i += 2;
				continue;
			}
			if (c === quote) {
				i++;
				break;
			}
			if (c === "\n") line++;
			value += c;
			i++;
		}
		record(startLine, value);
		previous = { kind: "value", text: quote };
	}
	function scanTemplate(): void {
		while (i < n) {
			const chunkLine = line;
			let value = "";
			while (i < n) {
				const c = source[i]!;
				if (c === "\\") {
					if (source[i + 1] === "\n") line++;
					value += source.slice(i, i + 2);
					i += 2;
					continue;
				}
				if (c === "`") {
					record(chunkLine, value);
					i++;
					previous = { kind: "value", text: "`" };
					return;
				}
				if (c === "$" && source[i + 1] === "{") {
					record(chunkLine, value);
					i += 2;
					stack.push({ kind: "templateExpr", isT: false, arg: 0 });
					scanCode(true);
					if (source[i] === "}") {
						stack.pop();
						i++;
					}
					break;
				}
				if (c === "\n") line++;
				value += c;
				i++;
			}
		}
	}
	function regexAllowed(): boolean {
		if (!previous) return true;
		if (previous.kind === "value") return false;
		if (previous.kind === "id") {
			return /^(?:return|case|throw|typeof|instanceof|in|of|delete|void|await|yield|new|else|do)$/.test(previous.text);
		}
		return !/[)\]]/.test(previous.text);
	}
	function skipRegex(): void {
		i++;
		let inClass = false;
		while (i < n) {
			const c = source[i]!;
			if (c === "\\") {
				i += 2;
				continue;
			}
			if (c === "\n") {
				line++;
				break;
			}
			if (c === "[") inClass = true;
			else if (c === "]") inClass = false;
			else if (c === "/" && !inClass) {
				i++;
				break;
			}
			i++;
		}
		while (i < n && /[a-z]/i.test(source[i]!)) i++;
		previous = { kind: "value", text: "/" };
	}
	function scanCode(stopAtTemplateBrace: boolean): void {
		while (i < n) {
			skipSpaceAndComments();
			if (i >= n) break;
			const c = source[i]!;
			if (c === "}" && stopAtTemplateBrace && stack.at(-1)?.kind === "templateExpr") return;
			if (c === "'" || c === '"') {
				scanString(c);
				pendingT = false;
				continue;
			}
			if (c === "`") {
				i++;
				scanTemplate();
				pendingT = false;
				continue;
			}
			if (c === "/" && regexAllowed()) {
				skipRegex();
				pendingT = false;
				continue;
			}
			if (/[A-Za-z_$]/.test(c)) {
				let j = i;
				while (j < n && /[A-Za-z0-9_$]/.test(source[j]!)) j++;
				const word = source.slice(i, j);
				i = j;
				let k = i;
				while (k < n && /\s/.test(source[k]!)) k++;
				pendingT = word === "t" && source[k] === "(" && previous?.text !== ".";
				previous = { kind: "id", text: word };
				continue;
			}
			if (/[0-9]/.test(c)) {
				while (i < n && /[0-9A-Za-z_.]/.test(source[i]!)) i++;
				previous = { kind: "value", text: "num" };
				pendingT = false;
				continue;
			}
			if (c === "(") {
				stack.push({ kind: "paren", isT: pendingT, arg: 0 });
				pendingT = false;
				i++;
				previous = { kind: "punct", text: "(" };
				continue;
			}
			if (c === ")") {
				if (stack.at(-1)?.kind === "paren") stack.pop();
				pendingT = false;
				i++;
				previous = { kind: "punct", text: ")" };
				continue;
			}
			if (c === "[") {
				stack.push({ kind: "bracket", isT: false, arg: 0 });
				pendingT = false;
				i++;
				previous = { kind: "punct", text: "[" };
				continue;
			}
			if (c === "]") {
				if (stack.at(-1)?.kind === "bracket") stack.pop();
				pendingT = false;
				i++;
				previous = { kind: "punct", text: "]" };
				continue;
			}
			if (c === "{") {
				stack.push({ kind: "brace", isT: false, arg: 0 });
				pendingT = false;
				i++;
				previous = { kind: "punct", text: "{" };
				continue;
			}
			if (c === "}") {
				if (stack.at(-1)?.kind === "brace") stack.pop();
				pendingT = false;
				i++;
				previous = { kind: "punct", text: "}" };
				continue;
			}
			if (c === ",") {
				const top = stack.at(-1);
				if (top && top.kind === "paren" && top.isT && top.arg === 0) top.arg = 1;
				pendingT = false;
				i++;
				previous = { kind: "punct", text: "," };
				continue;
			}
			if (c === ".") {
				pendingT = false;
				i++;
				previous = { kind: "punct", text: "." };
				continue;
			}
			pendingT = false;
			previous = { kind: "punct", text: c };
			i++;
		}
	}
	scanCode(false);
	return hits;
}

describe("source localization coverage", () => {
	test("no Chinese string literals remain outside t() first arguments in src", () => {
		const root = resolve(import.meta.dir, "..", "src");
		const files: string[] = [];
		const walk = (dir: string): void => {
			for (const name of readdirSync(dir)) {
				const path = join(dir, name);
				const st = statSync(path);
				if (st.isDirectory()) walk(path);
				else if (/\.(?:ts|ts\.tmpl|js\.tmpl)$/.test(name) && !name.endsWith(".d.ts")) files.push(path);
			}
		};
		walk(root);
		const failures: string[] = [];
		for (const file of files.sort()) {
			const relative = file.slice(root.length + 1).replaceAll("\\", "/");
			// Matching rules: Chinese synonym groups, regexes, and scope aliases are inputs, not UI text.
			if (relative === "core/text.ts") continue;
			for (const hit of findChineseStringsOutsideT(readFileSync(file, "utf8"))) {
				failures.push(`${relative}:${hit.line}: ${hit.text}`);
			}
		}
		expect(failures).toEqual([]);
	});
});
