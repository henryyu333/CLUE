import { fileURLToPath } from "node:url";
import { currentHookPrompt } from "../core/hook-state.ts";
import {
	bootRecord,
	formatDreamJson,
	formatCoreLine,
	getHeadSha,
	recordSessionBoot,
	traceSessionKey,
	buildDreamPacket,
	buildDreamPlan,
	buildReceiptData,
	buildSessionTrace,
	collectDreamRuleHashes,
	ensureClueStorage,
	evaluateMemoryHealth,
	executeDreamPlan,
	formatMemoryList,
	formatMemorySearch,
	formatProjectBrief,
	formatSessionTrace,
	getMemoriesByIds,
	getProjectBrief,
	getReadOnlyGuardedFiles,
	isHarnessInternalDir,
	isMemoryKind,
	isWorkerRole,
	loadClueConfig,
	isIdGroups,
	markDreamDone,
	packMemoryBundle,
	partitionBootMemories,
	redactSecrets,
	rememberMemory,
	renderReceiptText,
	resolveClueMode,
	resolveProjectIdentity,
	resolveScope,
	searchMemories,
	t,
	unmatchedTerms,
	setMemoryArchived,
	skippedBriefSlots,
	undoMemoryCommit,
	undoSessionCommits,
	unpackMemoryBundle,
	updateMemory,
	updateProjectBrief,
	unknownProjectScope,
	type ClueConfig,
	type CluePaths,
	type MemoryBatchOperation,
	type MemoryKind,
} from "../core/index.ts";
import { answerRecall, listMemoryQuotes, showCurrentSession } from "../recall/index.ts";

export interface McpRuntimeContext {
	version: string;
	explicitHome?: string;
	defaultCwd?: string;
	harness?: string;
	session?: string;
	profile?: "full" | "compact";
	bootChannel?: "hook" | "mcp";
	rootCwd?: string;
}

interface JsonRpcRequest {
	jsonrpc?: string;
	id?: string | number | null;
	method?: string;
	params?: Record<string, unknown>;
	result?: unknown;
	error?: { code?: number; message?: string; data?: unknown };
}

interface JsonRpcResponse {
	jsonrpc: "2.0";
	id: string | number | null;
	result?: unknown;
	error?: { code: number; message: string; data?: unknown };
}

interface McpToolDef {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
	_meta?: Record<string, unknown>;
	annotations?: {
		title?: string;
		readOnlyHint?: boolean;
		destructiveHint?: boolean;
		idempotentHint?: boolean;
		openWorldHint?: boolean;
	};
}

const READ_ONLY_ANNOTATIONS = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const WRITE_ANNOTATIONS = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const HOT_TOOL_META = { alwaysLoaded: true, "anthropic/alwaysLoad": true };
const COMPACT_TOOL_NAMES: Record<string, true> = {
	memory_get: true,
	memory_search: true,
	memory_recall: true,
	memory_show: true,
	memory_remember: true,
	memory_update: true,
	memory_forget: true,
	memory_brief: true,
	memory_undo: true,
};
const COMPACT_WORKER_TOOL_NAMES: Record<string, true> = {
	memory_get: true,
	memory_search: true,
	memory_recall: true,
	memory_show: true,
};

function listTools(worker: boolean, profile: "full" | "compact" = "full"): McpToolDef[] {
	const readTools: McpToolDef[] = [
		{
			name: "memory_get",
			description: "Fetch full body, applicability boundary, and transcript evidence for one or more memory IDs seen in the boot index.",
			_meta: HOT_TOOL_META,
			annotations: READ_ONLY_ANNOTATIONS,
			inputSchema: {
				type: "object",
				properties: {
					ids: {
						type: "array",
						items: { type: "number" },
						description: "Memory IDs to expand, e.g. [12, 32]",
					},
					session: { type: "string", description: "Optional explicit session ID for trace logging" },
				},
				required: ["ids"],
			},
		},
		{
			name: "memory_search",
			description:
				"Search personal memories (preferences, decisions, pitfalls). Separate synonyms with | to search multiple phrasings at once.",
			_meta: HOT_TOOL_META,
			annotations: READ_ONLY_ANNOTATIONS,
			inputSchema: {
				type: "object",
				properties: {
					query: { type: "string", description: 'Keywords or synonyms separated by |, e.g. "build error | compilation"' },
					kind: { type: "string", enum: ["all", "preference", "decision", "pitfall"] },
					scope: { type: "string", description: 'Filter scope ("global" or a project key)' },
					strictScope: { type: "boolean" },
					pathHint: { type: "string", description: "Optional current file/module path hint to boost path-scoped memories" },
					cwd: { type: "string", description: "Working directory to infer current project scope" },
					limit: { type: "number", description: "Max results (1-20, default 8)" },
					includeArchived: { type: "boolean", description: "Include archived memories" },
					session: { type: "string", description: "Optional explicit session ID for trace logging" },
				},
			},
		},
		{
			name: "memory_context",
			description: "Return current project identity, project brief, pinned core memories, and memory store stats.",
			annotations: READ_ONLY_ANNOTATIONS,
			inputSchema: {
				type: "object",
				properties: {
					cwd: { type: "string", description: "Working directory to resolve project identity" },
					project: { type: "string", description: "Explicit project key override" },
				},
			},
		},
		{
			name: "memory_trace",
			description:
				"Inspect recorded boot visibility and size, search matches and targeted reads. Missing snapshots are unknown, not inferred from current memory.",
			annotations: READ_ONLY_ANNOTATIONS,
			inputSchema: {
				type: "object",
				properties: {
					cwd: { type: "string" },
					project: { type: "string" },
					session: { type: "string" },
					format: { type: "string", enum: ["text", "json"], description: 'Output format: "text" (default) or "json"' },
				},
			},
		},
		{
			name: "memory_recall",
			description:
				"Search verbatim past conversations across all installed AI harnesses, or pass `file` to list the sessions that modified a file and the requests behind each change, or pass commit to find the conversation behind a Git commit. Defaults to current project + global for privacy; pass allProjects=true only when cross-project recall is explicitly needed.",
			_meta: HOT_TOOL_META,
			annotations: READ_ONLY_ANNOTATIONS,
			inputSchema: {
				type: "object",
				properties: {
					query: { type: "string", description: "Search query in past conversations (fast indexed search for both CJK and English)" },
					file: { type: "string", description: "Instead of query: file path (absolute or relative to cwd) whose past edits to look up" },
					commit: { type: "string", description: "Instead of query: commit SHA, tag, or ref to find the session that made it" },
					errorHistory: { type: "boolean", description: "Only on explicit request: look up recorded commands and reruns following this error instead of chat text." },
					harness: {
						type: "string",
						description:
							"Optional harness filter, e.g. claude, codex, cursor, zed, goose, gemini, cline, roo, agy, omp, pi, opencode, hermes",
					},
					project: { type: "string", description: "Optional project key filter" },
					allProjects: { type: "boolean", description: "Set true to search across other unrelated projects (default false)" },
					cwd: { type: "string" },
					since: { type: "string", description: 'Time window, e.g. "2d", "30d", or ISO date' },
					until: { type: "string" },
					limit: { type: "number", description: "Max results (1-30, default 8)" },
					includeNoise: { type: "boolean" },
				},
			},
		},
		{
			name: "memory_show",
			description:
				"Read verbatim messages around a sequence number from a recalled conversation. Enforces the current project fence unless allProjects=true.",
			_meta: HOT_TOOL_META,
			annotations: READ_ONLY_ANNOTATIONS,
			inputSchema: {
				type: "object",
				properties: {
					sessionId: { type: "string", description: "Session ID or unique prefix from memory_recall or memory evidence" },
					project: { type: "string", description: "Optional project key override" },
					cwd: { type: "string", description: "Working directory to resolve current project fence (pass workspace path in IDE/plugin hosts)" },
					allProjects: { type: "boolean", description: "Set true to read a session from another project (default false)" },
					around: { type: "number" },
					window: { type: "number" },
					offset: { type: "number" },
					limit: { type: "number" },
					full: { type: "boolean" },
					includeTools: {
						type: "boolean",
						description: "On explicit request only: read paired tool calls, statuses, and errors on demand from local raw logs (default false).",
					},
				},
				required: ["sessionId"],
			},
		},
		{
			name: "memory_receipt",
			description: 'Return a concise plain-language summary of memory changes made in this session (or structured JSON when format="json").',
			annotations: READ_ONLY_ANNOTATIONS,
			inputSchema: {
				type: "object",
				properties: {
					cwd: { type: "string" },
					project: { type: "string" },
					session: { type: "string" },
					since: { type: "string", description: 'Fallback window if no session id (e.g. "2h")' },
					format: { type: "string", enum: ["text", "json"], description: 'Output format: "text" (default) or "json" (schemaVersion: 2)' },
				},
			},
		},
	];

	if (worker) {
		if (profile === "compact") return readTools.filter(tool => COMPACT_WORKER_TOOL_NAMES[tool.name] === true);
		return readTools;
	}

	const writeTools: McpToolDef[] = [
		{
			name: "memory_remember",
			description:
				"Save a personal memory and commit it to Git. Use memory_undo or memory_forget to reverse a change. Not for what a loaded rule file (AGENTS.md, CLAUDE.md) already covers: if the user changes such a rule, save nothing and ask whether to edit the file; if they repeat it, say it is already there.",
			annotations: WRITE_ANNOTATIONS,
			inputSchema: {
				type: "object",
				properties: {
					kind: { type: "string", enum: ["preference", "decision", "pitfall"] },
					title: { type: "string", description: "Short 1-line title used in boot index and UI cards (<= 48 chars)" },
					body: {
						type: "string",
						description: "Memory content. Write dates in full (YYYY-MM-DD)",
					},
					boundary: { type: "string", description: "Optional applicability boundary: when/where it applies or does NOT apply" },
					paths: { type: "array", items: { type: "string" }, description: 'Optional file/topic scope hints, e.g. ["ui", "*.tsx"]' },
					evidence: { type: "string", description: "Optional verbatim transcript pointer, e.g. agy:abc123#14" },
					scope: { type: "string", description: '"global" or project key (defaults to global for preference, current project otherwise)' },
					cwd: { type: "string" },
					tags: { type: "array", items: { type: "string" }, description: "Optional search tags" },
					aliases: { type: "array", items: { type: "string" } },
					expiresAt: { type: "string" },
					source: { type: "string", description: "Optional provenance (session id, commit, or file)" },
					quote: { type: "string", description: "The user's own words behind this, copied verbatim from this conversation; omit if they did not say it" },
					session: { type: "string", description: "Optional explicit session ID override for multi-session MCP hosts" },
				},
				required: ["kind", "title", "body"],
			},
		},
		{
			name: "memory_update",
			description:
				"Update an existing non-pinned memory by ID and commit to Git. Pinned (📌) memories are protected against AI edits and can only be changed by the user via CLI.",
			annotations: WRITE_ANNOTATIONS,
			inputSchema: {
				type: "object",
				properties: {
					id: { type: "number" },
					title: { type: "string" },
					body: { type: "string" },
					boundary: { type: "string" },
					paths: { type: "array", items: { type: "string" } },
					evidence: { type: "string" },
					kind: { type: "string", enum: ["preference", "decision", "pitfall"] },
					scope: { type: "string" },
					tags: { type: "array", items: { type: "string" } },
					aliases: { type: "array", items: { type: "string" } },
					expiresAt: { type: "string" },
					source: { type: "string" },
					quote: { type: "string", description: 'Verbatim user quote; pass "" to clear the saved quote' },
					clearQuote: { type: "boolean", description: "Set true to clear a previously saved user quote" },
					session: { type: "string" },
				},
				required: ["id"],
			},
		},
		{
			name: "memory_forget",
			description:
				"Archive a non-pinned memory by ID (optionally recording supersededBy) or restore it with restore: true. Pinned (📌) memories cannot be archived via MCP.",
			annotations: { ...WRITE_ANNOTATIONS, destructiveHint: true },
			inputSchema: {
				type: "object",
				properties: {
					id: { type: "number" },
					restore: { type: "boolean", description: "Set true to unarchive a previously archived memory" },
					supersededBy: { type: "number", description: "Optional ID of the newer memory that supersedes this one" },
					reason: { type: "string" },
					session: { type: "string" },
				},
				required: ["id"],
			},
		},
		{
			name: "memory_brief",
			description: "Update or clear the current project's 2-line brief (goal + checkpoint).",
			annotations: { ...WRITE_ANNOTATIONS, idempotentHint: true },
			inputSchema: {
				type: "object",
				properties: {
					project: { type: "string" },
					cwd: { type: "string" },
					goal: { type: "string", description: "What this project is aiming for (1 concise line)" },
					checkpoint: { type: "string", description: "Where work currently stopped / next step (1 concise line)" },
					clear: { type: "boolean" },
					session: { type: "string" },
				},
			},
		},
		{
			name: "memory_undo",
			description: "Conflict-free logical undo of the last memory commit (or all commits from this session when scope='session').",
			annotations: { ...WRITE_ANNOTATIONS, destructiveHint: true },
			inputSchema: {
				type: "object",
				properties: {
					scope: { type: "string", enum: ["last", "session"], description: 'Default: "last"' },
					sha: { type: "string", description: "Optional specific commit SHA to undo" },
					session: { type: "string" },
				},
			},
		},
		{
			name: "memory_dream",
			description:
				"Inspect or apply a memory tidy plan and recent unreviewed sessions. Obtain user confirmation before calling action='apply'.",
			annotations: { ...WRITE_ANNOTATIONS, destructiveHint: true },
			inputSchema: {
				type: "object",
				properties: {
					cwd: { type: "string", description: "Project directory for version and file change evidence" },
					allProjects: { type: "boolean", description: "Include recurring errors from other projects only when explicitly requested" },
					action: { type: "string", enum: ["plan", "apply", "mark_done"], description: 'Default: "plan"' },
					indices: { type: "array", items: { type: "number" }, description: "1-based action numbers from the plan to apply (omit to apply all)" },
					operations: {
						type: "array",
						description: "Optional explicit batch operations to apply atomically",
						items: {
							type: "object",
							properties: {
								type: { type: "string", enum: ["rescope", "supersede", "archive", "retitle", "merge"] },
								id: { type: "number", description: "Required except for merge" },
								ids: { type: "array", items: { type: "number" }, description: "merge: entries that the new title and body replace" },
								title: { type: "string" },
								body: { type: "string", description: "merge" },
								kind: { type: "string", enum: ["preference", "decision", "pitfall"], description: "merge" },
								scope: { type: "string", description: "merge" },
								boundary: { type: "string", description: "merge" },
								tags: { type: "array", items: { type: "string" }, description: "merge" },
								asOf: { type: "string", description: "merge: when the entries were read" },
								toScope: { type: "string" },
								supersededBy: { type: "number" },
								ifUpdatedAt: { type: "string" },
								reason: { type: "string" },
							},
							required: ["type"],
						},
					},
					leave: { type: "array", items: { type: "array", items: { type: "number" } }, description: "mark_done: groups of related entries the user chose to keep as they are" },
					markDone: { type: "boolean", description: "Record dream completion timestamp after applying" },
					full: { type: "boolean", description: "Include all active memories in plan text" },
					format: { type: "string", enum: ["text", "json"], description: 'Output format for action="plan": "text" (default) or "json" (schemaVersion: 2)' },
					summary: { type: "string", description: "Optional summary when action='mark_done'" },
					session: { type: "string" },
				},
			},
		},
		{
			name: "memory_pack",
			description:
				"Export a portable, secret-scrubbed migration bundle (.cluepack.gz) containing memories, briefs, config, and past conversation transcripts referenced by memory evidence/source by default. Set includeAllRecall to include all conversations plus their file changes, errors and commit records. When the user says they are switching computers, ask whether to include all past conversations before packing, then tell them to copy the bundle to the new computer and run `clue unpack`; do not ask again if the user already made it clear.",
			annotations: WRITE_ANNOTATIONS,
			inputSchema: {
				type: "object",
				properties: {
					outputPath: { type: "string", description: "Destination path for the bundle (defaults to ./clue-backup-YYYY-MM-DD.cluepack.gz)" },
					includeAllRecall: { type: "boolean", description: "Set true to include all conversations plus their file changes, errors and commit records (default false: only memories and the conversations they reference)" },
					includeConfig: { type: "boolean", description: "Include clue.config.json (default true)" },
					cwd: { type: "string" },
				},
			},
		},
		{
			name: "memory_unpack",
			description:
				"Import a clue migration bundle (.cluepack.gz or .json) on a new machine: safely merges memories (deduping and remapping superseded_by links), merges newer project briefs, imports bundled evidence transcripts into recall.db, and commits atomically (undoable via memory_undo).",
			annotations: { ...WRITE_ANNOTATIONS, destructiveHint: true },
			inputSchema: {
				type: "object",
				properties: {
					bundlePath: { type: "string", description: "Path to the .cluepack.gz or .json migration bundle" },
					dryRun: { type: "boolean", description: "Preview counts without modifying files" },
					importConfig: { type: "boolean", description: "Overwrite existing clue.config.json even if one already exists (default false)" },
					session: { type: "string" },
				},
				required: ["bundlePath"],
			},
		},
	];

	const allTools = [...readTools, ...writeTools];
	if (profile === "compact") return allTools.filter(tool => COMPACT_TOOL_NAMES[tool.name] === true);
	return allTools;
}

function toolText(text: string, isError = false): { content: Array<{ type: "text"; text: string }>; isError?: boolean } {
	return isError ? { content: [{ type: "text", text }], isError: true } : { content: [{ type: "text", text }] };
}

function resolveEnv(ctx: McpRuntimeContext): { config: ClueConfig; paths: CluePaths } {
	const config = loadClueConfig(ctx.explicitHome);
	const paths = ensureClueStorage(config);
	return { config, paths };
}

const HOOK_INSTRUCTIONS =
	"clue memory is already injected by the host hook at session start; do not duplicate or restate it. Use memory_get / memory_search / memory_recall on demand for details, and memory_show to expand a transcript window.";
const CLEAN_INSTRUCTIONS =
	"clue memory is in clean mode: no personal memories are injected or auto-loaded. Memory tools remain available only on explicit user request.";
const MCP_RULES =
	"clue personal memory is available here. Use memory_get <id> to expand a memory, memory_search to search preferences/decisions/pitfalls, and memory_recall / memory_show to search past conversations. Save or update lasting preferences and decisions the user states; if one changes a rule file (AGENTS.md), ask to edit it instead. Ask before saving your own conclusions.";

function truncateInstructions(text: string, maxLength: number): string {
	if (text.length <= maxLength) return text;
	return `${text.slice(0, maxLength - 1)}…`;
}

function resolveBootChannel(ctx: McpRuntimeContext): "hook" | "mcp" {
	if (ctx.bootChannel === "hook" || ctx.bootChannel === "mcp") return ctx.bootChannel;
	const env = (process.env.CLUE_BOOT_CHANNEL ?? "").trim().toLowerCase();
	if (env === "hook" || env === "mcp") return env;
	const harness = (ctx.harness ?? "").trim().toLowerCase();
	if (harness === "agy" || harness === "claude" || harness === "codex" || harness === "hermes") return "hook";
	return "mcp";
}

function buildInitializeInstructions(ctx: McpRuntimeContext): string {
	const mode = resolveClueMode();
	const session = traceSessionKey(ctx.harness, ctx.session);
	if (resolveBootChannel(ctx) === "hook") {
		return truncateInstructions(mode === "clean" ? CLEAN_INSTRUCTIONS : HOOK_INSTRUCTIONS, 300);
	}
	if (mode === "clean" && !session) return truncateInstructions(CLEAN_INSTRUCTIONS, 300);
	try {
		const { config, paths } = resolveEnv(ctx);
		const revision = session && mode !== "clean" ? getHeadSha(paths.home) || null : null;
		const core = mode === "clean" ? [] : partitionBootMemories(config, paths, null).core;
		const rows = core.map(m => ({ id: m.id, line: redactSecrets(formatCoreLine(m, true)) }));
		const body = rows.length ? `${MCP_RULES}\n\nGlobal pinned core:\n${rows.map(r => r.line).join("\n")}` : MCP_RULES;
		const sent = mode === "clean" ? truncateInstructions(CLEAN_INSTRUCTIONS, 300) : truncateInstructions(body, 1500);
		if (session) {
			const visible = rows.filter(row => sent.includes(row.line));
			recordSessionBoot(paths, session, bootRecord(sent, {
				mode, project: null, channel: "mcp", revision,
			}, visible, [], visible.length < rows.length));
		}
		return sent;
	} catch {
		// An unavailable store must not prevent protocol initialization.
		return mode === "clean" ? truncateInstructions(CLEAN_INSTRUCTIONS, 300) : MCP_RULES;
	}
}

function asStr(v: unknown): string | undefined {
	return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

function asNum(v: unknown): number | undefined {
	return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function asBool(v: unknown): boolean {
	return v === true;
}

function parseOutputFormat(v: unknown): { ok: true; format: "text" | "json" } | { ok: false; message: string } {
	if (v === undefined) return { ok: true, format: "text" };
	if (typeof v === "string") {
		const normalized = v.trim().toLowerCase();
		if (normalized === "text" || normalized === "json") return { ok: true, format: normalized };
	}
	return {
		ok: false,
		message: t(
			`format 仅支持 "text" 或 "json"（收到：${String(v)}）。`,
			`format supports only "text" or "json" (got ${String(v)}).`,
		),
	};
}

function asStrArray(v: unknown): string[] | undefined {
	if (!Array.isArray(v)) return undefined;
	return v.map(x => String(x ?? "").trim()).filter(Boolean);
}

function callTool(name: string, args: Record<string, unknown>, ctx: McpRuntimeContext) {
	const worker = isWorkerRole();
	const { config, paths } = resolveEnv(ctx);
	const explicitCwd = asStr(args.cwd);
	const rootCwd = ctx.rootCwd && !isHarnessInternalDir(ctx.rootCwd) ? ctx.rootCwd : undefined;
	const fallbackCwd = ctx.defaultCwd ?? process.cwd();
	const internalHostDir = !explicitCwd && !rootCwd && isHarnessInternalDir(fallbackCwd);
	const cwd = explicitCwd ?? rootCwd ?? fallbackCwd;
	const identity = resolveProjectIdentity(cwd, config.workspaceRoots, config.projectAliases, config.worktreeSuffixes);
	const projectKey = asStr(args.project)?.toLowerCase() ?? identity.projectKey;
	const session = asStr(args.session) ?? ctx.session ?? "";
	const traceSession = traceSessionKey(ctx.harness, session);
	const invoker = { harness: ctx.harness || "mcp", session };

	switch (name) {
		case "memory_get": {
			const rawIds = Array.isArray(args.ids) ? args.ids.map(Number).filter(n => Number.isInteger(n) && n > 0) : [];
			if (rawIds.length === 0) {
				return toolText(
					t(
						"请提供有效的记忆编号数组 ids（例如 [12, 32]）。",
						"Provide a valid array of memory IDs in ids (for example [12, 32]).",
					),
					true,
				);
			}
			const rows = getMemoriesByIds(paths, rawIds, true, traceSession);
			if (rows.length === 0) {
				return toolText(
					t(
						`未找到编号 ${rawIds.map(id => `#${id}`).join(" ")} 对应的记忆。`,
						`No memory found for IDs ${rawIds.map(id => `#${id}`).join(" ")}.`,
					),
				);
			}
			return toolText(formatMemoryList(rows, listMemoryQuotes(paths)));
		}

		case "memory_search": {
			const query = asStr(args.query) ?? "";
			const kindRaw = asStr(args.kind)?.toLowerCase() ?? "all";
			const kind = kindRaw === "all" || isMemoryKind(kindRaw) ? kindRaw : "all";
			const wantedScope = asStr(args.scope);
			const scope = wantedScope ? resolveScope(wantedScope, projectKey) : projectKey;
			if (wantedScope && !scope) return toolText(unknownProjectScope(), true);
			const limit = Math.max(1, Math.min(20, Math.floor(asNum(args.limit) ?? 8)));
			const hits = searchMemories(paths, {
				query,
				kind,
				scope,
				strictScope: asBool(args.strictScope),
				pathHint: asStr(args.pathHint),
				limit,
				includeArchived: asBool(args.includeArchived),
				recordUsage: Boolean(query),
				session: traceSession,
				synonyms: config.synonyms,
			});
			return toolText(formatMemorySearch(hits, listMemoryQuotes(paths), unmatchedTerms(query, hits, config.synonyms)));
		}

		case "memory_trace": {
			const fmt = parseOutputFormat(args.format);
			if (!fmt.ok) return toolText(fmt.message, true);
			const trace = buildSessionTrace(config, paths, { project: projectKey, session: traceSession });
			return toolText(fmt.format === "json" ? JSON.stringify(trace, null, 2) : formatSessionTrace(trace));
		}

		case "memory_context": {
			const brief = getProjectBrief(paths.briefsPath, projectKey, projectKey === identity.projectKey ? { config, cwd } : undefined);
			const health = evaluateMemoryHealth(config, paths, { projectKey, cwd: projectKey === identity.projectKey ? cwd : undefined });
			const part = partitionBootMemories(config, paths, projectKey);
			const m = health.metrics;
			const projectLabel = projectKey
				? `${projectKey}${identity.remoteKey ? ` (${identity.remoteKey})` : ""}`
				: internalHostDir
				? t(
						"unknown (MCP 进程未附带工作目录，请传 cwd 或 project)",
						"unknown (the MCP process was started without a workspace; pass cwd or project)",
					)
				: "global";
			const out = [
				`Project: ${projectLabel}`,
				t(
					`Active: ${m.totalActive} (偏好 ${m.byKind.preference} · 决定 ${m.byKind.decision} · 踩坑 ${m.byKind.pitfall} · 置顶 ${m.pinned} · 归档 ${m.archived})`,
					`Active: ${m.totalActive} (preferences ${m.byKind.preference} · decisions ${m.byKind.decision} · pitfalls ${m.byKind.pitfall} · pinned ${m.pinned} · archived ${m.archived})`,
				),
				`Pinned Budget: ${part.pinnedCharsUsed}/${config.limits.bootCoreChars} chars${part.pinnedOverflow > 0 ? ` (${part.pinnedOverflow} overflow)` : ""}`,
				`Health: ${health.status}${health.reasons.length ? ` (${health.reasons.join("; ")})` : ""}`,
				...(brief ? ["", "=== Brief ===", formatProjectBrief(brief)] : []),
				...(part.core.length > 0 ? ["", "=== Core ===", ...part.core.map(x => `- [#${x.id}] ${x.body}`)] : []),
			];
			return toolText(out.join("\n"));
		}

		case "memory_recall": {
			const allProjects = asBool(args.allProjects);
			if (internalHostDir && !projectKey && !allProjects) {
				return toolText(
					t(
						"当前 MCP 进程启动在插件目录，未附带工作区路径；请传 cwd（当前项目路径）或 project，或显式传 allProjects: true 进行跨项目检索。",
						"The MCP process started in a plugin directory without a workspace path; pass cwd (the project path) or project, or pass allProjects: true to search across projects.",
					),
					true,
				);
			}
			const answer = answerRecall(config, paths, {
				query: asStr(args.query),
				file: asStr(args.file),
				commit: asStr(args.commit),
				errorHistory: asBool(args.errorHistory),
				cwd,
				project: projectKey,
				allProjects,
				harness: asStr(args.harness)?.toLowerCase(),
				since: asStr(args.since),
				until: asStr(args.until),
				limit: asNum(args.limit),
				includeNoise: asBool(args.includeNoise),
				currentPrompt: currentHookPrompt(paths.home, ctx.harness, ctx.session),
				currentSession: traceSession || undefined,
			});
			return toolText(answer.text, !answer.ok);
		}

		case "memory_show": {
			const sessionId = asStr(args.sessionId);
			if (!sessionId) return toolText(t("memory_show 需要 sessionId。", "memory_show requires sessionId."), true);
			const res = showCurrentSession(config, paths, {
				idPrefix: sessionId,
				project: projectKey ?? (internalHostDir ? "__global_only__" : null),
				allProjects: asBool(args.allProjects),
				around: asNum(args.around),
				window: asNum(args.window),
				offset: asNum(args.offset),
				limit: asNum(args.limit),
				full: asBool(args.full),
				includeTools: asBool(args.includeTools),
			});
			return toolText(res.message, !res.ok);
		}

		case "memory_remember": {
			if (worker) {
				return toolText(
					t(
						"当前是只读执行窗格（CLUE_ROLE=worker），不能写入记忆。",
						"This is a read-only worker (CLUE_ROLE=worker) and cannot write memories.",
					),
					true,
				);
			}
			const kind = asStr(args.kind)?.toLowerCase();
			if (!isMemoryKind(kind)) {
				return toolText(t("kind 必须是 preference | decision | pitfall。", "kind must be preference | decision | pitfall."), true);
			}
			const explicitScope = asStr(args.scope);
			if (internalHostDir && kind !== "preference" && !explicitScope && !projectKey) {
				return toolText(
					t(
						"当前 MCP 进程启动在插件目录，未附带工作区路径；保存项目决定/踩坑请传 cwd（当前项目路径）或显式指定 scope（项目名或 \"global\"）。",
						"The MCP process started in a plugin directory without a workspace path; to save a project decision or pitfall, pass cwd (the project path) or specify scope explicitly (project name or \"global\").",
					),
					true,
				);
			}
			// Pinning is strictly a human CLI operation; AI writes create standard active memories.
			const res = rememberMemory(
				config,
				paths,
				{
					kind: kind as MemoryKind,
					title: asStr(args.title) ?? "",
					body: asStr(args.body) ?? "",
					boundary: asStr(args.boundary),
					paths: asStrArray(args.paths) ?? asStr(args.paths),
					evidence: asStr(args.evidence),
					scope: explicitScope,
					tags: asStrArray(args.tags) ?? asStr(args.tags),
					aliases: asStrArray(args.aliases) ?? asStr(args.aliases),
					expiresAt: asStr(args.expiresAt),
					pinned: false,
					source: asStr(args.source),
					quote: asStr(args.quote),
				},
				{ defaultScope: projectKey, invoker, cwd: projectKey === identity.projectKey ? cwd : undefined },
			);
			return toolText(res.message, !res.ok);
		}

		case "memory_update": {
			if (worker) {
				return toolText(
					t(
						"当前是只读执行窗格（CLUE_ROLE=worker），不能修改记忆。",
						"This is a read-only worker (CLUE_ROLE=worker) and cannot modify memories.",
					),
					true,
				);
			}
			const id = asNum(args.id);
			if (!id || !Number.isInteger(id)) return toolText(t("memory_update 需要整数 id。", "memory_update requires an integer id."), true);
			const kindRaw = asStr(args.kind)?.toLowerCase();
			// Hardened security boundary: MCP callers can NEVER pass forcePin or alter pinned state.
			const res = updateMemory(
				config,
				paths,
				{
					id,
					title: args.title !== undefined ? String(args.title) : undefined,
					body: args.body !== undefined ? String(args.body) : undefined,
					boundary: args.boundary !== undefined ? String(args.boundary) : undefined,
					paths: asStrArray(args.paths) ?? (typeof args.paths === "string" ? args.paths : undefined),
					evidence: args.evidence !== undefined ? String(args.evidence) : undefined,
					kind: kindRaw && isMemoryKind(kindRaw) ? kindRaw : undefined,
					scope: asStr(args.scope),
					tags: asStrArray(args.tags) ?? (typeof args.tags === "string" ? args.tags : undefined),
					aliases: asStrArray(args.aliases) ?? (typeof args.aliases === "string" ? args.aliases : undefined),
					expiresAt: args.expiresAt !== undefined ? String(args.expiresAt) : undefined,
					source: args.source !== undefined ? String(args.source) : undefined,
					quote: typeof args.quote === "string" ? args.quote : undefined,
					clearQuote: asBool(args.clearQuote),
					forcePin: false,
				},
				{ defaultScope: projectKey, invoker },
			);
			return toolText(res.message, !res.ok);
		}

		case "memory_forget": {
			if (worker) {
				return toolText(
					t(
						"当前是只读执行窗格（CLUE_ROLE=worker），不能修改记忆。",
						"This is a read-only worker (CLUE_ROLE=worker) and cannot modify memories.",
					),
					true,
				);
			}
			const id = asNum(args.id);
			if (!id || !Number.isInteger(id)) return toolText(t("memory_forget 需要整数 id。", "memory_forget requires an integer id."), true);
			const restore = asBool(args.restore);
			const supersededBy = asNum(args.supersededBy);
			// Hardened security boundary: MCP callers cannot archive pinned memories.
			const res = setMemoryArchived(config, paths, id, !restore, {
				invoker,
				forcePin: false,
				reason: asStr(args.reason),
				supersededBy: supersededBy !== undefined ? Math.floor(supersededBy) : undefined,
			});
			return toolText(res.message, !res.ok);
		}

		case "memory_brief": {
			if (worker) {
				return toolText(
					t(
						"当前是只读执行窗格（CLUE_ROLE=worker），不能修改项目现状卡。",
						"This is a read-only worker (CLUE_ROLE=worker) and cannot modify the project brief.",
					),
					true,
				);
			}
			const res = updateProjectBrief(
				config,
				paths,
				{
					project: asStr(args.project),
					goal: typeof args.goal === "string" ? args.goal : undefined,
					checkpoint: typeof args.checkpoint === "string" ? args.checkpoint : undefined,
					clear: asBool(args.clear),
				},
				{ defaultProject: projectKey, skipSlots: skippedBriefSlots(config, cwd), invoker },
			);
			return toolText(res.message, !res.ok);
		}

		case "memory_receipt": {
			const fmt = parseOutputFormat(args.format);
			if (!fmt.ok) return toolText(fmt.message, true);
			const data = buildReceiptData(paths, {
				project: projectKey,
				session: session || undefined,
				since: asStr(args.since),
			});
			return toolText(fmt.format === "json" ? JSON.stringify(data, null, 2) : renderReceiptText(data));
		}

		case "memory_undo": {
			if (worker) {
				return toolText(
					t(
						"当前是只读执行窗格（CLUE_ROLE=worker），不能撤回记忆。",
						"This is a read-only worker (CLUE_ROLE=worker) and cannot undo memories.",
					),
					true,
				);
			}
			const opts = { guardedFiles: getReadOnlyGuardedFiles(paths), restoreReadOnly: config.readOnlyGuard };
			const scope = asStr(args.scope)?.toLowerCase() ?? "last";
			const sha = asStr(args.sha);
			if (scope === "session" && !sha) {
				const res = undoSessionCommits(paths.home, session, opts);
				return toolText(res.message, !res.ok);
			}
			const res = undoMemoryCommit(paths.home, { targetSha: sha, ...opts });
			return toolText(res.message, !res.ok);
		}

		case "memory_dream": {
			const workspace = {
				projectKey,
				cwd: projectKey === identity.projectKey ? cwd : undefined,
				allProjects: asBool(args.allProjects),
				session: traceSession || undefined,
			};
			const action = asStr(args.action)?.toLowerCase() ?? "plan";
			if (action === "plan") {
				const fmt = parseOutputFormat(args.format);
				if (!fmt.ok) return toolText(fmt.message, true);
				if (fmt.format === "json") {
					return toolText(formatDreamJson(buildDreamPlan(config, paths, { full: asBool(args.full), ...workspace })));
				}
				return toolText(buildDreamPacket(config, paths, { full: asBool(args.full), ...workspace }));
			}
			if (worker) {
				return toolText(
					t(
						"当前是只读执行窗格（CLUE_ROLE=worker），不能执行记忆整理。",
						"This is a read-only worker (CLUE_ROLE=worker) and cannot tidy memories.",
					),
					true,
				);
			}
			if (action === "mark_done") {
				const leave = args.leave ?? [];
				if (!isIdGroups(leave)) {
					return toolText(
						t(
							"leave 必须是编号分组，例如 [[12,34],[56,78]]。",
							"leave must be groups of IDs, for example [[12,34],[56,78]].",
						),
						true,
					);
				}
				const ruleHashes = collectDreamRuleHashes(config, paths, workspace);
				const meta = markDreamDone(paths, asStr(args.summary), leave, { ruleHashes, session: traceSession || undefined });
				return toolText(
					t(
						`已记录本次记忆体检完成时间：${meta.lastDreamAt}`,
						`Recorded the memory review completion time: ${meta.lastDreamAt}`,
					),
				);
			}
			if (action === "apply") {
				// A malformed selection must not fall through to applying the whole plan.
				for (const key of ["indices", "operations"] as const) {
					if (args[key] !== undefined && !(Array.isArray(args[key]) && args[key].length > 0)) {
						return toolText(
							t(
								`${key} 必须是非空数组；要执行整套方案就不要传。`,
								`${key} must be a non-empty array; omit it to apply the whole plan.`,
							),
							true,
						);
					}
				}
				const indices = args.indices === undefined ? undefined : (args.indices as unknown[]).map(Number);
				const operations = args.operations as MemoryBatchOperation[] | undefined;
				const res = executeDreamPlan(config, paths, {
					invoker,
					indices,
					operations,
					markDone: asBool(args.markDone),
					forcePin: false,
					cwd: workspace.cwd,
					projectKey: workspace.projectKey,
				});
				return toolText(res.message, !res.ok);
			}
			return toolText(
				t(
					`未知 dream action：${action}（可选：plan | apply | mark_done）。`,
					`Unknown dream action: ${action} (options: plan | apply | mark_done).`,
				),
				true,
			);
		}

		case "memory_pack": {
			if (worker) {
				return toolText(
					t(
						"当前是只读执行窗格（CLUE_ROLE=worker），不能导出迁移包。",
						"This is a read-only worker (CLUE_ROLE=worker) and cannot export a bundle.",
					),
					true,
				);
			}
			const res = packMemoryBundle(config, paths, {
				outputPath: asStr(args.outputPath),
				includeAllRecall: asBool(args.includeAllRecall),
				includeConfig: args.includeConfig !== false,
				cwd,
			});
			return toolText(res.message, !res.ok);
		}

		case "memory_unpack": {
			if (worker) {
				return toolText(
					t(
						"当前是只读执行窗格（CLUE_ROLE=worker），不能导入迁移包。",
						"This is a read-only worker (CLUE_ROLE=worker) and cannot import a bundle.",
					),
					true,
				);
			}
			const bundlePath = asStr(args.bundlePath);
			if (!bundlePath) return toolText(t("memory_unpack 需要提供 bundlePath。", "memory_unpack requires bundlePath."), true);
			const res = unpackMemoryBundle(config, paths, bundlePath, {
				invoker,
				dryRun: asBool(args.dryRun),
				importConfig: asBool(args.importConfig),
			});
			return toolText(res.message, !res.ok);
		}

		default:
			return toolText(t(`未知工具：${name}`, `Unknown tool: ${name}`), true);
	}
}

export function handleMcpRequest(req: JsonRpcRequest, ctx: McpRuntimeContext): JsonRpcResponse | null {
	const id = req.id ?? null;
	if (!req || typeof req.method !== "string") {
		return { jsonrpc: "2.0", id, error: { code: -32600, message: "Invalid JSON-RPC request" } };
	}

	if (req.method === "notifications/initialized" || req.method === "notifications/cancelled") {
		return null;
	}

	if (req.method === "initialize") {
		const requested =
			req.params && typeof req.params.protocolVersion === "string" ? req.params.protocolVersion : "2024-11-05";
		return {
			jsonrpc: "2.0",
			id,
			result: {
				protocolVersion: requested,
				capabilities: { tools: {} },
				serverInfo: { name: "clue", version: ctx.version },
				instructions: buildInitializeInstructions(ctx),
			},
		};
	}

	if (req.method === "ping") {
		return { jsonrpc: "2.0", id, result: {} };
	}

	if (req.method === "tools/list") {
		const envProfile = (process.env.CLUE_MCP_TOOLS ?? "").trim().toLowerCase() === "compact" ? "compact" : "full";
		const profile = ctx.profile ?? envProfile;
		return { jsonrpc: "2.0", id, result: { tools: listTools(isWorkerRole(), profile) } };
	}

	if (req.method === "tools/call") {
		const params = req.params ?? {};
		const name = typeof params.name === "string" ? params.name : "";
		const args =
			params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
				? (params.arguments as Record<string, unknown>)
				: {};
		if (!name) return { jsonrpc: "2.0", id, error: { code: -32602, message: "Missing tool name" } };
		try {
			return { jsonrpc: "2.0", id, result: callTool(name, args, ctx) };
		} catch (err) {
			return {
				jsonrpc: "2.0",
				id,
				result: toolText(
					t(
						`工具执行失败：${err instanceof Error ? err.message : String(err)}`,
						`Tool execution failed: ${err instanceof Error ? err.message : String(err)}`,
					),
					true,
				),
			};
		}
	}

	if (req.id === undefined) return null;
	return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${req.method}` } };
}

function clientSupportsRoots(params: Record<string, unknown> | undefined): boolean {
	const capabilities = params?.capabilities;
	if (!capabilities || typeof capabilities !== "object" || Array.isArray(capabilities)) return false;
	if (!("roots" in capabilities)) return false;
	const roots = capabilities.roots;
	return roots === true || (typeof roots === "object" && roots !== null && !Array.isArray(roots));
}

function firstValidRootPath(result: unknown): string | undefined {
	if (!result || typeof result !== "object" || Array.isArray(result) || !("roots" in result)) return undefined;
	const roots = result.roots;
	if (!Array.isArray(roots)) return undefined;
	for (const root of roots) {
		if (!root || typeof root !== "object" || Array.isArray(root) || !("uri" in root)) continue;
		const uri = root.uri;
		if (typeof uri !== "string" || !/^file:/i.test(uri)) continue;
		try {
			const path = fileURLToPath(uri);
			if (!isHarnessInternalDir(path)) return path;
		} catch {
			// Skip malformed file URIs.
		}
	}
	return undefined;
}

/**
 * Pure stdio MCP server (no background daemon, no ports): starts on demand when a client connects
 * and exits cleanly when stdin closes. Supports both newline-delimited JSON and Content-Length framing.
 */
export async function runMcpStdioServer(ctx: McpRuntimeContext): Promise<void> {
	let framing: "unknown" | "line" | "lsp" = "unknown";
	let buf = Buffer.alloc(0);
	let clientRootsSupported = false;
	let rootsRequestSeq = 0;
	const pendingRoots = new Set<string>();

	const writeMessage = (message: unknown) => {
		const body = JSON.stringify(message);
		if (framing === "lsp") {
			const header = `Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n`;
			process.stdout.write(header + body);
		} else {
			process.stdout.write(`${body}\n`);
		}
	};
	const writeResponse = (res: JsonRpcResponse) => writeMessage(res);

	const requestRoots = () => {
		const id = `clue-roots-${Date.now().toString(36)}-${++rootsRequestSeq}`;
		pendingRoots.add(id);
		writeMessage({ jsonrpc: "2.0", id, method: "roots/list", params: {} });
		const timer = setTimeout(() => {
			pendingRoots.delete(id);
		}, 500);
		(timer as unknown as { unref?: () => void }).unref?.();
	};

	const dispatch = (raw: string) => {
		const trimmed = raw.trim();
		if (!trimmed) return;
		try {
			const req = JSON.parse(trimmed) as JsonRpcRequest;
			if (typeof req?.method !== "string") {
				if (typeof req?.id === "string" && pendingRoots.has(req.id)) {
					pendingRoots.delete(req.id);
					if (req.error === undefined) {
						ctx.rootCwd = firstValidRootPath(req.result);
					}
					return;
				}
				if (typeof req?.id === "string" && req.id.startsWith("clue-roots-")) return;
			} else if (req.method === "initialize") {
				clientRootsSupported = clientSupportsRoots(req.params);
			} else if (
				clientRootsSupported &&
				(req.method === "notifications/initialized" || req.method === "notifications/roots/list_changed")
			) {
				requestRoots();
			}
			const res = handleMcpRequest(req, ctx);
			if (res) writeResponse(res);
		} catch (err) {
			writeResponse({
				jsonrpc: "2.0",
				id: null,
				error: { code: -32700, message: `Parse error: ${err instanceof Error ? err.message : String(err)}` },
			});
		}
	};

	const drain = () => {
		while (buf.length > 0) {
			if (framing === "unknown") {
				let start = 0;
				while (start < buf.length && (buf[start] === 0x20 || buf[start] === 0x09 || buf[start] === 0x0a || buf[start] === 0x0d)) {
					start++;
				}
				if (start > 0) buf = buf.subarray(start);
				if (buf.length === 0) return;
				framing = buf[0] === 0x7b ? "line" : "lsp";
			}

			if (framing === "line") {
				const nl = buf.indexOf(0x0a);
				if (nl === -1) return;
				const line = buf.subarray(0, nl).toString("utf8");
				buf = buf.subarray(nl + 1);
				dispatch(line);
			} else {
				const sep = buf.indexOf("\r\n\r\n");
				const altSep = sep === -1 ? buf.indexOf("\n\n") : -1;
				const headerEnd = sep !== -1 ? sep : altSep;
				const sepLen = sep !== -1 ? 4 : 2;
				if (headerEnd === -1) return;
				const headerText = buf.subarray(0, headerEnd).toString("utf8");
				const lenMatch = headerText.match(/content-length:\s*(\d+)/i);
				if (!lenMatch) {
					buf = buf.subarray(headerEnd + sepLen);
					continue;
				}
				const contentLen = Number.parseInt(lenMatch[1]!, 10);
				const total = headerEnd + sepLen + contentLen;
				if (buf.length < total) return;
				const payload = buf.subarray(headerEnd + sepLen, total).toString("utf8");
				buf = buf.subarray(total);
				dispatch(payload);
			}
		}
	};

	for await (const chunk of process.stdin) {
		const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		buf = Buffer.concat([buf, bytes]);
		drain();
	}
	if ((framing as string) === "line" && buf.length > 0) dispatch(buf.toString("utf8"));
}
