#!/usr/bin/env bun
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { currentHookPrompt, readHookState, writeHookState } from "./core/hook-state.ts";
import {
	acceptManualEdits,
	buildBootSnapshot,
	bootRecord,
	getCluePaths,
	buildDreamPacket,
	buildDreamPlan,
	buildProactiveFlashback,
	buildReceiptData,
	buildSessionTrace,
	buildTurnNotice,
	buildWebExportBundle,
	collectDreamRuleHashes,
	detectInvoker,
	detectUnauthorizedChanges,
	ensureClueStorage,
	evaluateMemoryHealth,
	executeDreamPlan,
	formatAgyPreInvocation,
	formatAgySessionStart,
	formatClaudeHookOutput,
	formatDreamJson,
	formatMemoryList,
	formatMemorySearch,
	formatProjectBrief,
	formatSessionTrace,
	getMemoriesByIds,
	getProjectBrief,
	getReadOnlyGuardedFiles,
	getRecentMemoryCommits,
	inspectMemoriesFile,
	isMemoryKind,
	isWorkerRole,
	listMemoryChanges,
	listActiveMemories,
	loadClueConfig,
	lockFilesReadOnly,
	isIdGroups,
	markDreamDone,
	MEMORY_KIND_LABEL,
	migrateToUnifiedStore,
	noteHarnessSeen,
	recordSessionBoot,
	takeUserNotices,
	traceSessionKey,
	packMemoryBundle,
	readBriefStore,
	readMemories,
	redactSecrets,
	rememberMemory,
	renderReceiptText,
	resolveClueHome,
	resolveClueMode,
	resolveProjectIdentity,
	resolveProjectKey,
	resolveScope,
	restoreTruthFiles,
	searchMemories,
	unmatchedTerms,
	setMemoryArchived,
	setMemoryPinned,
	skippedBriefSlots,
	summarizeMemoryCounts,
	undoMemoryCommit,
	undoSessionCommits,
	unlockFilesWritable,
	unpackMemoryBundle,
	updateMemory,
	updateProjectBrief,
	unknownProjectScope,
	currentLanguage,
	setLanguage,
	t,
	writeConfigLanguage,
	type ClueMode,
	type MemoryBatchOperation,
	type MemoryKind,
} from "./core/index.ts";
import {
	commitHistoryReport,
	errorHistoryReport,
	fileHistoryReport,
	formatMemorySource,
	formatRecallHit,
	getRecallSources,
	identifyPrompt,
	listMemoryOrigins,
	indexRecallSessions,
	noteWorkerSession,
	recallIndexOptions,
	recallSessions,
	listMemoryQuotes,
	readMemorySource,
	showSessionWindow,
	type RecallHarness,
} from "./recall/index.ts";
import {
	ADAPTER_TARGETS,
	cleanupSharedSkillIfUnused,
	inspectHarnessAdapters,
	installCliSkillOnly,
	installCustomMcpAdapter,
	installHarnessAdapter,
	isIntegrationMode,
	uninstallCliSkillOnly,
	uninstallCustomMcpAdapter,
	uninstallHarnessAdapter,
	type InstallTarget,
	type IntegrationMode,
} from "./adapters/install.ts";
import { formatAdapterCapabilities } from "./adapters/status.ts";
import { readAdapterState } from "./adapters/state.ts";
import {
	discoverSetup,
	formatDiscoveryReport,
	formatSetupReport,
	runSetup,
	type SetupOptions,
} from "./core/setup.ts";
import packageJson from "../package.json" with { type: "json" };
import { runMcpStdioServer } from "./mcp/server.ts";

const VERSION = packageJson.version;

/** Capabilities other programs can check before calling newer commands. */
const FEATURES = ["changes", "source", "undo-commit", "if-updated-at", "retitle", "dream-if-updated-at", "merge", "dream-rules", "commit-history"] as const;

const PURE_BOOLEAN_FLAGS = new Set([
	"version",
	"help",
	"dry-run",
	"strict",
	"json",
	"all",
	"refresh",
	"no-refresh",
	"pinned",
	"force-pin",
	"clear",
	"clear-quote",
	"rebuild",
	"quiet",
	"all-projects",
	"full",
	"include-tools",
	"apply",
	"mark-done",
	"include-all-recall",
	"no-config",
	"import-config",
	"adapters",
	"with-boot",
	"strict-scope",
	"stdin",
	"yes",
	"discover",
	"type-stdio",
	"origins",
]);

function parseArgs(argv: string[]): { positionals: string[]; flags: Record<string, string | boolean> } {
	const positionals: string[] = [];
	const flags: Record<string, string | boolean> = {};
	for (let i = 0; i < argv.length; i++) {
		const tok = argv[i]!;
		if (tok === "--") {
			positionals.push(...argv.slice(i + 1));
			break;
		}
		if (tok.startsWith("--")) {
			const eq = tok.indexOf("=");
			if (eq > 2) {
				flags[tok.slice(2, eq)] = tok.slice(eq + 1);
			} else {
				const key = tok.slice(2);
				const next = argv[i + 1];
				if (PURE_BOOLEAN_FLAGS.has(key)) {
					if (next === "true" || next === "false") {
						flags[key] = next;
						i++;
					} else {
						flags[key] = true;
					}
				} else if (next !== undefined && !next.startsWith("--")) {
					flags[key] = next;
					i++;
				} else {
					flags[key] = true;
				}
			}
		} else {
			positionals.push(tok);
		}
	}
	return { positionals, flags };
}

async function readStdinText(timeoutMs = 5000, explicit = false): Promise<string> {
	const stdin = process.stdin;
	if (stdin.isTTY) {
		if (!explicit) return "";
		throw new Error(
			t(
				"已指定 --stdin，但当前标准输入是终端；请通过管道或文件重定向传入内容。",
				"--stdin was specified, but standard input is a terminal; pipe input or redirect a file.",
			),
		);
	}
	const { promise, resolve: resolvePromise, reject: rejectPromise } = Promise.withResolvers<string>();
	const chunks: Buffer[] = [];
	let settled = false;
	let timer: number | undefined;
	const cleanup = (stop: boolean): void => {
		clearTimeout(timer);
		stdin.removeListener("data", onData);
		stdin.removeListener("end", onEnd);
		stdin.removeListener("error", onError);
		if (stop) {
			stdin.pause();
			if (typeof stdin.unref === "function") stdin.unref();
		}
	};
	const settle = (fn: () => void, stop = false): void => {
		if (settled) return;
		settled = true;
		cleanup(stop);
		fn();
	};
	const onData = (chunk: string | Uint8Array): void => {
		chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk));
	};
	const onEnd = (): void => {
		settle(() => resolvePromise(Buffer.concat(chunks).toString("utf8").trim()));
	};
	const onError = (error: Error): void => {
		settle(() => rejectPromise(error), true);
	};
	timer = setTimeout(() => {
		settle(
			() =>
				rejectPromise(
					new Error(
						t(
							`读取 stdin 超时（${timeoutMs}ms）：未收到完整输入。`,
							`Timed out reading stdin (${timeoutMs}ms): did not receive complete input.`,
						),
					),
				),
			true,
		);
	}, timeoutMs);
	stdin.on("data", onData);
	stdin.on("end", onEnd);
	stdin.on("error", onError);
	stdin.resume();
	return await promise;
}

function createTtyPrompter(): { ask(question: string): Promise<string>; close(): void } {
	const stdin = process.stdin;
	let buffer = "";
	const lines: string[] = [];
	const waiters: Array<(line: string) => void> = [];
	let closed = false;
	const pushLine = (line: string): void => {
		const waiter = waiters.shift();
		if (waiter) waiter(line);
		else lines.push(line);
	};
	const flushLines = (): void => {
		let match = buffer.match(/\r?\n|\r/);
		while (match) {
			const index = match.index ?? 0;
			const line = buffer.slice(0, index);
			buffer = buffer.slice(index + match[0].length);
			pushLine(line);
			match = buffer.match(/\r?\n|\r/);
		}
	};
	const onData = (chunk: string | Uint8Array): void => {
		buffer += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
		flushLines();
	};
	const onEnd = (): void => {
		closed = true;
		if (buffer.length > 0) {
			pushLine(buffer);
			buffer = "";
		}
		while (waiters.length > 0) waiters.shift()!("");
	};
	stdin.on("data", onData);
	stdin.on("end", onEnd);
	stdin.resume();
	return {
		ask(question: string): Promise<string> {
			process.stdout.write(question);
			if (lines.length > 0) return Promise.resolve(lines.shift()!);
			if (closed) return Promise.resolve("");
			const { promise, resolve } = Promise.withResolvers<string>();
			waiters.push(resolve);
			return promise;
		},
		close(): void {
			stdin.removeListener("data", onData);
			stdin.removeListener("end", onEnd);
			stdin.pause();
			if (typeof stdin.unref === "function") stdin.unref();
		},
	};
}

function getFlagStr(flags: Record<string, string | boolean>, key: string): string | undefined {
	const v = flags[key];
	return typeof v === "string" ? v : undefined;
}

function getFlagBool(flags: Record<string, string | boolean>, key: string): boolean {
	return flags[key] === true || flags[key] === "true";
}

function scopeFlag(flags: Record<string, string | boolean>, projectKey: string | null): string | undefined {
	const raw = getFlagStr(flags, "scope");
	if (raw === undefined) return undefined;
	return resolveScope(raw, projectKey) ?? fail(unknownProjectScope());
}

function hasFlag(flags: Record<string, string | boolean>, key: string): boolean {
	return flags[key] !== undefined && flags[key] !== false;
}

function fail(message: string): never {
	console.error(message);
	process.exit(1);
}

/** Print a write result and exit non-zero on failure. With `--json`, failures are JSON on stdout too. */
function finishWrite(res: { ok: boolean; message: string }, json: boolean): void {
	if (!res.ok && !json) fail(res.message);
	console.log(json ? JSON.stringify(res, null, 2) : res.message);
	if (!res.ok) process.exitCode = 1;
}

function fullHelpText(): string {
	return `clue v${VERSION} — local-first, unified personal memory & cross-harness recall

Read:
  clue boot [--cwd <dir>] [--mode normal|core-only|clean] [--model <name>] [--refresh] [--format text|agy|claude|json] [--session <id>]
  clue status [--json]
  clue version [--json]   (JSON adds the memory directory and supported features)
  clue list [--kind all|preference|decision|pitfall] [--scope <key>] [--all] [--origins] [--json]
  clue get <id...> [--json]
  clue search "<term | synonym>" [--kind ...] [--scope <key>] [--path-hint <path>] [--limit n] [--all] [--json]
  clue trace [--session <id>] [--json]
  clue source <id> [--window 6] [--json]   (the conversation a memory was written in)
  clue changes [--limit 50] [--before <commit>] [--json]   (memory changes across all sessions)
  clue brief [--project <key>] [--json]
  clue recall "<query>" [--harness <name>] [--all-projects] [--since 30d] [--limit n] [--all]
  clue recall --file <path> [--harness <name>] [--all-projects] [--since 30d] [--limit n] [--json]   (sessions that modified a file, and why)
  clue recall --commit <commit> [--harness <name>] [--all-projects] [--since 30d] [--limit n] [--json]   (the session that made a commit, and why)
  clue recall --error "<error text>" [--harness <name>] [--all-projects] [--since 30d] [--limit n] [--json]
  clue show <id-prefix> [--around <seq>] [--window 4] [--full] [--include-tools]
  clue index [--harness <name>] [--rebuild] | clue sources
  clue dream --apply [--only 1,3 | --stdin] [--force-pin] [--json]   (stdin: {"operations":[...]}, each may carry ifUpdatedAt; {"type":"merge","ids":[1,2],"title":"...","body":"..."} combines entries)
  clue dream [--full] [--all-projects] [--mark-done [--leave "1,2;3,4"]] [--json] | clue export [--project <key>] | clue log [--limit n]
  clue pack [--out <file.cluepack.gz>] [--include-all-recall] [--no-config] [--json]   (--include-all-recall includes all conversations with their file changes, errors and commit records)
  clue unpack <file.cluepack.gz> [--dry-run] [--import-config] [--json]
  clue lang [zh|en]   (show or switch the interface language)

Write (direct commit to Git; conflict-free logical undo):
  clue remember --kind <preference|decision|pitfall> --title "..." --body "..." [--boundary "..."] [--paths "ui,*.tsx"] [--evidence "agy:id#seq"] [--quote "<user's words>"] [--scope <key>] [--tags "a,b"] [--pinned]
  clue update <id> [--title "..."] [--body "..."] [--boundary "..."] [--paths "..."] [--evidence "..."] [--kind ...] [--scope ...] [--tags "..."] [--quote "..." | --clear-quote] [--force-pin] [--if-updated-at <time>]
  clue forget <id> [--reason "..."] [--force-pin]   (archive)
  clue unarchive <id>
  clue pin <id> | clue unpin <id>
  clue brief [--project <key>] --goal "..." --checkpoint "..." [--clear]
  clue receipt [--session <id>] [--since 2h] [--json]
  clue undo [--session <id> | <commit>] [--json]   (undoing an undo brings the change back)

Server & Wiring:
  clue mcp [--home <dir>] [--cwd <dir>] [--profile full|compact]
  clue wrap | clue migrate | clue restore | clue accept "<reason>" | clue lock | clue unlock
  clue setup [--dry-run] [--json] [--strict] [--targets a,b] [--skip c,d] [--mode native|mcp|mcp-compact|cli] [--modes harness:mode,...] [--mcp-config <path>] [--discover] [--yes]
  clue digest [--out <path>] [--json]
  clue doctor [--adapters] [--json]
  clue install <${ADAPTER_TARGETS.join("|")}|--all> [--mode native|mcp|mcp-compact|cli] [--bin <path>] [--dry-run]
  clue install custom --mcp-config <path> [--root-key <key>] [--mode mcp|mcp-compact] [--type-stdio] [--bin <path>] [--dry-run]
  clue install cli [--dry-run]
  clue uninstall <${ADAPTER_TARGETS.join("|")}|custom|cli|--all> [--mcp-config <path>] [--root-key <key>] [--dry-run]
  clue hook <session-start|prompt> --harness <agy|claude|codex|hermes|opencode> [--with-boot]

Environment:
  CLUE_HOME    memory directory (default: ~/.clue)
  CLUE_ROLE    "worker" makes this process read-only
  CLUE_MODE    "normal" (default) | "core-only" | "clean" (blank-slate testing mode)
  CLUE_MODEL   optional current model name for flagship dream gating
  CLUE_MCP_TOOLS  "compact" exposes the 9-tool compact MCP profile (default: full)`;
}

function printHelp(command?: string): void {
	const target = command?.trim().toLowerCase() ?? "";
	const text = fullHelpText();
	if (!target) {
		console.log(text);
		return;
	}
	const lines = text.split("\n").filter(line => {
		if (!line.startsWith("  clue ")) return false;
		return line.split("|").some(part => {
			const words = part.trim().split(/\s+/);
			return words[0] === "clue" && words[1]?.toLowerCase() === target;
		});
	});
	console.log(lines.length > 0 ? lines.join("\n") : text);
}

async function runHookCommand(sub: string, flags: Record<string, string | boolean>): Promise<void> {
	const clean = resolveClueMode() === "clean";
	if (clean && sub !== "session-start" && !getFlagBool(flags, "with-boot")) {
		console.log("{}");
		return;
	}
	const harness = (getFlagStr(flags, "harness") ?? "agy").toLowerCase();
	let raw = "";
	try {
		raw = await readStdinText(2000);
	} catch {
		console.log("{}");
		return;
	}
	let payload: Record<string, unknown> = {};
	if (raw) {
		try {
			payload = JSON.parse(raw) as Record<string, unknown>;
		} catch {
			// empty payload
		}
	}

	const config = loadClueConfig(getFlagStr(flags, "home"));
	if (sub === "compact") {
		console.log(
			JSON.stringify({
				context: t(
					"若本段对话里有值得长期记住、尚未写入 clue 的结论（用户偏好、关键决定、踩坑根因、项目停点变化），在摘要末尾单列一节「待记忆线索」。",
					"If this conversation has lasting conclusions not yet saved in clue (preferences, decisions, root causes, checkpoint changes), add a separate \"Memory clues\" section at the end of the summary.",
				),
			}),
		);
		return;
	}
	const convId = String(payload.conversationId ?? payload.session_id ?? payload.sessionId ?? "");
	const scope = traceSessionKey(harness, convId);
	if (isWorkerRole()) noteWorkerSession(getCluePaths(config.home).recallDbPath, scope);
	if (clean) {
		if (scope && existsSync(config.home)) {
			const paths = getCluePaths(config.home);
			recordSessionBoot(paths, scope, bootRecord("", { mode: "clean", project: null, channel: "hook", revision: null }, [], []));
		}
		console.log("{}");
		return;
	}
	const paths = ensureClueStorage(config);
	noteHarnessSeen(paths, harness);
	const workspacePaths = Array.isArray(payload.workspacePaths) ? payload.workspacePaths : [];
	const cwd = String(payload.cwd ?? workspacePaths[0] ?? getFlagStr(flags, "cwd") ?? process.cwd()) || process.cwd();
	const rawModel =
		typeof payload.model === "string"
			? payload.model
			: typeof payload.modelName === "string"
				? payload.modelName
				: getFlagStr(flags, "model");

	if (sub === "session-start") {
		const snap = buildBootSnapshot(config, paths, cwd, { modelName: rawModel, channel: "hook" });
		if (scope) recordSessionBoot(paths, scope, snap.record);
		console.log(
			JSON.stringify(harness === "agy" ? formatAgySessionStart(snap) : formatClaudeHookOutput("SessionStart", snap.block || null)),
		);
		return;
	}

	if (sub !== "prompt") fail(`Unknown hook subcommand: ${sub}`);

	// AGY fires PreInvocation before every model call in a turn; only the first carries the user turn.
	if (harness === "agy" && typeof payload.invocationNum === "number" && payload.invocationNum > 1) {
		console.log("{}");
		return;
	}
	const extra = (payload.extra && typeof payload.extra === "object" ? payload.extra : {}) as Record<string, unknown>;
	const promptText = String(payload.lastUserInput ?? payload.prompt ?? payload.userPrompt ?? extra.user_message ?? "");

	const blocks: string[] = [];
	let userMessage: string | null = null;
	if (scope) {
		const startKey = `${paths.home}\0${scope}`;
		const st = readHookState<{ ts: string }>("start", startKey);
		if (!st?.ts) writeHookState("start", startKey, { ts: new Date().toISOString() });
		if (getFlagBool(flags, "with-boot") && !st?.ts) {
			const snap = buildBootSnapshot(config, paths, cwd, { modelName: rawModel, channel: "hook" });
			if (snap.block) {
				blocks.push(snap.block);
				recordSessionBoot(paths, scope, snap.record);
			}
		}
		const notices = st?.ts ? null : takeUserNotices(config, paths, { modelName: rawModel });
		if (notices && (harness === "claude" || harness === "codex")) userMessage = notices;
		// Other hosts have no hook field that reaches the user, so the model has to pass it on.
		else if (notices) {
			blocks.push(
				t(
					`【clue】请在本次回复末尾另起一行，原样告诉用户：\n${notices}`,
					`[clue] At the end of this reply, on a new line, tell the user verbatim:\n${notices}`,
				),
			);
		}
	}

	let duplicate = false;
	if (scope && promptText.trim()) {
		const turnAnchor = String(payload.turnId ?? payload.messageId ?? "");
		const fp = createHash("sha1").update(`${turnAnchor}:${promptText.trim()}`).digest("hex");
		const key = `${paths.home}\0${scope}`;
		if (harness === "agy" || harness === "hermes") duplicate = readHookState<{ fp: string }>("turn", key)?.fp === fp;
		if (!duplicate) {
			const digest = identifyPrompt(scope, promptText)?.digest;
			writeHookState("turn", key, { fp, digest, at: Date.now() });
		}
	}

	if (!duplicate) {
		const shown = new Set(scope ? (readHookState<{ keys: string[] }>("fb", scope)?.keys ?? []) : []);
		const notice = buildTurnNotice(config, paths, promptText, cwd, { sessionRef: scope || undefined });
		if (notice) {
			blocks.push(notice);
		} else if (config.autoRecall && promptText.trim()) {
			const fb = buildProactiveFlashback(
				config,
				paths,
				promptText,
				resolveProjectKey(cwd, config.workspaceRoots, config.projectAliases),
				shown,
				convId || undefined,
			);
			if (fb.notice) {
				blocks.push(fb.notice);
				if (scope) {
					for (const item of fb.items) shown.add(item.key);
					writeHookState("fb", scope, { keys: [...shown].slice(-64) });
				}
			}
		}
	}

	const combined = blocks.length > 0 ? blocks.join("\n\n") : null;
	if (harness === "agy") console.log(JSON.stringify(formatAgyPreInvocation(combined)));
	else if (harness === "hermes" || harness === "opencode") console.log(JSON.stringify(combined ? { context: combined } : {}));
	else console.log(JSON.stringify(formatClaudeHookOutput("UserPromptSubmit", combined, userMessage)));
}

function parseJsonOrNull(raw: string): Record<string, unknown> | null {
	if (!raw) return null;
	try {
		return JSON.parse(raw) as Record<string, unknown>;
	} catch (e) {
		fail(
			t(
				`stdin JSON 解析失败：${e instanceof Error ? e.message : String(e)}`,
				`Failed to parse stdin JSON: ${e instanceof Error ? e.message : String(e)}`,
			),
		);
	}
}

async function main(): Promise<void> {
	const { positionals, flags } = parseArgs(process.argv.slice(2));
	const cmd = positionals[0];
	loadClueConfig(getFlagStr(flags, "home"));

	if (cmd === "version" || cmd === "--version" || (!cmd && getFlagBool(flags, "version"))) {
		if (getFlagBool(flags, "json")) {
			const { home, memoriesPath } = getCluePaths(resolveClueHome(getFlagStr(flags, "home")));
			console.log(JSON.stringify({ version: VERSION, schemaVersion: 2, home, memoriesPath, features: FEATURES }, null, 2));
			return;
		}
		console.log(`clue ${VERSION}`);
		return;
	}
	const previewOnly = getFlagBool(flags, "dry-run") || (cmd === "setup" && getFlagBool(flags, "discover"));
	if (isWorkerRole() && ["setup", "install", "uninstall"].includes(cmd ?? "") && !previewOnly && !getFlagBool(flags, "help")) {
		fail(t("只读执行窗格不能修改工具接入配置。", "Read-only workers cannot change tool integration settings."));
	}
	if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h" || getFlagBool(flags, "help")) {
		const target =
			cmd === "help"
				? positionals[1]
				: getFlagBool(flags, "help") && cmd && cmd !== "--help" && cmd !== "-h"
					? cmd
					: undefined;
		printHelp(target);
		return;
	}
	if (cmd === "lang") {
		const requested = positionals[1]?.trim().toLowerCase();
		if (positionals.length > 2) fail(t("用法：clue lang [zh|en]", "Usage: clue lang [zh|en]"));
		if (requested === undefined) {
			console.log(currentLanguage());
			return;
		}
		if (requested !== "zh" && requested !== "en") {
			fail(t("用法：clue lang [zh|en]", "Usage: clue lang [zh|en]"));
		}
		if (isWorkerRole()) {
			fail(t("只读执行窗格不能修改界面语言。", "Read-only workers cannot change the interface language."));
		}
		const home = resolveClueHome(getFlagStr(flags, "home"));
		try {
			writeConfigLanguage(home, requested);
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			fail(t(`无法写入 clue.config.json：${detail}`, `Could not write clue.config.json: ${detail}`));
		}
		setLanguage(requested);
		console.log(t("界面语言已设为中文。请重启已打开的 AI 工具。", "Language set to English. Restart any open AI tools."));
		return;
	}
	if (cmd === "hook") {
		await runHookCommand(positionals[1] ?? "", flags);
		return;
	}
	if (cmd === "mcp") {
		const inv = detectInvoker();
		const rawProfile = (getFlagStr(flags, "profile") ?? process.env.CLUE_MCP_TOOLS ?? "").trim().toLowerCase() || "full";
		if (rawProfile !== "full" && rawProfile !== "compact") {
			fail("Usage: clue mcp [--home <dir>] [--cwd <dir>] [--profile full|compact]");
		}
		await runMcpStdioServer({
			version: VERSION,
			explicitHome: getFlagStr(flags, "home"),
			defaultCwd: getFlagStr(flags, "cwd") ?? process.cwd(),
			harness: inv.harness === "cli" ? "mcp" : inv.harness,
			session: inv.session,
			profile: rawProfile,
		});
		return;
	}
	if (cmd === "setup") {
		const parseTargetList = (key: "targets" | "skip"): InstallTarget[] | undefined => {
			const raw = getFlagStr(flags, key);
			if (!raw) return undefined;
			const parts = raw
				.split(",")
				.map(part => part.trim().toLowerCase())
				.filter(Boolean);
			if (parts.length === 0 || parts.some(part => !(ADAPTER_TARGETS as readonly string[]).includes(part))) {
				fail(
					t(
						`--${key} 必须是逗号分隔的目标列表：${ADAPTER_TARGETS.join(",")}`,
						`--${key} must be a comma-separated list of targets: ${ADAPTER_TARGETS.join(",")}`,
					),
				);
			}
			return parts as InstallTarget[];
		};
		const home = getFlagStr(flags, "home");
		const bin = getFlagStr(flags, "bin");
		const dryRun = getFlagBool(flags, "dry-run");
		const json = getFlagBool(flags, "json");
		const strict = getFlagBool(flags, "strict");
		const yes = getFlagBool(flags, "yes");
		const discover = getFlagBool(flags, "discover");
		const targets = parseTargetList("targets");
		const skip = [...(parseTargetList("skip") ?? [])];
		const modeRaw = getFlagStr(flags, "mode")?.trim().toLowerCase();
		if (modeRaw && !isIntegrationMode(modeRaw)) {
			fail(t("--mode 必须是 native|mcp|mcp-compact|cli", "--mode must be native|mcp|mcp-compact|cli"));
		}
		const mode = modeRaw && isIntegrationMode(modeRaw) ? modeRaw : undefined;
		const modesRaw = getFlagStr(flags, "modes");
		let modes: Partial<Record<InstallTarget, IntegrationMode>> | undefined;
		if (modesRaw !== undefined) {
			const parsed: Partial<Record<InstallTarget, IntegrationMode>> = {};
			const tokens = modesRaw
				.split(",")
				.map(token => token.trim())
				.filter(Boolean);
			if (tokens.length === 0) {
				fail(
					t(
						"--modes 不能为空，格式例如 claude:mcp,cursor:mcp-compact",
						"--modes cannot be empty; format example: claude:mcp,cursor:mcp-compact",
					),
				);
			}
			for (const token of tokens) {
				const sep = token.indexOf(":");
				if (sep <= 0 || sep === token.length - 1) {
					fail(
						t(
							"--modes 格式应为 harness:mode，例如 claude:mcp,cursor:mcp-compact",
							"--modes entries must use harness:mode, for example claude:mcp,cursor:mcp-compact",
						),
					);
				}
				const harness = token.slice(0, sep).trim().toLowerCase();
				const modeToken = token.slice(sep + 1).trim().toLowerCase();
				if (!(ADAPTER_TARGETS as readonly string[]).includes(harness)) {
					fail(t(`--modes 中的工具不存在：${harness}`, `Unknown tool in --modes: ${harness}`));
				}
				if (modeToken === "skip") {
					if (!skip.includes(harness as InstallTarget)) skip.push(harness as InstallTarget);
					continue;
				}
				if (!isIntegrationMode(modeToken)) {
					fail(
						t(
							`--modes 中的模式无效：${modeToken}（可选 native|mcp|mcp-compact|cli|skip）`,
							`Invalid mode in --modes: ${modeToken} (options: native|mcp|mcp-compact|cli|skip)`,
						),
					);
				}
				parsed[harness as InstallTarget] = modeToken;
			}
			modes = parsed;
		}
		const mcpConfig = getFlagStr(flags, "mcp-config");
		const explicitWrite = yes || targets !== undefined || mode !== undefined || modes !== undefined || mcpConfig !== undefined;
		const tty = process.stdin.isTTY === true && process.stdout.isTTY === true;
		const interactive =
			tty &&
			!yes &&
			!discover &&
			!dryRun &&
			!json &&
			!strict &&
			targets === undefined &&
			mode === undefined &&
			modes === undefined &&
			mcpConfig === undefined;
		const setupBase = { home, bin, strict };

		if (interactive) {
			const discovery = discoverSetup({ home });
			if (!discovery.preflight.ok) {
				for (const error of discovery.preflight.errors) console.error(`❌ ${error}`);
				process.exit(1);
			}
			const prompter = createTtyPrompter();
			try {
				console.log(formatDiscoveryReport(discovery));
				console.log("");
				console.log(
					t(
						"[1 / 回车] 一键按推荐安装（直接配置以上全部工具）",
						"[1 / Enter] Install with recommended settings (configure all detected tools)",
					),
				);
				console.log(
					t(
						"[2] 逐个选择接入方式或跳过（native / mcp / mcp-compact / cli / skip）",
						"[2] Choose an integration mode or skip for each tool (native / mcp / mcp-compact / cli / skip)",
					),
				);
				console.log(t("[3] 添加自定义 MCP 配置文件路径", "[3] Add a custom MCP config file path"));
				console.log(t("[4] 取消（不修改任何文件）", "[4] Cancel (change nothing)"));
				let choice = "";
				for (let attempt = 0; attempt < 10; attempt++) {
					choice = (
						await prompter.ask(t("请选择 [1/2/3/4]（回车默认 1）: ", "Choose [1/2/3/4] (Enter for 1): "))
					).trim();
					if (choice === "" || choice === "1" || choice === "2" || choice === "3" || choice === "4") break;
					console.log(t("请输入 1、2、3 或 4（直接回车按推荐安装）。", "Enter 1, 2, 3, or 4 (press Enter to install with recommended settings)."));
				}
				if (choice === "" || choice === "1") {
					const report = runSetup({ ...setupBase, skip });
					console.log(formatSetupReport(report));
					if (!report.ok) process.exit(1);
					return;
				}
				if (choice === "4") {
					console.log(t("已取消，未修改任何文件。", "Cancelled; no files were changed."));
					return;
				}
				if (choice === "3") {
					const configPath = (
						await prompter.ask(
							t(
								"请输入自定义 MCP 配置文件路径（留空取消）: ",
								"Enter the custom MCP config file path (leave empty to cancel): ",
							),
						)
					).trim();
					if (!configPath) {
						console.log(t("已取消，未修改任何文件。", "Cancelled; no files were changed."));
						return;
					}
					const report = runSetup({ ...setupBase, targets: [], skip, mcpConfig: configPath });
					console.log(formatSetupReport(report));
					if (!report.ok) process.exit(1);
					return;
				}
				if (choice !== "2") {
					console.log(t("选择无效，已取消，未修改任何文件。", "Invalid choice; cancelled; no files were changed."));
					return;
				}
				const selectedModes: Partial<Record<InstallTarget, IntegrationMode>> = {};
				const selectedSkips = [...skip];
				for (const adapter of discovery.adapters) {
					let selected: IntegrationMode | "skip" | null = null;
					for (let attempt = 0; attempt < 10; attempt++) {
						const raw = (
							await prompter.ask(
								t(
									`${adapter.harness} 接入方式 [${adapter.supportedModes.join("/")}]（回车默认 ${adapter.recommendedMode}，输入 skip 跳过）: `,
									`${adapter.harness} integration mode [${adapter.supportedModes.join("/")}] (Enter for ${adapter.recommendedMode}, type skip to skip): `,
								),
							)
						)
							.trim()
							.toLowerCase();
						const value = raw === "" ? adapter.recommendedMode : raw;
						if (value === "skip") {
							selected = "skip";
							break;
						}
						if (isIntegrationMode(value) && adapter.supportedModes.includes(value)) {
							selected = value;
							break;
						}
						console.log(
							t(
								`输入无效，请输入 ${adapter.supportedModes.join("、")} 或 skip。`,
								`Invalid input; enter ${adapter.supportedModes.join(", ")} or skip.`,
							),
						);
					}
					if (selected === "skip") selectedSkips.push(adapter.harness);
					else selectedModes[adapter.harness] = selected ?? adapter.recommendedMode;
				}
				const report = runSetup({ ...setupBase, skip: selectedSkips, modes: selectedModes });
				console.log(formatSetupReport(report));
				if (!report.ok) process.exit(1);
				return;
			} finally {
				prompter.close();
			}
		}

		if (discover) {
			const discovery = discoverSetup({ home });
			if (json) console.log(JSON.stringify(discovery, null, 2));
			else console.log(formatDiscoveryReport(discovery));
			return;
		}
		if (!dryRun && !explicitWrite) {
			const discovery = discoverSetup({ home });
			if (json) {
				console.log(JSON.stringify({ ...discovery, actionRequired: true, discovery }, null, 2));
			} else {
				console.log(formatDiscoveryReport(discovery));
			}
			return;
		}
		const customOnly = mcpConfig !== undefined && !yes && targets === undefined && modes === undefined;
		const options: SetupOptions = {
			home,
			bin,
			dryRun,
			strict,
			targets: targets ?? (customOnly ? [] : undefined),
			skip,
			...(mode ? { mode } : {}),
			...(modes ? { modes } : {}),
			...(mcpConfig !== undefined ? { mcpConfig } : {}),
		};
		const report = runSetup(options);
		if (json) console.log(JSON.stringify(report, null, 2));
		else console.log(formatSetupReport(report));
		if (!report.ok) process.exit(1);
		return;
	}
	if (cmd === "install") {
		const dryRun = getFlagBool(flags, "dry-run");
		const sub = positionals[1]?.toLowerCase();
		if (sub === "custom") {
			const configPath = getFlagStr(flags, "mcp-config");
			if (!configPath) {
				fail("Usage: clue install custom --mcp-config <path> [--root-key <key>] [--mode mcp|mcp-compact] [--type-stdio] [--bin <path>] [--dry-run]");
			}
			const modeRaw = getFlagStr(flags, "mode")?.toLowerCase();
			if (modeRaw && modeRaw !== "mcp" && modeRaw !== "mcp-compact") {
				fail(
					t(
						"clue install custom 的 --mode 只支持 mcp 或 mcp-compact。",
						"clue install custom --mode supports only mcp or mcp-compact.",
					),
				);
			}
			const mode = modeRaw === "mcp" || modeRaw === "mcp-compact" ? modeRaw : undefined;
			const res = installCustomMcpAdapter({
				configPath,
				rootKey: getFlagStr(flags, "root-key"),
				mode,
				includeType: getFlagBool(flags, "type-stdio"),
				clueBin: getFlagStr(flags, "bin"),
				clueHome: getFlagStr(flags, "home"),
				dryRun,
			});
			console.log(`${dryRun ? "[DRY-RUN] " : ""}${res.ok ? "✅" : "⚠️"} custom ${res.configPath}:`);
			for (const c of res.changes) console.log(`  - ${c}`);
			for (const n of res.notes) console.log(`  ${n.replaceAll("\n", "\n  ")}`);
			if (!res.ok) process.exit(1);
			return;
		}
		if (sub === "cli") {
			const res = installCliSkillOnly({
				clueHome: getFlagStr(flags, "home"),
				dryRun,
			});
			console.log(`${dryRun ? "[DRY-RUN] " : ""}${res.ok ? "✅" : "⚠️"} cli:`);
			for (const c of res.changes) console.log(`  - ${c}`);
			for (const n of res.notes) console.log(`  ${n.replaceAll("\n", "\n  ")}`);
			if (!res.ok) process.exit(1);
			return;
		}
		const all = getFlagBool(flags, "all") || sub === "all";
		const modeRaw = getFlagStr(flags, "mode")?.toLowerCase();
		if (modeRaw && !isIntegrationMode(modeRaw)) {
			fail(t("--mode 必须是 native|mcp|mcp-compact|cli", "--mode must be native|mcp|mcp-compact|cli"));
		}
		const mode = modeRaw as IntegrationMode | undefined;
		const targets: InstallTarget[] = all
			? inspectHarnessAdapters()
					.filter(a => a.detected)
					.map(a => a.harness)
			: [sub as InstallTarget];
		if (targets.some(t => !ADAPTER_TARGETS.includes(t))) {
			fail(
				`Usage: clue install <${ADAPTER_TARGETS.join("|")}|custom|cli|--all> [--mode native|mcp|mcp-compact|cli] [--bin <path>] [--dry-run]`,
			);
		}
		let failedSingle = false;
		for (const target of targets) {
			const res = installHarnessAdapter({
				target,
				clueBin: getFlagStr(flags, "bin"),
				clueHome: getFlagStr(flags, "home"),
				dryRun,
				mode,
			});
			console.log(`${dryRun ? "[DRY-RUN] " : ""}${res.ok ? "✅" : "⚠️"} ${res.target}:`);
			for (const c of res.changes) console.log(`  - ${c}`);
			for (const n of res.notes) console.log(`  ${n.replaceAll("\n", "\n  ")}`);
			if (!res.ok && !all) failedSingle = true;
		}
		if (targets.length === 0) console.log(t("没有检测到已安装的 harness。", "No installed harnesses were detected."));
		if (failedSingle) process.exit(1);
		return;
	}
	if (cmd === "uninstall") {
		const rawTarget = positionals[1]?.toLowerCase();
		const dryRun = getFlagBool(flags, "dry-run");
		const clueHome = resolveClueHome(getFlagStr(flags, "home"));
		if (rawTarget === "custom") {
			const configPath = getFlagStr(flags, "mcp-config");
			if (!configPath) {
				fail("Usage: clue uninstall custom --mcp-config <path> [--root-key <key>] [--dry-run]");
			}
			const res = uninstallCustomMcpAdapter({
				configPath,
				rootKey: getFlagStr(flags, "root-key"),
				clueHome,
				dryRun,
			});
			console.log(`${dryRun ? "[DRY-RUN] " : ""}${res.ok ? "✅" : "⚠️"} custom ${res.configPath}:`);
			for (const c of res.changes) console.log(`  - ${c}`);
			for (const n of res.notes) console.log(`  ${n.replaceAll("\n", "\n  ")}`);
			if (!res.ok) process.exit(1);
			return;
		}
		if (rawTarget === "cli") {
			const res = uninstallCliSkillOnly({ clueHome, dryRun });
			console.log(`${dryRun ? "[DRY-RUN] " : ""}${res.ok ? "✅" : "⚠️"} cli:`);
			for (const c of res.changes) console.log(`  - ${c}`);
			for (const n of res.notes) console.log(`  ${n.replaceAll("\n", "\n  ")}`);
			if (!res.ok) process.exit(1);
			return;
		}
		const all = getFlagBool(flags, "all") || rawTarget === "all";
		if (!all) {
			if (!rawTarget || !(ADAPTER_TARGETS as readonly string[]).includes(rawTarget)) {
				fail(
					`Usage: clue uninstall <${ADAPTER_TARGETS.join("|")}|custom|cli|--all> [--mcp-config <path>] [--root-key <key>] [--dry-run]`,
				);
			}
			const res = uninstallHarnessAdapter({ target: rawTarget as InstallTarget, dryRun, clueHome });
			console.log(`${dryRun ? "[DRY-RUN] " : ""}${res.ok ? "✅" : "⚠️"} ${res.target}:`);
			for (const c of res.changes) console.log(`  - ${c}`);
			for (const n of res.notes) console.log(`  ${n.replaceAll("\n", "\n  ")}`);
			if (!res.ok) process.exit(1);
			return;
		}

		const stateBefore = readAdapterState(clueHome);
		let failed = false;
		let printed = false;
		const printUninstall = (label: string, res: { ok: boolean; changes: string[]; notes: string[] }): void => {
			printed = true;
			console.log(`${dryRun ? "[DRY-RUN] " : ""}${res.ok ? "✅" : "⚠️"} ${label}:`);
			for (const c of res.changes) console.log(`  - ${c}`);
			for (const n of res.notes) console.log(`  ${n.replaceAll("\n", "\n  ")}`);
			if (!res.ok) failed = true;
		};
		for (const target of ADAPTER_TARGETS) {
			const res = uninstallHarnessAdapter({ target, dryRun, clueHome, skipSharedSkillCleanup: true });
			if (res.changes.length === 0 && res.notes.length === 0) continue;
			printUninstall(res.target, res);
		}
		for (const rec of stateBefore.customMcp) {
			const res = uninstallCustomMcpAdapter({
				configPath: rec.path,
				rootKey: rec.rootKey,
				clueHome,
				dryRun,
				skipSharedSkillCleanup: true,
			});
			if (res.changes.length === 0 && res.notes.length === 0) continue;
			printUninstall(`custom ${res.configPath}`, res);
		}
		if (stateBefore.cliSkillEnabled === true) {
			const res = uninstallCliSkillOnly({ clueHome, dryRun, skipSharedSkillCleanup: true });
			if (res.changes.length > 0 || res.notes.length > 0) printUninstall("cli", res);
		}
		const cleanup = cleanupSharedSkillIfUnused(
			dryRun
				? {
						clueHome,
						dryRun,
						state: { ...stateBefore, cliSkillEnabled: false, customMcp: [] },
						stateReliable: true,
						excludeAllAdapters: true,
					}
				: { clueHome, dryRun },
		);
		if (cleanup.changes.length > 0 || cleanup.notes.length > 0) {
			printUninstall("shared-skill", cleanup);
		}
		if (!printed) console.log(t("没有发现已接入的 harness。", "No connected harnesses were found."));
		if (failed) process.exit(1);
		return;
	}

	if (isWorkerRole() && (
		["lock", "unlock", "migrate", "pack", "digest"].includes(cmd) ||
		(cmd === "dream" && getFlagBool(flags, "mark-done"))
	)) {
		fail(t("只读执行窗格不能执行该写入操作。", "Read-only workers cannot perform this write operation."));
	}

	const config = loadClueConfig(getFlagStr(flags, "home"));
	const paths = ensureClueStorage(config);
	const cwd = getFlagStr(flags, "cwd") ?? process.cwd();
	const identity = resolveProjectIdentity(cwd, config.workspaceRoots, config.projectAliases, config.worktreeSuffixes);
	const projectKey = getFlagStr(flags, "project")?.trim().toLowerCase() || identity.projectKey;
	const invoker = detectInvoker();
	const json = getFlagBool(flags, "json");

	switch (cmd) {
		case "boot": {
			const mode = getFlagStr(flags, "mode") ? resolveClueMode(getFlagStr(flags, "mode")) : undefined;
			const snap = buildBootSnapshot(config, paths, cwd, {
				refreshRecall: getFlagBool(flags, "refresh"),
				mode: mode as ClueMode | undefined,
				modelName: getFlagStr(flags, "model"),
			});
			const session = traceSessionKey(invoker.harness, getFlagStr(flags, "session"));
			if (session) recordSessionBoot(paths, session, snap.record);
			const fmt = (getFlagStr(flags, "format") ?? "text").toLowerCase();
			if (fmt === "agy") console.log(JSON.stringify(formatAgySessionStart(snap)));
			else if (fmt === "claude") console.log(JSON.stringify(formatClaudeHookOutput("SessionStart", snap.block || null)));
			else if (fmt === "json") console.log(JSON.stringify(snap, null, 2));
			else if (snap.block) console.log(snap.block);
			return;
		}

		case "status": {
			const health = evaluateMemoryHealth(config, paths, { projectKey, cwd: projectKey === identity.projectKey ? cwd : undefined });
			const tampering = detectUnauthorizedChanges(paths.home);
			const brief = getProjectBrief(paths.briefsPath, projectKey, projectKey === identity.projectKey ? { config, cwd } : undefined);
			const commits = getRecentMemoryCommits(paths.home, 5);
			if (json) {
				console.log(
					JSON.stringify(
						{
							schemaVersion: 2,
							home: paths.home,
							projectKey,
							remoteKey: identity.remoteKey,
							brief,
							health,
							tampering,
							commits,
						},
						null,
						2,
					),
				);
				return;
			}
			const m = health.metrics;
			console.log(
				[
					t(`clue 记忆状态（${paths.home}）`, `clue memory status (${paths.home})`),
					...(tampering.dirty
						? [
								t(
									`⚠️ 有绕过 clue 的改动：${tampering.files.join(", ")}（clue restore / clue accept）`,
									`⚠️ Changes made outside clue: ${tampering.files.join(", ")} (clue restore / clue accept)`,
								),
							]
						: []),
					t(
						`- 当前项目 (${projectKey ?? "global"})：${brief ? `更新于 ${brief.updated_at.slice(0, 16)}` : "暂无现状卡"}`,
						`- Current project (${projectKey ?? "global"}): ${brief ? `updated ${brief.updated_at.slice(0, 16)}` : "no project brief yet"}`,
					),
					...(brief ? formatProjectBrief(brief).split("\n").map(l => `  ${l}`) : []),
					t(
						`- 活跃记忆：${m.totalActive} 条（偏好 ${m.byKind.preference} · 决定 ${m.byKind.decision} · 踩坑 ${m.byKind.pitfall} · 置顶 ${m.pinned} · 归档 ${m.archived}）`,
						`- Active memories: ${m.totalActive} (preferences ${m.byKind.preference} · decisions ${m.byKind.decision} · pitfalls ${m.byKind.pitfall} · pinned ${m.pinned} · archived ${m.archived})`,
					),
					t(
						`- 查阅权重计数（含旧记录）：${m.totalHits} | 健康：${health.status === "healthy" ? "健康" : health.reasons.join("；")}`,
						`- Retrieval count (including older records): ${m.totalHits} | Health: ${health.status === "healthy" ? "healthy" : health.reasons.join("; ")}`,
					),
					t("- 最近提交：", "- Recent commits:"),
					...(commits.length > 0 ? commits.map(c => `  ${c}`) : [t("  (暂无)", "  (none)")]),
				].join("\n"),
			);
			return;
		}

		case "list": {
			const kindRaw = (getFlagStr(flags, "kind") ?? getFlagStr(flags, "type") ?? "all").toLowerCase();
			const kind = kindRaw === "all" || isMemoryKind(kindRaw) ? kindRaw : "all";
			const scope = scopeFlag(flags, projectKey) ?? null;
			const items = listActiveMemories(paths, { scope, kind, includeArchived: getFlagBool(flags, "all") });
			if (json) {
				const origins = getFlagBool(flags, "origins") ? listMemoryOrigins(paths) : null;
				console.log(
					JSON.stringify(
						{
							schemaVersion: 2,
							projectKey,
							remoteKey: identity.remoteKey,
							briefs: readBriefStore(paths.briefsPath),
							memories: origins ? items.map(m => ({ ...m, origin: origins.get(m.id) ?? null })) : items,
						},
						null,
						2,
					),
				);
				return;
			}
			console.log(formatMemoryList(items, listMemoryQuotes(paths)));
			return;
		}

		case "get": {
			const ids = positionals
				.slice(1)
				.map(s => Number.parseInt(s.replace(/^#/, ""), 10))
				.filter(n => Number.isInteger(n) && n > 0);
			if (ids.length === 0) fail(t("用法：clue get <id...>", "Usage: clue get <id...>"));
			const items = getMemoriesByIds(paths, ids, true, traceSessionKey(invoker.harness, invoker.session));
			const quotes = listMemoryQuotes(paths);
			if (json) {
				console.log(
					JSON.stringify(
						{ schemaVersion: 2, memories: items.map(m => ({ ...m, quote: quotes.get(m.id) ?? null })) },
						null,
						2,
					),
				);
				return;
			}
			console.log(
				items.length > 0
					? formatMemoryList(items, quotes)
					: t("未找到对应编号的记忆。", "No memory found for those IDs."),
			);
			return;
		}

		case "search": {
			const query = positionals.slice(1).join(" ").trim();
			const kindRaw = (getFlagStr(flags, "kind") ?? getFlagStr(flags, "type") ?? "all").toLowerCase();
			const kind = kindRaw === "all" || isMemoryKind(kindRaw) ? kindRaw : "all";
			const scope = scopeFlag(flags, projectKey) ?? projectKey;
			const limRaw = Number.parseInt(getFlagStr(flags, "limit") ?? "8", 10);
			const items = searchMemories(paths, {
				query,
				kind,
				scope,
				strictScope: getFlagBool(flags, "strict-scope"),
				pathHint: getFlagStr(flags, "path-hint"),
				limit: Number.isFinite(limRaw) ? limRaw : 8,
				includeArchived: getFlagBool(flags, "all"),
				recordUsage: Boolean(query),
				session: traceSessionKey(invoker.harness, invoker.session),
				synonyms: config.synonyms,
			});
			const unmatched = unmatchedTerms(query, items, config.synonyms);
			const quotes = listMemoryQuotes(paths);
			if (json) {
				console.log(
					JSON.stringify(
						{
							schemaVersion: 2,
							query,
							scope,
							memories: items.map(m => ({ ...m, quote: quotes.get(m.id) ?? null })),
							unmatched,
						},
						null,
						2,
					),
				);
				return;
			}
			console.log(formatMemorySearch(items, quotes, unmatched));
			return;
		}

		case "trace": {
			const trace = buildSessionTrace(config, paths, {
				project: projectKey,
				session: getFlagStr(flags, "session") ?? traceSessionKey(invoker.harness, invoker.session),
			});
			console.log(json ? JSON.stringify(trace, null, 2) : formatSessionTrace(trace));
			return;
		}

		case "source": {
			const id = Number.parseInt((positionals[1] ?? "").replace(/^#/, ""), 10);
			if (!Number.isInteger(id) || id <= 0) fail(t("用法：clue source <id> [--window 6] [--json]", "Usage: clue source <id> [--window 6] [--json]"));
			if (!getFlagBool(flags, "no-refresh")) {
				const { warnings } = indexRecallSessions(paths.recallDbPath, recallIndexOptions(config, paths));
				for (const w of warnings) console.error(`⚠️ ${w}`);
			}
			const windowFlag = Number.parseInt(getFlagStr(flags, "window") ?? "", 10);
			const source = readMemorySource(paths, id, { window: Number.isFinite(windowFlag) ? windowFlag : undefined });
			console.log(json ? JSON.stringify(source, null, 2) : formatMemorySource(source));
			return;
		}

		case "changes": {
			const limit = Number.parseInt(getFlagStr(flags, "limit") ?? "", 10);
			const changes = listMemoryChanges(paths, {
				limit: Number.isFinite(limit) ? limit : undefined,
				before: getFlagStr(flags, "before")?.trim(),
			});
			if (json) {
				console.log(JSON.stringify({ schemaVersion: 2, changes }, null, 2));
				return;
			}
			const lines = changes.map(ch =>
				[
					ch.commit.slice(0, 7), ch.date.slice(0, 16).replace("T", " "), ch.action, ch.ids.map(i => `#${i}`).join(" "),
					`[${ch.scope}]`, ch.title, ch.reverted ? t("（已撤回）", "(reverted)") : "",
				].filter(Boolean).join(" "),
			);
			console.log(lines.length > 0 ? lines.join("\n") : t("暂无记忆变更。", "No memory changes."));
			return;
		}

		case "remember": {
			const explicitStdin = getFlagBool(flags, "stdin");
			const hasInlineContent = ["kind", "title", "body"].some(key => flags[key] !== undefined);
			const bodyObj =
				(explicitStdin || !hasInlineContent
					? parseJsonOrNull(await readStdinText(5000, explicitStdin))
					: null) ?? {};
			const kindRaw = (getFlagStr(flags, "kind") ?? String(bodyObj.kind ?? "")).toLowerCase();
			if (!isMemoryKind(kindRaw)) {
				fail(
					t(
						"用法：clue remember --kind <preference|decision|pitfall> --title \"...\" --body \"...\"（或通过 stdin 传 JSON）",
						"Usage: clue remember --kind <preference|decision|pitfall> --title \"...\" --body \"...\" (or pass JSON on stdin)",
					),
				);
			}
			const res = rememberMemory(
				config,
				paths,
				{
					kind: kindRaw as MemoryKind,
					title: getFlagStr(flags, "title") ?? String(bodyObj.title ?? ""),
					body: getFlagStr(flags, "body") ?? String(bodyObj.body ?? ""),
					boundary: getFlagStr(flags, "boundary") ?? (typeof bodyObj.boundary === "string" ? bodyObj.boundary : undefined),
					paths: getFlagStr(flags, "paths") ?? (bodyObj.paths as string[] | string | undefined),
					evidence: getFlagStr(flags, "evidence") ?? (typeof bodyObj.evidence === "string" ? bodyObj.evidence : undefined),
					scope: getFlagStr(flags, "scope") ?? (typeof bodyObj.scope === "string" ? bodyObj.scope : undefined),
					tags: getFlagStr(flags, "tags") ?? (bodyObj.tags as string[] | string | undefined),
					aliases: getFlagStr(flags, "aliases") ?? (bodyObj.aliases as string[] | string | undefined),
					expiresAt: getFlagStr(flags, "expires-at") ?? (typeof bodyObj.expires_at === "string" ? bodyObj.expires_at : typeof bodyObj.expiresAt === "string" ? bodyObj.expiresAt : undefined),
					pinned: hasFlag(flags, "pinned") ? getFlagBool(flags, "pinned") : bodyObj.pinned === true,
					source: getFlagStr(flags, "source") ?? (typeof bodyObj.source === "string" ? bodyObj.source : undefined),
					quote: getFlagStr(flags, "quote") ?? (typeof bodyObj.quote === "string" ? bodyObj.quote : undefined),
				},
				{ defaultScope: projectKey, invoker, cwd: projectKey === identity.projectKey ? cwd : undefined },
			);
			finishWrite(res, json);
			return;
		}

		case "update": {
			const explicitStdin = getFlagBool(flags, "stdin");
			const editFlags = [
				"title",
				"body",
				"boundary",
				"paths",
				"evidence",
				"kind",
				"scope",
				"tags",
				"aliases",
				"expires-at",
				"pinned",
				"source",
				"quote",
				"clear-quote",
			];
			const hasInlineEdit = editFlags.some(key => flags[key] !== undefined);
			const bodyObj =
				(explicitStdin || !hasInlineEdit
					? parseJsonOrNull(await readStdinText(5000, explicitStdin))
					: null) ?? {};
			const id = Number.parseInt((positionals[1] ?? String(bodyObj.id ?? "")).replace(/^#/, ""), 10);
			if (!Number.isInteger(id) || id <= 0) {
				fail(
					t(
						"用法：clue update <id> [--title ...] [--body ...] [--kind ...] [--scope ...]",
						"Usage: clue update <id> [--title ...] [--body ...] [--kind ...] [--scope ...]",
					),
				);
			}
			const kindRaw = (getFlagStr(flags, "kind") ?? (typeof bodyObj.kind === "string" ? bodyObj.kind : "")).toLowerCase();
			const res = updateMemory(
				config,
				paths,
				{
					id,
					title: getFlagStr(flags, "title") ?? (typeof bodyObj.title === "string" ? bodyObj.title : undefined),
					body: getFlagStr(flags, "body") ?? (typeof bodyObj.body === "string" ? bodyObj.body : undefined),
					boundary: getFlagStr(flags, "boundary") ?? (typeof bodyObj.boundary === "string" ? bodyObj.boundary : undefined),
					paths: getFlagStr(flags, "paths") ?? (bodyObj.paths as string[] | string | undefined),
					evidence: getFlagStr(flags, "evidence") ?? (typeof bodyObj.evidence === "string" ? bodyObj.evidence : undefined),
					kind: kindRaw && isMemoryKind(kindRaw) ? kindRaw : undefined,
					scope: getFlagStr(flags, "scope") ?? (typeof bodyObj.scope === "string" ? bodyObj.scope : undefined),
					tags: getFlagStr(flags, "tags") ?? (bodyObj.tags as string[] | string | undefined),
					aliases: getFlagStr(flags, "aliases") ?? (bodyObj.aliases as string[] | string | undefined),
					expiresAt: getFlagStr(flags, "expires-at") ?? (typeof bodyObj.expires_at === "string" ? bodyObj.expires_at : typeof bodyObj.expiresAt === "string" ? bodyObj.expiresAt : undefined),
					pinned: hasFlag(flags, "pinned")
						? getFlagBool(flags, "pinned")
						: typeof bodyObj.pinned === "boolean"
							? bodyObj.pinned
							: undefined,
					source: getFlagStr(flags, "source") ?? (typeof bodyObj.source === "string" ? bodyObj.source : undefined),
					quote: getFlagStr(flags, "quote") ?? (typeof bodyObj.quote === "string" ? bodyObj.quote : undefined),
					clearQuote: getFlagBool(flags, "clear-quote") || bodyObj.clearQuote === true,
					forcePin: getFlagBool(flags, "force-pin") || bodyObj.forcePin === true,
					ifUpdatedAt: getFlagStr(flags, "if-updated-at"),
				},
				{ defaultScope: projectKey, invoker },
			);
			finishWrite(res, json);
			return;
		}

		case "forget":
		case "unarchive": {
			const id = Number.parseInt((positionals[1] ?? "").replace(/^#/, ""), 10);
			if (!Number.isInteger(id) || id <= 0) fail(t(`用法：clue ${cmd} <id>`, `Usage: clue ${cmd} <id>`));
			const supRaw = getFlagStr(flags, "superseded-by");
			const supersededBy = supRaw ? Number.parseInt(supRaw.replace(/^#/, ""), 10) : undefined;
			if (supRaw && (!Number.isInteger(supersededBy) || (supersededBy ?? 0) <= 0)) {
				fail(
					t(
						"`--superseded-by` 必须是有效的正整数记忆编号。",
						"`--superseded-by` must be a valid positive memory ID.",
					),
				);
			}
			const res = setMemoryArchived(config, paths, id, cmd === "forget", {
				invoker,
				forcePin: getFlagBool(flags, "force-pin"),
				reason: getFlagStr(flags, "reason"),
				supersededBy,
				ifUpdatedAt: getFlagStr(flags, "if-updated-at"),
			});
			finishWrite(res, json);
			return;
		}

		case "pin":
		case "unpin": {
			const id = Number.parseInt((positionals[1] ?? "").replace(/^#/, ""), 10);
			if (!Number.isInteger(id) || id <= 0) fail(t(`用法：clue ${cmd} <id>`, `Usage: clue ${cmd} <id>`));
			const res = setMemoryPinned(config, paths, id, cmd === "pin", { invoker, ifUpdatedAt: getFlagStr(flags, "if-updated-at") });
			finishWrite(res, json);
			return;
		}

		case "brief": {
			const explicitStdin = getFlagBool(flags, "stdin");
			const stdinObj = explicitStdin ? parseJsonOrNull(await readStdinText(5000, true)) : null;
			const hasWrite =
				stdinObj !== null || hasFlag(flags, "goal") || hasFlag(flags, "checkpoint") || getFlagBool(flags, "clear");
			if (!hasWrite) {
				const store = readBriefStore(paths.briefsPath);
				if (json) {
					console.log(JSON.stringify({ schemaVersion: 2, projectKey, brief: projectKey ? store[projectKey] ?? null : null, briefs: store }, null, 2));
					return;
				}
				if (projectKey && store[projectKey]) {
					console.log(
						t(
							`=== [${projectKey}] 现状卡 (${store[projectKey]!.updated_at.slice(0, 16)}) ===\n${formatProjectBrief(store[projectKey]!)}`,
							`=== [${projectKey}] Project brief (${store[projectKey]!.updated_at.slice(0, 16)}) ===\n${formatProjectBrief(store[projectKey]!)}`,
						),
					);
					return;
				}
				const keys = Object.keys(store).sort();
				if (keys.length === 0) {
					console.log(t("暂无项目现状卡。", "No project briefs yet."));
					return;
				}
				console.log(keys.map(k => `[${k}] (${store[k]!.updated_at.slice(0, 10)})\n${formatProjectBrief(store[k]!)}`).join("\n\n"));
				return;
			}
			const res = updateProjectBrief(
				config,
				paths,
				{
					project: getFlagStr(flags, "project") ?? (typeof stdinObj?.project === "string" ? stdinObj.project : undefined),
					goal: getFlagStr(flags, "goal") ?? (typeof stdinObj?.goal === "string" ? stdinObj.goal : undefined),
					checkpoint:
						getFlagStr(flags, "checkpoint") ?? (typeof stdinObj?.checkpoint === "string" ? stdinObj.checkpoint : undefined),
					clear: getFlagBool(flags, "clear") || stdinObj?.clear === true,
				},
				{ defaultProject: projectKey, skipSlots: skippedBriefSlots(config, cwd), invoker },
			);
			if (!res.ok) fail(res.message);
			console.log(json ? JSON.stringify(res, null, 2) : res.message);
			return;
		}

		case "receipt": {
			const data = buildReceiptData(paths, {
				project: projectKey,
				session: getFlagStr(flags, "session") ?? (invoker.session || undefined),
				sinceSha: getFlagStr(flags, "since-sha"),
				since: getFlagStr(flags, "since"),
			});
			console.log(json ? JSON.stringify(data, null, 2) : renderReceiptText(data));
			return;
		}

		case "wrap": {
			const notice = buildTurnNotice(config, paths, t("收尾", "wrap up"), cwd, {});
			console.log(
				notice ??
					(isWorkerRole()
						? t("只读执行窗格不执行收尾。", "Read-only workers do not run wrap-up.")
						: t("（无收尾内容）", "(no wrap-up content)")),
			);
			return;
		}

		case "digest": {
			const mode = resolveClueMode();
			const pinned = mode === "clean" ? [] : listActiveMemories(paths, { scope: "global" }).filter(memory => memory.pinned);
			const lines = [
				"# clue CORE.md",
				"<!-- Generated by `clue digest` as an explicit, read-only summary. Do not edit by hand; the real source is the clue memory store. -->",
				"",
				t("## 使用指引", "## Usage"),
				t(
					"- 用 `memory_get <id>` / `clue get <id>` 按编号读取完整记忆正文。",
					"- Use `memory_get <id>` / `clue get <id>` to read a full memory by ID.",
				),
				t(
					"- 用 `memory_search` / `clue search` 搜索偏好、决定与踩坑。",
					"- Use `memory_search` / `clue search` to search preferences, decisions, and pitfalls.",
				),
				t(
					"- 用 `memory_recall` / `clue recall` 检索跨工具历史原话。",
					"- Use `memory_recall` / `clue recall` to search past conversations across tools.",
				),
				t(
					"- 写入或更新记忆请使用 clue 工具；本文件仅是按需导出的只读摘要。",
					"- Use clue tools to write or update memories; this file is a read-only summary exported on demand.",
				),
				"",
				t("## 全局置顶核心记忆", "## Global pinned core memories"),
			];
			if (mode === "clean") {
				lines.push(t("（CLUE_MODE=clean：未包含任何记忆内容。）", "(CLUE_MODE=clean: no memory content included.)"));
			} else if (pinned.length === 0) {
				lines.push(t("（暂无全局置顶记忆。）", "(No global pinned memories yet.)"));
			} else {
				for (const memory of pinned) {
					const boundary = memory.boundary
						? t(`（适用：${memory.boundary}）`, ` (applies to: ${memory.boundary})`)
						: "";
					lines.push(`- [#${memory.id}] ${memory.body}${boundary}`);
				}
			}
			const content = `${redactSecrets(lines.join("\n"))}\n`;
			const outPath = getFlagStr(flags, "out") ?? join(paths.home, "CORE.md");
			mkdirSync(dirname(outPath), { recursive: true });
			writeFileSync(outPath, content, "utf8");
			if (json) {
				console.log(JSON.stringify({ ok: true, path: outPath, mode, memoryCount: pinned.length, content }, null, 2));
			} else {
				const cleanNote = mode === "clean" ? t("，clean 模式未包含记忆", ", clean mode included no memories") : "";
				console.log(
					t(
						`✅ 已生成 clue 摘要 -> ${outPath}（${pinned.length} 条全局置顶记忆${cleanNote}）`,
						`✅ Generated clue digest -> ${outPath} (${pinned.length} global pinned ${pinned.length === 1 ? "memory" : "memories"}${cleanNote})`,
					),
				);
			}
			return;
		}

		case "migrate": {
			const rep = migrateToUnifiedStore(paths, config.readOnlyGuard);
			if (!rep.migrated) {
				console.log(t("当前已经是 v0.9 统一结构（memories.jsonl），无需迁移。", "Already on the v0.9 unified structure (memories.jsonl); no migration needed."));
				return;
			}
			console.log(
				t(
					`✅ 迁移完成：${rep.memoriesCreated} 条记忆 -> memories.jsonl，${rep.briefsCreated} 张项目现状卡 -> briefs.json${rep.commit ? ` (${rep.commit})` : ""}${rep.draftsBackedUp ? "；原未确认草稿已备份至 drafts.v08.bak.jsonl" : ""}。`,
					`✅ Migration complete: ${rep.memoriesCreated} ${rep.memoriesCreated === 1 ? "memory" : "memories"} -> memories.jsonl, ${rep.briefsCreated} project ${rep.briefsCreated === 1 ? "brief" : "briefs"} -> briefs.json${rep.commit ? ` (${rep.commit})` : ""}${rep.draftsBackedUp ? "; previous unconfirmed drafts backed up to drafts.v08.bak.jsonl" : ""}.`,
				),
			);
			return;
		}

		case "index": {
			const summary = indexRecallSessions(paths.recallDbPath, {
				harness: getFlagStr(flags, "harness")?.toLowerCase() as RecallHarness | undefined,
				rebuild: getFlagBool(flags, "rebuild"),
				backfill: true,
				...recallIndexOptions(config, paths),
			});
			if (json) {
				console.log(JSON.stringify(summary, null, 2));
				return;
			}
			if (!getFlagBool(flags, "quiet")) {
				console.log(
					t(
						`✅ clue 索引完成（${summary.elapsedMs}ms）：扫描 ${summary.scannedFiles} 项，更新 ${summary.indexedSessions} 会话（${summary.indexedMessages} 条消息），跳过未变更 ${summary.skippedUnchanged} 项。`,
						`✅ clue index complete (${summary.elapsedMs}ms): scanned ${summary.scannedFiles} items, updated ${summary.indexedSessions} ${summary.indexedSessions === 1 ? "session" : "sessions"} (${summary.indexedMessages} ${summary.indexedMessages === 1 ? "message" : "messages"}), skipped ${summary.skippedUnchanged} unchanged.`,
					),
				);
				for (const [h, st] of Object.entries(summary.byHarness)) console.log(`  - ${h}: ${st.sessions} sessions, ${st.messages} messages`);
				for (const w of summary.warnings) console.error(`⚠️ ${w}`);
			}
			return;
		}

		case "sources": {
			const rows = getRecallSources(paths.recallDbPath);
			if (json) {
				console.log(JSON.stringify({ recallDbPath: paths.recallDbPath, sources: rows }, null, 2));
				return;
			}
			if (rows.length === 0) {
				console.log(t("尚未建立会话索引，请先运行 `clue index`。", "No session index yet; run `clue index` first."));
				return;
			}
			console.log(t(`📚 clue 跨 Harness 原始会话索引（${paths.recallDbPath}）：`, `📚 clue cross-harness conversation index (${paths.recallDbPath}):`));
			for (const r of rows) {
				console.log(
					t(
						`  - ${r.harness.padEnd(9)} ${String(r.sessions).padStart(5)} sessions | ${String(r.messages).padStart(7)} msgs | 最新: ${r.latestUpdated.slice(0, 19)}`,
						`  - ${r.harness.padEnd(9)} ${String(r.sessions).padStart(5)} sessions | ${String(r.messages).padStart(7)} msgs | latest: ${r.latestUpdated.slice(0, 19)}`,
					),
				);
			}
			return;
		}

		case "recall": {
			const harnessFlag = getFlagStr(flags, "harness")?.toLowerCase() as RecallHarness | undefined;
			const errorQuery = getFlagStr(flags, "error")?.trim();
			const commitPresent = hasFlag(flags, "commit");
			const commitQuery = getFlagStr(flags, "commit")?.trim();
			const filePresent = hasFlag(flags, "file");
			const fileQuery = getFlagStr(flags, "file")?.trim();
			if (errorQuery && commitPresent) {
				fail(
					t(
						"用法：clue recall --error <报错原文> 与 --commit 不能同时使用",
						"Usage: clue recall --error <error text> and --commit cannot be used together",
					),
				);
			}
			if (hasFlag(flags, "error") && (!errorQuery || positionals.length > 1)) {
				fail(t('用法：clue recall --error "<报错原文>"', 'Usage: clue recall --error "<error text>"'));
			}
			if (commitPresent && (!commitQuery || errorQuery || fileQuery || positionals.length > 1)) {
				fail(t("用法：clue recall --commit <提交号>", "Usage: clue recall --commit <commit>"));
			}
			if (filePresent && (!fileQuery || errorQuery || commitPresent || positionals.length > 1)) {
				fail(t("用法：clue recall --file <文件路径>", "Usage: clue recall --file <file path>"));
			}
			if (!getFlagBool(flags, "no-refresh")) {
				const { warnings } = indexRecallSessions(paths.recallDbPath, { ...recallIndexOptions(config, paths), harness: harnessFlag });
				for (const w of warnings) console.error(`⚠️ ${w}`);
			}
			const query = positionals.slice(1).join(" ").trim();
			const limRaw = Number.parseInt(getFlagStr(flags, "limit") ?? "8", 10);
			const roleFlag = getFlagStr(flags, "role")?.toLowerCase();
			const allProjects = getFlagBool(flags, "all-projects");
			const scope = {
				project: projectKey, harness: harnessFlag, allProjects, includeNoise: getFlagBool(flags, "all"),
				since: getFlagStr(flags, "since"), until: getFlagStr(flags, "until"),
				limit: hasFlag(flags, "limit") && Number.isFinite(limRaw) ? limRaw : undefined,
			};
			if (errorQuery) {
				console.log(errorHistoryReport(paths.recallDbPath, errorQuery, scope, json));
				return;
			}
			const { dispatchedMarkers } = config.recall;
			const currentSession = traceSessionKey(invoker.harness, invoker.session) || undefined;
			if (commitQuery) {
				console.log(commitHistoryReport(paths.recallDbPath, commitQuery, cwd, { ...scope, dispatchedMarkers, currentSession }, json));
				return;
			}
			if (fileQuery) {
				console.log(fileHistoryReport(paths.recallDbPath, fileQuery, cwd, { ...scope, dispatchedMarkers, currentSession }, json));
				return;
			}
			const hits = recallSessions(paths.recallDbPath, {
				query,
				currentPrompt: currentHookPrompt(paths.home, invoker.harness, invoker.session),
				harness: harnessFlag,
				project: getFlagStr(flags, "project")?.trim().toLowerCase() ?? projectKey,
				allProjects,
				role: roleFlag === "user" || roleFlag === "assistant" ? roleFlag : undefined,
				since: getFlagStr(flags, "since"),
				until: getFlagStr(flags, "until"),
				limit: Math.max(1, Math.min(30, Number.isFinite(limRaw) ? limRaw : 8)),
				includeNoise: getFlagBool(flags, "all"),
				synonyms: config.synonyms,
				currentSession,
				dispatchedMarkers,
			});
			if (json) {
				console.log(JSON.stringify({ query, count: hits.length, hits }, null, 2));
				return;
			}
			if (hits.length === 0) {
				console.log(
					t(
						`未检索到匹配 "${query}" 的历史原始对话（可换近义词重试，或检查 \`clue sources\`）。`,
						`No past conversation matches "${query}" (try synonyms, or check \`clue sources\`).`,
					),
				);
				return;
			}
			console.log(
				t(
					`🔎 clue 历史会话召回（命中 ${hits.length} 条；可用 \`clue show <id> --around <seq>\` 展开前后文）：\n`,
					`🔎 clue conversation recall (${hits.length} ${hits.length === 1 ? "match" : "matches"}; expand context with \`clue show <id> --around <seq>\`):\n`,
				),
			);
			for (const h of hits) console.log(`${formatRecallHit(h)}\n`);
			return;
		}

		case "show": {
			const idPrefix = positionals[1]?.trim() ?? "";
			if (!idPrefix) {
				fail(
					t(
						"用法：clue show <session-id-prefix> [--around <seq>] [--window 4] [--all-projects] [--full] [--include-tools]",
						"Usage: clue show <session-id-prefix> [--around <seq>] [--window 4] [--all-projects] [--full] [--include-tools]",
					),
				);
			}
			if (!getFlagBool(flags, "no-refresh")) {
				indexRecallSessions(paths.recallDbPath, {
					...recallIndexOptions(config, paths),
				});
			}
			const num = (k: string) => (getFlagStr(flags, k) ? Number.parseInt(getFlagStr(flags, k)!, 10) : undefined);
			const res = showSessionWindow(paths.recallDbPath, {
				idPrefix,
				project: getFlagStr(flags, "project")?.trim().toLowerCase() ?? projectKey,
				allProjects: getFlagBool(flags, "all-projects"),
				around: num("around"),
				window: num("window"),
				offset: num("offset"),
				limit: num("limit"),
				full: getFlagBool(flags, "full"),
				includeTools: getFlagBool(flags, "include-tools"),
			});
			if (!res.ok) fail(res.message);
			console.log(json ? JSON.stringify({ session: res.session, messages: res.messages, tools: res.tools }, null, 2) : res.message);
			return;
		}

		case "dream": {
			const dreamSession = traceSessionKey(invoker.harness, invoker.session) || undefined;
			const workspace = {
				projectKey,
				cwd: projectKey === identity.projectKey ? cwd : undefined,
				allProjects: getFlagBool(flags, "all-projects"),
				session: dreamSession,
			};
			if (getFlagBool(flags, "apply")) {
				const explicitStdin = getFlagBool(flags, "stdin");
				const stdinObj = explicitStdin ? parseJsonOrNull(await readStdinText(5000, true)) : null;
				const onlyRaw = getFlagStr(flags, "only");
				const indices = onlyRaw
					? onlyRaw
							.split(",")
							.map(s => Number.parseInt(s.trim(), 10))
							.filter(n => Number.isInteger(n) && n > 0)
					: undefined;
				// Without these checks a malformed selection would fall through to applying the whole plan.
				if (hasFlag(flags, "only") && !indices?.length) {
					fail(t("用法：clue dream --apply --only 1,3", "Usage: clue dream --apply --only 1,3"));
				}
				const operations = Array.isArray(stdinObj?.operations) ? (stdinObj.operations as MemoryBatchOperation[]) : undefined;
				if (explicitStdin && !operations) {
					fail(
						t(
							'`--stdin` 需要 JSON：{"operations":[{"type":"retitle","id":12,"title":"..."}]}',
							'`--stdin` needs JSON: {"operations":[{"type":"retitle","id":12,"title":"..."}]}',
						),
					);
				}
				const res = executeDreamPlan(config, paths, {
					invoker,
					indices,
					operations,
					markDone: getFlagBool(flags, "mark-done"),
					forcePin: getFlagBool(flags, "force-pin"),
					cwd: workspace.cwd,
					projectKey: workspace.projectKey,
				});
				finishWrite(res, json);
				return;
			}
			if (getFlagBool(flags, "mark-done")) {
				const leave = (getFlagStr(flags, "leave") ?? "").split(";").filter(g => g.trim()).map(g => g.split(",").map(s => Number(s.trim())));
				if (hasFlag(flags, "leave") && (leave.length === 0 || !isIdGroups(leave))) {
					fail(
						t(
							'用法：clue dream --mark-done --leave "12,34;56,78"',
							'Usage: clue dream --mark-done --leave "12,34;56,78"',
						),
					);
				}
				const ruleHashes = collectDreamRuleHashes(config, paths, workspace);
				const meta = markDreamDone(paths, getFlagStr(flags, "summary"), leave, { ruleHashes, session: dreamSession });
				console.log(
					t(
						`已记录本次记忆体检完成时间：${meta.lastDreamAt}`,
						`Recorded the memory review completion time: ${meta.lastDreamAt}`,
					),
				);
				return;
			}
			if (json) {
				console.log(formatDreamJson(buildDreamPlan(config, paths, { full: getFlagBool(flags, "full"), ...workspace })));
				return;
			}
			console.log(buildDreamPacket(config, paths, { full: getFlagBool(flags, "full"), ...workspace }));
			return;
		}

		case "export": {
			const bundle = buildWebExportBundle(config, paths, projectKey);
			console.log(json ? JSON.stringify(bundle, null, 2) : bundle.text);
			return;
		}

		case "pack": {
			const res = packMemoryBundle(config, paths, {
				outputPath: getFlagStr(flags, "out") ?? positionals[1],
				includeAllRecall: getFlagBool(flags, "include-all-recall"),
				includeConfig: !getFlagBool(flags, "no-config"),
				cwd,
			});
			if (!res.ok) fail(res.message);
			console.log(json ? JSON.stringify(res, null, 2) : res.message);
			return;
		}

		case "unpack": {
			const file = positionals[1]?.trim() ?? getFlagStr(flags, "file") ?? "";
			if (!file) {
				fail(
					t(
						"用法：clue unpack <file.cluepack.gz> [--dry-run] [--import-config]",
						"Usage: clue unpack <file.cluepack.gz> [--dry-run] [--import-config]",
					),
				);
			}
			const res = unpackMemoryBundle(config, paths, file, {
				invoker,
				dryRun: getFlagBool(flags, "dry-run"),
				importConfig: getFlagBool(flags, "import-config"),
			});
			if (!res.ok) fail(res.message);
			console.log(json ? JSON.stringify(res, null, 2) : res.message);
			return;
		}

		case "log": {
			const lim = Number.parseInt(getFlagStr(flags, "limit") ?? "10", 10);
			const commits = getRecentMemoryCommits(paths.home, Number.isFinite(lim) ? lim : 10);
			console.log(commits.length > 0 ? commits.join("\n") : t("(暂无 Git 提交记录)", "(no Git commit records yet)"));
			return;
		}

		case "undo": {
			if (isWorkerRole()) fail(t("只读执行窗格不能撤回记忆。", "Read-only workers cannot undo memories."));
			const opts = { guardedFiles: getReadOnlyGuardedFiles(paths), restoreReadOnly: config.readOnlyGuard };
			if (hasFlag(flags, "session")) {
				const sid = getFlagStr(flags, "session") ?? invoker.session;
				finishWrite(undoSessionCommits(paths.home, sid, opts), json);
				return;
			}
			const targetSha = positionals[1]?.trim();
			finishWrite(undoMemoryCommit(paths.home, { targetSha, ...opts }), json);
			return;
		}

		case "restore": {
			if (isWorkerRole()) fail(t("只读执行窗格不能修改记忆。", "Read-only workers cannot modify memories."));
			const res = restoreTruthFiles(paths.home, config.readOnlyGuard);
			if (!res.ok) fail(res.message);
			console.log(res.message);
			return;
		}

		case "accept": {
			if (isWorkerRole()) fail(t("只读执行窗格不能修改记忆。", "Read-only workers cannot modify memories."));
			const res = acceptManualEdits(paths.home, positionals.slice(1).join(" "), config.readOnlyGuard);
			if (!res.ok) fail(res.message);
			console.log(res.message);
			return;
		}

		case "unlock": {
			const unlocked = unlockFilesWritable(getReadOnlyGuardedFiles(paths));
			console.log(
				t(
					`🔓 已解锁 ${unlocked.length} 个记忆文件。手改完后运行 \`clue accept "<原因>"\` 提交，或 \`clue restore\` 放弃。`,
					`🔓 Unlocked ${unlocked.length} memory ${unlocked.length === 1 ? "file" : "files"}. After editing, run \`clue accept "<reason>"\` to commit or \`clue restore\` to discard.`,
				),
			);
			return;
		}

		case "lock": {
			const locked = lockFilesReadOnly(getReadOnlyGuardedFiles(paths));
			console.log(
				t(
					`🔒 已把 ${locked.length} 个记忆文件设为只读。`,
					`🔒 Set ${locked.length} memory ${locked.length === 1 ? "file" : "files"} to read-only.`,
				),
			);
			return;
		}

		case "doctor": {
			const checks: Array<{ name: string; ok: boolean; detail: string }> = [];
			checks.push({ name: "CLUE_HOME", ok: existsSync(paths.home), detail: paths.home });
			checks.push({ name: "Git repo", ok: existsSync(join(paths.home, ".git")), detail: join(paths.home, ".git") });
			const tampering = detectUnauthorizedChanges(paths.home);
			checks.push({
				name: "Integrity",
				ok: !tampering.dirty,
				detail: tampering.dirty ? `edited outside clue: ${tampering.files.join(", ")}` : "clean",
			});
			const inspected = inspectMemoriesFile(paths);
			const counts = summarizeMemoryCounts(inspected.rows);
			checks.push({
				name: "memories.jsonl",
				ok: inspected.corruptLines.length === 0,
				detail: `${counts.totalActive} active (${MEMORY_KIND_LABEL.preference} ${counts.byKind.preference} · ${MEMORY_KIND_LABEL.decision} ${counts.byKind.decision} · ${MEMORY_KIND_LABEL.pitfall} ${counts.byKind.pitfall}, ${counts.archived} archived)${inspected.corruptLines.length > 0 ? `, corrupt lines: ${inspected.corruptLines.join(", ")}` : ""}`,
			});
			const briefs = Object.keys(readBriefStore(paths.briefsPath)).length;
			checks.push({ name: "briefs.json", ok: true, detail: `${briefs} project briefs` });

			const adapters = getFlagBool(flags, "adapters") ? inspectHarnessAdapters() : undefined;
			if (json) {
				console.log(JSON.stringify({ ok: checks.every(c => c.ok), checks, ...(adapters ? { adapters } : {}) }, null, 2));
			} else {
				for (const c of checks) console.log(`${c.ok ? "✅" : "❌"} ${c.name}: ${c.detail}`);
				if (adapters) {
					console.log(t("\n🔌 Harness 接入：", "\n🔌 Harness integrations:"));
					for (const a of adapters) {
						const icon = !a.detected ? "⚪" : a.wired && !a.warnings.includes("codex-hook-untrusted") ? "✅" : "⚠️";
						const caps = a.detected ? `  [${formatAdapterCapabilities(a.capabilities)}]` : "";
						console.log(`  ${icon} ${a.harness.padEnd(15)} ${a.detail}${caps}`);
					}
				}
			}
			if (!checks.every(c => c.ok)) process.exit(1);
			return;
		}

		default:
			fail(
				t(
					`未知命令：${cmd}。运行 \`clue help\` 查看用法。`,
					`Unknown command: ${cmd}. Run \`clue help\` for usage.`,
				),
			);
	}
}

main().catch(err => {
	console.error(err instanceof Error ? err.message : String(err));
	process.exit(1);
});
