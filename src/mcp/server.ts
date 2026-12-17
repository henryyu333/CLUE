import {
	buildDreamPacket,
	buildDreamPlan,
	buildReceiptData,
	buildSessionTrace,
	ensureClueStorage,
	evaluateMemoryHealth,
	executeDreamPlan,
	formatMemoryList,
	formatProjectBrief,
	formatSessionTrace,
	getMemoriesByIds,
	getProjectBrief,
	getReadOnlyGuardedFiles,
	isHarnessInternalDir,
	isMemoryKind,
	isWorkerRole,
	loadClueConfig,
	markDreamDone,
	packMemoryBundle,
	partitionBootMemories,
	rememberMemory,
	renderReceiptText,
	resolveProjectIdentity,
	searchMemories,
	setMemoryArchived,
	skippedBriefSlots,
	undoMemoryCommit,
	undoSessionCommits,
	unpackMemoryBundle,
	updateMemory,
	updateProjectBrief,
	type ClueConfig,
	type CluePaths,
	type MemoryBatchOperation,
	type MemoryKind,
} from "../core/index.ts";
import { indexRecallSessions, recallSessions, showSessionWindow, type RecallHarness } from "../recall/index.ts";

export interface McpRuntimeContext {
	version: string;
	explicitHome?: string;
	defaultCwd?: string;
	harness?: string;
	session?: string;
}

interface JsonRpcRequest {
	jsonrpc?: string;
	id?: string | number | null;
	method?: string;
	params?: Record<string, unknown>;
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
}

function listTools(worker: boolean): McpToolDef[] {
	const readTools: McpToolDef[] = [
		{
			name: "memory_get",
			description: "Fetch full body, applicability boundary, and transcript evidence for one or more memory IDs seen in the boot index.",
			_meta: { alwaysLoaded: true },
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
			_meta: { alwaysLoaded: true },
			inputSchema: {
				type: "object",
				properties: {
					query: { type: "string", description: 'Keywords or synonyms separated by |, e.g. "build error | compilation"' },
					kind: { type: "string", enum: ["all", "preference", "decision", "pitfall"] },
					scope: { type: "string", description: 'Filter scope ("global" or a project key)' },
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
				"Inspect which core memories were injected at boot and which memories were actively read/searched during this session. Use when the user asks whether an old memory influenced a decision.",
			inputSchema: {
				type: "object",
				properties: {
					cwd: { type: "string" },
					project: { type: "string" },
					session: { type: "string" },
					json: { type: "boolean" },
				},
			},
		},
		{
			name: "memory_recall",
			description:
				"Search verbatim past conversations across all installed AI harnesses (OMP, AGY, Claude Code, Codex, Pi, OpenCode, Hermes). Defaults to current project + global for privacy; pass allProjects=true only when cross-project recall is explicitly needed.",
			_meta: { alwaysLoaded: true },
			inputSchema: {
				type: "object",
				properties: {
					query: { type: "string", description: "Search query in past conversations (fast indexed search for both CJK and English)" },
					harness: { type: "string", enum: ["omp", "claude", "codex", "agy", "pi", "opencode", "hermes"] },
					project: { type: "string", description: "Optional project key filter" },
					allProjects: { type: "boolean", description: "Set true to search across other unrelated projects (default false)" },
					cwd: { type: "string" },
					since: { type: "string", description: 'Time window, e.g. "2d", "30d", or ISO date' },
					limit: { type: "number", description: "Max results (1-30, default 8)" },
					includeNoise: { type: "boolean" },
				},
				required: ["query"],
			},
		},
		{
			name: "memory_show",
			description:
				"Read verbatim messages around a sequence number from a recalled conversation. Enforces the current project fence unless allProjects=true.",
			_meta: { alwaysLoaded: true },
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
				},
				required: ["sessionId"],
			},
		},
	];

	if (worker) return readTools;

	const writeTools: McpToolDef[] = [
		{
			name: "memory_remember",
			description:
				"Save a personal memory and commit it to Git. Use memory_undo or memory_forget to reverse a change.",
			inputSchema: {
				type: "object",
				properties: {
					kind: { type: "string", enum: ["preference", "decision", "pitfall"] },
					title: { type: "string", description: "Short 1-line title used in boot index and UI cards (<= 48 chars)" },
					body: {
						type: "string",
						description: "Memory content",
					},
					boundary: { type: "string", description: "Optional applicability boundary: when/where it applies or does NOT apply" },
					paths: { type: "array", items: { type: "string" }, description: 'Optional file/topic scope hints, e.g. ["ui", "*.tsx"]' },
					evidence: { type: "string", description: "Optional verbatim transcript pointer, e.g. agy:abc123#14" },
					scope: { type: "string", description: '"global" or project key (defaults to global for preference, current project otherwise)' },
					cwd: { type: "string" },
					tags: { type: "array", items: { type: "string" }, description: "Optional search tags" },
					source: { type: "string", description: "Optional provenance (session id, commit, or file)" },
					session: { type: "string", description: "Optional explicit session ID override for multi-session MCP hosts" },
				},
				required: ["kind", "title", "body"],
			},
		},
		{
			name: "memory_update",
			description:
				"Update an existing non-pinned memory by ID and commit to Git. Pinned (📌) memories are protected against AI edits and can only be changed by the user via CLI.",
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
					source: { type: "string" },
					session: { type: "string" },
				},
				required: ["id"],
			},
		},
		{
			name: "memory_forget",
			description:
				"Archive a non-pinned memory by ID (optionally recording supersededBy) or restore it with restore: true. Pinned (📌) memories cannot be archived via MCP.",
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
			name: "memory_receipt",
			description: "Return a concise plain-language summary of memory changes made in this session (or structured JSON when json=true).",
			inputSchema: {
				type: "object",
				properties: {
					cwd: { type: "string" },
					project: { type: "string" },
					session: { type: "string" },
					since: { type: "string", description: 'Fallback window if no session id (e.g. "2h")' },
					json: { type: "boolean", description: "Return structured JSON (schemaVersion: 2)" },
				},
			},
		},
		{
			name: "memory_undo",
			description: "Conflict-free logical undo of the last memory commit (or all commits from this session when scope='session').",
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
			inputSchema: {
				type: "object",
				properties: {
					action: { type: "string", enum: ["plan", "apply", "mark_done"], description: 'Default: "plan"' },
					indices: { type: "array", items: { type: "number" }, description: "1-based action numbers from the plan to apply (omit to apply all)" },
					operations: {
						type: "array",
						description: "Optional explicit batch operations to apply atomically",
						items: {
							type: "object",
							properties: {
								type: { type: "string", enum: ["rescope", "supersede", "archive"] },
								id: { type: "number" },
								toScope: { type: "string" },
								supersededBy: { type: "number" },
								reason: { type: "string" },
							},
							required: ["type", "id"],
						},
					},
					markDone: { type: "boolean", description: "Record dream completion timestamp after applying" },
					full: { type: "boolean", description: "Include all active memories in plan text" },
					json: { type: "boolean", description: "Return structured JSON plan (schemaVersion: 2)" },
					summary: { type: "string", description: "Optional summary when action='mark_done'" },
					session: { type: "string" },
				},
			},
		},
		{
			name: "memory_pack",
			description:
				"Export a portable, secret-scrubbed migration bundle (.cluepack.gz) containing memories, briefs, config, and ONLY the past conversation transcripts referenced by memory evidence/source (skips unrelated chats by default so the bundle stays small and evidence links stay intact on a new machine).",
			inputSchema: {
				type: "object",
				properties: {
					outputPath: { type: "string", description: "Destination path for the bundle (defaults to ./clue-backup-YYYY-MM-DD.cluepack.gz)" },
					includeAllRecall: { type: "boolean", description: "Set true to include all non-noise transcripts (default false: referenced sessions only)" },
					includeConfig: { type: "boolean", description: "Include clue.config.json (default true)" },
					cwd: { type: "string" },
				},
			},
		},
		{
			name: "memory_unpack",
			description:
				"Import a clue migration bundle (.cluepack.gz or .json) on a new machine: safely merges memories (deduping and remapping superseded_by links), merges newer project briefs, imports bundled evidence transcripts into recall.db, and commits atomically (undoable via memory_undo).",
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

	return [...readTools, ...writeTools];
}

function toolText(text: string, isError = false): { content: Array<{ type: "text"; text: string }>; isError?: boolean } {
	return isError ? { content: [{ type: "text", text }], isError: true } : { content: [{ type: "text", text }] };
}

function resolveEnv(ctx: McpRuntimeContext): { config: ClueConfig; paths: CluePaths } {
	const config = loadClueConfig(ctx.explicitHome);
	const paths = ensureClueStorage(config);
	return { config, paths };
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

function asStrArray(v: unknown): string[] | undefined {
	if (!Array.isArray(v)) return undefined;
	return v.map(x => String(x ?? "").trim()).filter(Boolean);
}

function callTool(name: string, args: Record<string, unknown>, ctx: McpRuntimeContext) {
	const worker = isWorkerRole();
	const { config, paths } = resolveEnv(ctx);
	const explicitCwd = asStr(args.cwd);
	const fallbackCwd = ctx.defaultCwd ?? process.cwd();
	const internalHostDir = !explicitCwd && isHarnessInternalDir(fallbackCwd);
	const cwd = explicitCwd ?? fallbackCwd;
	const identity = resolveProjectIdentity(cwd, config.workspaceRoots, config.projectAliases, config.worktreeSuffixes);
	const projectKey = asStr(args.project)?.toLowerCase() ?? identity.projectKey;
	const session = asStr(args.session) ?? ctx.session ?? "";
	const invoker = { harness: ctx.harness || "mcp", session };

	switch (name) {
		case "memory_get": {
			const rawIds = Array.isArray(args.ids) ? args.ids.map(Number).filter(n => Number.isInteger(n) && n > 0) : [];
			if (rawIds.length === 0) return toolText("请提供有效的记忆编号数组 ids（例如 [12, 32]）。", true);
			const rows = getMemoriesByIds(paths, rawIds, true, session || undefined);
			if (rows.length === 0) return toolText(`未找到编号 ${rawIds.map(id => `#${id}`).join(" ")} 对应的记忆。`);
			return toolText(formatMemoryList(rows));
		}

		case "memory_search": {
			const query = asStr(args.query) ?? "";
			const kindRaw = asStr(args.kind)?.toLowerCase() ?? "all";
			const kind = kindRaw === "all" || isMemoryKind(kindRaw) ? kindRaw : "all";
			const scope = asStr(args.scope)?.toLowerCase() ?? projectKey;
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
				session: session || undefined,
				synonyms: config.synonyms,
			});
			return toolText(hits.length > 0 ? formatMemoryList(hits) : "未检索到匹配的记忆（可换近义词用 | 分隔重试）。");
		}

		case "memory_trace": {
			const trace = buildSessionTrace(config, paths, { project: projectKey, session: session || undefined });
			return toolText(asBool(args.json) ? JSON.stringify(trace, null, 2) : formatSessionTrace(trace));
		}

		case "memory_context": {
			const brief = getProjectBrief(paths.briefsPath, projectKey);
			const health = evaluateMemoryHealth(config, paths);
			const part = partitionBootMemories(config, paths, projectKey);
			const m = health.metrics;
			const projectLabel = projectKey
				? `${projectKey}${identity.remoteKey ? ` (${identity.remoteKey})` : ""}`
				: internalHostDir
					? "unknown (MCP 进程未附带工作目录，请传 cwd 或 project)"
					: "global";
			const out = [
				`Project: ${projectLabel}`,
				`Active: ${m.totalActive} (偏好 ${m.byKind.preference} · 决定 ${m.byKind.decision} · 踩坑 ${m.byKind.pitfall} · 置顶 ${m.pinned} · 归档 ${m.archived})`,
				`Pinned Budget: ${part.pinnedCharsUsed}/${config.limits.bootCoreChars} chars${part.pinnedOverflow > 0 ? ` (${part.pinnedOverflow} overflow)` : ""}`,
				`Health: ${health.status}${health.reasons.length ? ` (${health.reasons.join("; ")})` : ""}`,
				...(brief ? ["", "=== Brief ===", formatProjectBrief(brief)] : []),
				...(part.core.length > 0 ? ["", "=== Core ===", ...part.core.map(x => `- [#${x.id}] ${x.body}`)] : []),
			];
			return toolText(out.join("\n"));
		}

		case "memory_recall": {
			const query = asStr(args.query);
			if (!query) return toolText("memory_recall 需要非空 query。", true);
			const allProjects = asBool(args.allProjects);
			if (internalHostDir && !projectKey && !allProjects) {
				return toolText(
					"当前 MCP 进程启动在插件目录，未附带工作区路径；请传 cwd（当前项目路径）或 project，或显式传 allProjects: true 进行跨项目检索。",
					true,
				);
			}
			const harness = asStr(args.harness)?.toLowerCase() as RecallHarness | undefined;
			indexRecallSessions(paths.recallDbPath, {
				harness,
				lockPath: paths.recallLockPath,
				worktreeSuffixes: config.worktreeSuffixes,
				workspaceRoots: config.workspaceRoots,
				projectAliases: config.projectAliases,
			});
			const limit = Math.max(1, Math.min(30, Math.floor(asNum(args.limit) ?? 8)));
			const hits = recallSessions(paths.recallDbPath, {
				query,
				harness,
				project: projectKey,
				allProjects,
				since: asStr(args.since),
				until: asStr(args.until),
				limit,
				includeNoise: asBool(args.includeNoise),
				synonyms: config.synonyms,
			});
			if (hits.length === 0) {
				const hint = projectKey && !allProjects ? "（当前默认仅检索本项目与全局对话；如需跨项目请传 allProjects: true）" : "";
				return toolText(`未检索到匹配 "${query}" 的历史原话。${hint}`);
			}
			const lines = hits.map(h => {
				const shortId = h.sessionId.length > 26 ? h.sessionId.slice(0, 26) : h.sessionId;
				return `[${shortId} | ${h.harness} | proj=${h.project} | #${h.seq} ${h.role} | ${h.ts.slice(0, 10)}]\n  标题: ${h.title}\n  原话: ${h.snippet}`;
			});
			return toolText(`命中 ${hits.length} 条历史原话（可用 memory_show 展开）：\n\n${lines.join("\n\n")}`);
		}

		case "memory_show": {
			const sessionId = asStr(args.sessionId);
			if (!sessionId) return toolText("memory_show 需要 sessionId。", true);
			const allProjects = asBool(args.allProjects);
			indexRecallSessions(paths.recallDbPath, {
				lockPath: paths.recallLockPath,
				worktreeSuffixes: config.worktreeSuffixes,
				workspaceRoots: config.workspaceRoots,
				projectAliases: config.projectAliases,
			});
			const res = showSessionWindow(paths.recallDbPath, {
				idPrefix: sessionId,
				project: projectKey ?? (internalHostDir ? "__global_only__" : null),
				allProjects,
				around: asNum(args.around),
				window: asNum(args.window),
				offset: asNum(args.offset),
				limit: asNum(args.limit),
				full: asBool(args.full),
			});
			return toolText(res.message, !res.ok);
		}

		case "memory_remember": {
			if (worker) return toolText("当前是只读执行窗格（CLUE_ROLE=worker），不能写入记忆。", true);
			const kind = asStr(args.kind)?.toLowerCase();
			if (!isMemoryKind(kind)) return toolText("kind 必须是 preference | decision | pitfall。", true);
			const explicitScope = asStr(args.scope);
			if (internalHostDir && kind !== "preference" && !explicitScope && !projectKey) {
				return toolText(
					"当前 MCP 进程启动在插件目录，未附带工作区路径；保存项目决定/踩坑请传 cwd（当前项目路径）或显式指定 scope（项目名或 \"global\"）。",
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
				},
				{ defaultScope: projectKey, invoker },
			);
			return toolText(res.message, !res.ok);
		}

		case "memory_update": {
			if (worker) return toolText("当前是只读执行窗格（CLUE_ROLE=worker），不能修改记忆。", true);
			const id = asNum(args.id);
			if (!id || !Number.isInteger(id)) return toolText("memory_update 需要整数 id。", true);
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
					forcePin: false,
				},
				{ invoker },
			);
			return toolText(res.message, !res.ok);
		}

		case "memory_forget": {
			if (worker) return toolText("当前是只读执行窗格（CLUE_ROLE=worker），不能修改记忆。", true);
			const id = asNum(args.id);
			if (!id || !Number.isInteger(id)) return toolText("memory_forget 需要整数 id。", true);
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
			if (worker) return toolText("当前是只读执行窗格（CLUE_ROLE=worker），不能修改项目现状卡。", true);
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
			const data = buildReceiptData(paths, {
				project: projectKey,
				session: session || undefined,
				since: asStr(args.since),
			});
			return toolText(asBool(args.json) ? JSON.stringify(data, null, 2) : renderReceiptText(data));
		}

		case "memory_undo": {
			if (worker) return toolText("当前是只读执行窗格（CLUE_ROLE=worker），不能撤回记忆。", true);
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
			const action = asStr(args.action)?.toLowerCase() ?? "plan";
			if (action === "plan") {
				if (asBool(args.json)) {
					const plan = buildDreamPlan(config, paths, { cwd, projectKey });
					return toolText(
						JSON.stringify(
							{
								...plan.health,
								schemaVersion: plan.schemaVersion,
								actions: plan.actions,
								unreviewedSessions: plan.unreviewedSessions,
							},
							null,
							2,
						),
					);
				}
				return toolText(buildDreamPacket(config, paths, { full: asBool(args.full), cwd, projectKey }));
			}
			if (worker) return toolText("当前是只读执行窗格（CLUE_ROLE=worker），不能执行记忆整理。", true);
			if (action === "mark_done") {
				const meta = markDreamDone(paths, asStr(args.summary));
				return toolText(`已记录本次记忆体检完成时间：${meta.lastDreamAt}`);
			}
			if (action === "apply") {
				const indices = Array.isArray(args.indices)
					? args.indices.map(Number).filter(n => Number.isInteger(n) && n > 0)
					: undefined;
				const operations = Array.isArray(args.operations) ? (args.operations as MemoryBatchOperation[]) : undefined;
				const res = executeDreamPlan(config, paths, {
					invoker,
					indices,
					operations,
					markDone: asBool(args.markDone),
					forcePin: false,
				});
				return toolText(res.message, !res.ok);
			}
			return toolText(`未知 dream action：${action}（可选：plan | apply | mark_done）。`, true);
		}

		case "memory_pack": {
			if (worker) return toolText("当前是只读执行窗格（CLUE_ROLE=worker），不能导出迁移包。", true);
			const res = packMemoryBundle(config, paths, {
				outputPath: asStr(args.outputPath),
				includeAllRecall: asBool(args.includeAllRecall),
				includeConfig: args.includeConfig !== false,
				cwd,
			});
			return toolText(res.message, !res.ok);
		}

		case "memory_unpack": {
			if (worker) return toolText("当前是只读执行窗格（CLUE_ROLE=worker），不能导入迁移包。", true);
			const bundlePath = asStr(args.bundlePath);
			if (!bundlePath) return toolText("memory_unpack 需要提供 bundlePath。", true);
			const res = unpackMemoryBundle(config, paths, bundlePath, {
				invoker,
				dryRun: asBool(args.dryRun),
				importConfig: asBool(args.importConfig),
			});
			return toolText(res.message, !res.ok);
		}

		default:
			return toolText(`未知工具：${name}`, true);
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
			},
		};
	}

	if (req.method === "ping") {
		return { jsonrpc: "2.0", id, result: {} };
	}

	if (req.method === "tools/list") {
		return { jsonrpc: "2.0", id, result: { tools: listTools(isWorkerRole()) } };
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
				result: toolText(`工具执行失败：${err instanceof Error ? err.message : String(err)}`, true),
			};
		}
	}

	if (req.id === undefined) return null;
	return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${req.method}` } };
}

/**
 * Pure stdio MCP server (no background daemon, no ports): starts on demand when a client connects
 * and exits cleanly when stdin closes. Supports both newline-delimited JSON and Content-Length framing.
 */
export async function runMcpStdioServer(ctx: McpRuntimeContext): Promise<void> {
	let framing: "unknown" | "line" | "lsp" = "unknown";
	let buf = Buffer.alloc(0);

	const writeResponse = (res: JsonRpcResponse) => {
		const body = JSON.stringify(res);
		if (framing === "lsp") {
			const header = `Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n`;
			process.stdout.write(header + body);
		} else {
			process.stdout.write(`${body}\n`);
		}
	};

	const dispatch = (raw: string) => {
		const trimmed = raw.trim();
		if (!trimmed) return;
		try {
			const req = JSON.parse(trimmed) as JsonRpcRequest;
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
