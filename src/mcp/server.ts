import {
	addDraft,
	applyDrafts,
	dismissDrafts,
	dropDrafts,
	ensureClueStorage,
	evaluateMemoryHealth,
	formatDecisionGuidance,
	formatDismissedList,
	formatDraftList,
	formatIntentCard,
	formatNoteGuidance,
	formatPitfallGuidance,
	getProjectIntent,
	isWorkerRole,
	loadClueConfig,
	readDismissed,
	readDrafts,
	readHotMemoryView,
	recordHits,
	resolveProjectIdentity,
	searchLedger,
	skippedIntentSlots,
	undismissItems,
	type ClueConfig,
	type CluePaths,
	type DecisionRow,
	type DraftKind,
	type NoteRow,
	type PitfallRow,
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
}

function listTools(worker: boolean): McpToolDef[] {
	const readTools: McpToolDef[] = [
		{
			name: "memory_search",
			description:
				"Search the user's personal memory: pitfalls (verified root causes), key decisions, and notes. Separate alternative phrasings with | to search several wordings at once. Empty query lists recent rows.",
			inputSchema: {
				type: "object",
				properties: {
					query: { type: "string", description: 'Keywords or synonyms separated by |, e.g. "打包崩溃 | makensis bad_alloc"' },
					type: { type: "string", enum: ["all", "pitfall", "decision", "note"], description: "Filter by memory kind (default: all)" },
					project: { type: "string", description: "Optional project key override" },
					cwd: { type: "string", description: "Optional working directory to infer project from" },
					limit: { type: "number", description: "Max hits per kind (1-10, default 4)" },
					includeInactive: { type: "boolean", description: "Include superseded/reverted entries" },
				},
			},
		},
		{
			name: "memory_recall",
			description:
				"Search verbatim past conversations across all installed AI harnesses (OMP, AGY, Claude Code, Codex, Pi, OpenCode, Hermes). Use when recovering exact earlier wording or handing off across models.",
			inputSchema: {
				type: "object",
				properties: {
					query: { type: "string", description: "Search query in past conversations" },
					harness: { type: "string", enum: ["omp", "claude", "codex", "agy", "pi", "opencode", "hermes"] },
					project: { type: "string", description: "Optional project key filter" },
					cwd: { type: "string", description: "Optional working directory to infer project from" },
					since: { type: "string", description: 'Time window, e.g. "2d", "30d", or ISO date' },
					limit: { type: "number", description: "Max results (1-30, default 8)" },
					includeNoise: { type: "boolean", description: "Include low-priority/title sessions" },
				},
				required: ["query"],
			},
		},
		{
			name: "memory_show",
			description: "Read verbatim messages around a specific sequence number from a recalled conversation.",
			inputSchema: {
				type: "object",
				properties: {
					sessionId: { type: "string", description: "Session ID or unique prefix from memory_recall" },
					around: { type: "number", description: "Center message sequence number" },
					window: { type: "number", description: "Messages before and after `around` (default 4)" },
					offset: { type: "number", description: "Offset from start when `around` is omitted" },
					limit: { type: "number", description: "Max messages to show" },
					full: { type: "boolean", description: "Do not truncate long messages" },
				},
				required: ["sessionId"],
			},
		},
		{
			name: "memory_context",
			description:
				"Return the current project identity, profile/project hot memory, intent card, pending draft count, and health status.",
			inputSchema: {
				type: "object",
				properties: {
					cwd: { type: "string", description: "Working directory to resolve project identity" },
					project: { type: "string", description: "Explicit project key override" },
				},
			},
		},
	];

	if (worker) return readTools;

	const writeTools: McpToolDef[] = [
		{
			name: "memory_draft",
			description:
				"Park a proposed memory change in clue's draft box. Nothing is written until the user confirms and memory_apply runs. ALWAYS provide `summary` in 1-2 sentences of plain natural language for the user (no file paths, flags, PIDs, or jargon). Use `replaces` with old draft IDs when refining or merging an earlier draft.",
			inputSchema: {
				type: "object",
				properties: {
					kind: { type: "string", enum: ["note", "pitfall", "decision", "intent", "profile", "projects"] },
					op: { type: "string", enum: ["add", "update", "supersede", "verify", "revert", "delete", "set", "clear"] },
					id: { type: "number", description: "Target memory ID for update/supersede/verify/revert/delete" },
					summary: {
						type: "string",
						description: "Compact user-facing line in '短标题：一句直白要点' style (<=35 chars, no jargon/paths/PIDs)",
					},
					replaces: {
						type: "array",
						items: { type: "number" },
						description: "Existing draft IDs to replace/merge atomically when parking this draft",
					},
					cwd: { type: "string", description: "Working directory to infer project and workflow rules" },
					project: { type: "string" },
					tags: { type: "string", description: "Comma-separated synonyms/aliases to improve future search" },
					evidence: { type: "string" },
					pinned: { type: "boolean", description: "Lock this entry against routine AI edits" },
					forcePin: { type: "boolean", description: "Set true ONLY after user explicitly approves editing a pinned entry" },
					content: { type: "string" },
					symptom: { type: "string" },
					rootCause: { type: "string" },
					historicalFix: { type: "string" },
					rethinkHint: { type: "string" },
					topic: { type: "string" },
					decision: { type: "string" },
					rationale: { type: "string" },
					assumptions: { type: "string" },
					revisitWhen: { type: "string" },
					goal: { type: "string" },
					approach: { type: "string" },
					nonGoals: { type: "string" },
					checkpoint: { type: "string" },
					scope: { type: "string", description: "Section name for profile/projects curation" },
					operations: {
						type: "array",
						items: {
							type: "object",
							properties: {
								action: { type: "string", enum: ["add", "patch", "remove"] },
								section: { type: "string" },
								oldText: { type: "string" },
								expectedEntry: { type: "string" },
								forcePin: { type: "boolean" },
								content: { type: "string" },
							},
							required: ["action"],
						},
					},
				},
				required: ["kind"],
			},
		},
		{
			name: "memory_drafts",
			description:
				"Inspect pending drafts (grouped with plain-language summaries), drop unwanted drafts, or permanently dismiss ('don't suggest again') drafts.",
			inputSchema: {
				type: "object",
				properties: {
					action: {
						type: "string",
						enum: ["list", "drop", "dismiss", "list_dismissed", "undismiss"],
						description: "Default: list",
					},
					selector: { type: "string", description: 'Draft or dismissed IDs separated by spaces, or "all"' },
					reason: { type: "string", description: "Optional reason when dismissing" },
					showTechnical: { type: "boolean", description: "Include technical diff preview lines when listing" },
				},
			},
		},
		{
			name: "memory_apply",
			description:
				"Commit user-approved drafts into personal memory as ONE git commit and return the receipt verbatim. NEVER call this unless the user explicitly confirmed which drafts to write.",
			inputSchema: {
				type: "object",
				properties: {
					selector: { type: "string", description: 'Confirmed draft IDs (e.g. "1 3") or "all"' },
					confirmedByUser: {
						type: "boolean",
						description: "Must be true, confirming the user explicitly approved these drafts in this conversation",
					},
				},
				required: ["selector", "confirmedByUser"],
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

function callTool(name: string, args: Record<string, unknown>, ctx: McpRuntimeContext) {
	const worker = isWorkerRole();
	const { config, paths } = resolveEnv(ctx);
	const cwd = asStr(args.cwd) ?? ctx.defaultCwd ?? process.cwd();
	const identity = resolveProjectIdentity(cwd, config.workspaceRoots);
	const projectKey = asStr(args.project)?.toLowerCase() ?? identity.projectKey;

	if (name === "memory_search") {
		const query = typeof args.query === "string" ? args.query.trim() : "";
		const type = (asStr(args.type) ?? "all").toLowerCase();
		const limit = Math.max(1, Math.min(10, Math.floor(asNum(args.limit) ?? 4)));
		const includeInactive = asBool(args.includeInactive);
		const want = (k: string) => type === "all" || type === k;

		const decisions = want("decision") ? searchLedger<DecisionRow>(paths, "decision", query, projectKey, limit, includeInactive) : [];
		const pitfalls = want("pitfall") ? searchLedger<PitfallRow>(paths, "pitfall", query, projectKey, limit, includeInactive) : [];
		const notes = want("note") ? searchLedger<NoteRow>(paths, "note", query, projectKey, limit, includeInactive) : [];
		if (query) {
			recordHits(paths, [
				...decisions.map(r => `decision:${r.id}`),
				...pitfalls.map(r => `pitfall:${r.id}`),
				...notes.map(r => `note:${r.id}`),
			]);
		}
		const parts = [
			...(decisions.length ? [formatDecisionGuidance(decisions)] : []),
			...(pitfalls.length ? [formatPitfallGuidance(pitfalls)] : []),
			...(notes.length ? [formatNoteGuidance(notes)] : []),
		];
		return toolText(parts.join("\n\n") || "未检索到匹配的记忆（可换几种说法用 | 分隔再查）。");
	}

	if (name === "memory_recall") {
		const query = asStr(args.query) ?? "";
		if (!query) return toolText("memory_recall 需要非空的 query。", true);
		const harness = asStr(args.harness)?.toLowerCase() as RecallHarness | undefined;
		indexRecallSessions(paths.recallDbPath, {
			harness,
			lockPath: paths.recallLockPath,
			worktreeSuffixes: config.worktreeSuffixes,
			workspaceRoots: config.workspaceRoots,
		});
		const limit = Math.max(1, Math.min(30, Math.floor(asNum(args.limit) ?? 8)));
		const hits = recallSessions(paths.recallDbPath, {
			query,
			harness,
			project: asStr(args.project)?.toLowerCase() ?? projectKey,
			since: asStr(args.since),
			limit,
			includeNoise: asBool(args.includeNoise),
		});
		if (hits.length === 0) return toolText(`未检索到匹配 "${query}" 的历史原始对话。`);
		const lines = [`🔎 历史会话召回（命中 ${hits.length} 条；可用 memory_show 展开前后文）：`];
		for (const h of hits) {
			const shortId = h.sessionId.length > 26 ? h.sessionId.slice(0, 26) : h.sessionId;
			lines.push(
				"",
				`[${shortId} | ${h.harness} | proj=${h.project} | #${h.seq} ${h.role} | ${h.ts.slice(0, 10)}]`,
				`  标题: ${h.title}`,
				`  原话: ${h.snippet}`,
			);
		}
		return toolText(lines.join("\n"));
	}

	if (name === "memory_show") {
		const idPrefix = asStr(args.sessionId) ?? "";
		if (!idPrefix) return toolText("memory_show 需要 sessionId。", true);
		indexRecallSessions(paths.recallDbPath, {
			lockPath: paths.recallLockPath,
			worktreeSuffixes: config.worktreeSuffixes,
			workspaceRoots: config.workspaceRoots,
		});
		const res = showSessionWindow(paths.recallDbPath, {
			idPrefix,
			around: asNum(args.around),
			window: asNum(args.window),
			offset: asNum(args.offset),
			limit: asNum(args.limit),
			full: asBool(args.full),
		});
		return toolText(res.message, !res.ok);
	}

	if (name === "memory_context") {
		const view = readHotMemoryView(config, paths, projectKey);
		const card = getProjectIntent(paths.intentsPath, projectKey);
		const drafts = worker ? [] : readDrafts(paths);
		const health = evaluateMemoryHealth(config, paths, projectKey, cwd);
		const lines = [
			`项目识别：${projectKey ?? "(无)"}${identity.remoteKey ? `（远程：${identity.remoteKey}）` : ""}`,
			`记忆目录：${paths.home} | 待确认草稿：${drafts.length} 条 | 健康：${health.status === "healthy" ? "健康" : health.reasons.join("；")}`,
			"",
			view.formatted,
			...(card ? ["", `=== 项目意图卡 (${card.project}) ===`, formatIntentCard(card)] : []),
		];
		return toolText(lines.join("\n"));
	}

	if (worker) {
		return toolText("当前是只读执行窗格（CLUE_ROLE=worker），不能使用草稿或写入工具。", true);
	}

	if (name === "memory_draft") {
		const kind = asStr(args.kind) as DraftKind | undefined;
		if (!kind) return toolText("memory_draft 需要指定 kind。", true);
		const { kind: _k, cwd: _c, replaces, ...rest } = args;
		const req =
			kind === "profile" || kind === "projects"
				? { ...rest, target: kind }
				: kind === "intent"
					? { ...rest, op: rest.op ?? "set" }
					: { ...rest, op: rest.op ?? "add" };
		const replaceIds = Array.isArray(replaces) ? replaces.map(Number).filter(n => Number.isInteger(n) && n > 0) : undefined;
		const res = addDraft(config, paths, kind, req as Parameters<typeof addDraft>[3], {
			projectKey,
			harness: ctx.harness || "mcp",
			session: ctx.session || "",
			skipSlots: skippedIntentSlots(config, cwd),
			replaces: replaceIds,
		});
		return toolText(res.message, !res.ok);
	}

	if (name === "memory_drafts") {
		const action = (asStr(args.action) ?? "list").toLowerCase();
		if (action === "list") {
			const showTechnical = asBool(args.showTechnical);
			return toolText(formatDraftList(readDrafts(paths), { grouped: !showTechnical, showTechnical }));
		}
		if (action === "list_dismissed") {
			return toolText(formatDismissedList(readDismissed(paths)));
		}
		const selector = asStr(args.selector) ?? "";
		if (!selector) return toolText(`memory_drafts (${action}) 需要 selector（编号或 all）。`, true);
		if (action === "drop") {
			const res = dropDrafts(paths, selector);
			return toolText(res.message, !res.ok);
		}
		if (action === "dismiss") {
			const res = dismissDrafts(paths, selector, asStr(args.reason));
			return toolText(res.message, !res.ok);
		}
		if (action === "undismiss") {
			const res = undismissItems(paths, selector);
			return toolText(res.message, !res.ok);
		}
		return toolText(`未知 action：${action}`, true);
	}

	if (name === "memory_apply") {
		if (args.confirmedByUser !== true) {
			return toolText("拒绝写入：memory_apply 必须在用户明确同意后才能调用（confirmedByUser 必须为 true）。", true);
		}
		const selector = asStr(args.selector) ?? "";
		if (!selector) return toolText("memory_apply 需要 selector（已确认的草稿编号或 all）。", true);
		const res = applyDrafts(config, paths, selector, { harness: ctx.harness || "mcp", session: ctx.session || "" });
		return toolText(res.message, !res.ok);
	}

	return toolText(`未知工具：${name}`, true);
}

/** Pure JSON-RPC 2.0 handler for MCP stdio server (also directly unit-testable). */
export function handleMcpMessage(msg: JsonRpcRequest, ctx: McpRuntimeContext): JsonRpcResponse | null {
	const hasId = msg.id !== undefined;
	const id = msg.id ?? null;
	const method = msg.method ?? "";

	// Notifications have no id and expect no response.
	if (!hasId) return null;

	if (method === "initialize") {
		const clientVer = typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : "2024-11-05";
		return {
			jsonrpc: "2.0",
			id,
			result: {
				protocolVersion: clientVer,
				capabilities: { tools: { listChanged: false } },
				serverInfo: { name: "clue", version: ctx.version },
			},
		};
	}

	if (method === "ping") {
		return { jsonrpc: "2.0", id, result: {} };
	}

	if (method === "tools/list") {
		return { jsonrpc: "2.0", id, result: { tools: listTools(isWorkerRole()) } };
	}

	if (method === "tools/call") {
		const name = typeof msg.params?.name === "string" ? msg.params.name : "";
		const toolArgs = (msg.params?.arguments && typeof msg.params.arguments === "object"
			? msg.params.arguments
			: {}) as Record<string, unknown>;
		if (!name) {
			return { jsonrpc: "2.0", id, error: { code: -32602, message: "Missing tool name" } };
		}
		try {
			return { jsonrpc: "2.0", id, result: callTool(name, toolArgs, ctx) };
		} catch (err) {
			return {
				jsonrpc: "2.0",
				id,
				result: toolText(`执行失败：${err instanceof Error ? err.message : String(err)}`, true),
			};
		}
	}

	return {
		jsonrpc: "2.0",
		id,
		error: { code: -32601, message: `Method not found: ${method}` },
	};
}

/**
 * Run a zero-dependency local stdio MCP server. Supports both newline-delimited JSON-RPC
 * (standard MCP stdio transport) and Content-Length LSP framing automatically.
 */
export async function runMcpStdioServer(ctx: McpRuntimeContext): Promise<void> {
	let buffer = Buffer.alloc(0);
	let useContentLength = false;

	const send = (res: JsonRpcResponse) => {
		const json = JSON.stringify(res);
		try {
			if (useContentLength) {
				const bytes = Buffer.byteLength(json, "utf8");
				process.stdout.write(`Content-Length: ${bytes}\r\n\r\n${json}`);
			} else {
				process.stdout.write(`${json}\n`);
			}
		} catch (err) {
			if ((err as NodeJS.ErrnoException)?.code === "EPIPE") process.exit(0);
			throw err;
		}
	};

	const processMessage = (rawJson: string) => {
		const trimmed = rawJson.trim();
		if (!trimmed) return;
		try {
			const req = JSON.parse(trimmed) as JsonRpcRequest;
			const res = handleMcpMessage(req, ctx);
			if (res) send(res);
		} catch (err) {
			send({
				jsonrpc: "2.0",
				id: null,
				error: { code: -32700, message: `Parse error: ${err instanceof Error ? err.message : String(err)}` },
			});
		}
	};

	const drain = () => {
		while (buffer.length > 0) {
			const headStr = buffer.subarray(0, Math.min(buffer.length, 64)).toString("utf8");
			if (/^Content-Length:/i.test(headStr)) {
				useContentLength = true;
				const sepIdx = buffer.indexOf("\r\n\r\n");
				if (sepIdx === -1) return;
				const header = buffer.subarray(0, sepIdx).toString("utf8");
				const lenMatch = header.match(/Content-Length:\s*(\d+)/i);
				if (!lenMatch) {
					buffer = buffer.subarray(sepIdx + 4);
					continue;
				}
				const len = Number.parseInt(lenMatch[1]!, 10);
				const bodyStart = sepIdx + 4;
				if (buffer.length < bodyStart + len) return;
				const body = buffer.subarray(bodyStart, bodyStart + len).toString("utf8");
				buffer = buffer.subarray(bodyStart + len);
				processMessage(body);
				continue;
			}
			const nlIdx = buffer.indexOf("\n");
			if (nlIdx === -1) return;
			const line = buffer.subarray(0, nlIdx).toString("utf8");
			buffer = buffer.subarray(nlIdx + 1);
			processMessage(line);
		}
	};

	for await (const chunk of process.stdin) {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		buffer = Buffer.concat([buffer, buf]);
		drain();
	}
	if (buffer.length > 0) {
		processMessage(buffer.toString("utf8"));
	}
}
