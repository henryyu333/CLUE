import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { ensureClueStorage, loadClueConfig, readBriefStore, readMemories, rememberMemory } from "../src/core/index.ts";
import { handleMcpRequest, type McpRuntimeContext } from "../src/mcp/server.ts";
import { recallSessions } from "../src/recall/index.ts";

function makeTempEnv() {
	const dir = mkdtempSync(join(tmpdir(), "clue-mcp-"));
	const config = loadClueConfig(dir);
	const paths = ensureClueStorage(config);
	const ctx: McpRuntimeContext = {
		version: "0.9.0",
		explicitHome: dir,
		defaultCwd: "/tmp/workspace/demo",
		harness: "mcp",
		session: "mcp-s1",
	};
	return {
		dir,
		paths,
		ctx,
		cleanup: () => rmSync(dir, { recursive: true, force: true }),
	};
}

describe("clue stdio MCP server (v0.9)", () => {
	test("initialize, list tools, remember, get, search, plain-text receipt, and undo end-to-end", () => {
		const { paths, ctx, cleanup } = makeTempEnv();
		try {
			const init = handleMcpRequest({ jsonrpc: "2.0", id: 1, method: "initialize" }, ctx);
			expect((init?.result as { serverInfo: { name: string } }).serverInfo.name).toBe("clue");

			const toolsRes = handleMcpRequest({ jsonrpc: "2.0", id: 2, method: "tools/list" }, ctx);
			const names = ((toolsRes?.result as { tools: Array<{ name: string }> }).tools).map(t => t.name);
			expect(names).toContain("memory_get");
			expect(names).toContain("memory_remember");
			expect(names).toContain("memory_update");
			expect(names).toContain("memory_forget");
			expect(names).toContain("memory_brief");
			expect(names).toContain("memory_receipt");
			expect(names).toContain("memory_undo");
			expect(names).not.toContain("memory_draft");

			// Remember
			const addRes = handleMcpRequest(
				{
					jsonrpc: "2.0",
					id: 3,
					method: "tools/call",
					params: {
						name: "memory_remember",
						arguments: {
							kind: "decision",
							title: "统一单卡片记忆结构",
							body: "底层统一成单表结构，外部界面只画一种卡片。",
							tags: ["ui", "schema"],
						},
					},
				},
				ctx,
			);
			const addText = (addRes?.result as { content: Array<{ text: string }> }).content[0]!.text;
			expect(addText).toContain("已记住 #1");
			expect(readMemories(paths)).toHaveLength(1);

			// Get by ID
			const getRes = handleMcpRequest(
				{ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "memory_get", arguments: { ids: [1] } } },
				ctx,
			);
			expect((getRes?.result as { content: Array<{ text: string }> }).content[0]!.text).toContain("外部界面只画一种卡片");

			// Plain-language receipt (no SVG/table clutter)
			const recRes = handleMcpRequest(
				{ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "memory_receipt", arguments: {} } },
				ctx,
			);
			const recText = (recRes?.result as { content: Array<{ text: string }> }).content[0]!.text;
			expect(recText).toContain("本次记住 1 条");
			expect(recText).toContain("统一单卡片记忆结构");
			expect(recText).not.toContain("<svg");

			// Structured JSON receipt
			const recJsonRes = handleMcpRequest(
				{ jsonrpc: "2.0", id: 55, method: "tools/call", params: { name: "memory_receipt", arguments: { format: "json" } } },
				ctx,
			);
			const parsed = JSON.parse((recJsonRes?.result as { content: Array<{ text: string }> }).content[0]!.text) as {
				schemaVersion: number;
				changes: unknown[];
			};
			expect(parsed.schemaVersion).toBe(2);
			expect(parsed.changes).toHaveLength(1);

			// Undo session
			const undoRes = handleMcpRequest(
				{ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "memory_undo", arguments: { scope: "session" } } },
				ctx,
			);
			expect((undoRes?.result as { content: Array<{ text: string }> }).content[0]!.text).toContain("已整批撤回");
			expect(readMemories(paths)).toHaveLength(0);
		} finally {
			cleanup();
		}
	});

	test("worker hides write tools and rejects direct memory and brief calls", () => {
		const { paths, ctx, cleanup } = makeTempEnv();
		const prev = process.env.CLUE_ROLE;
		process.env.CLUE_ROLE = "worker";
		try {
			const toolsRes = handleMcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" }, ctx);
			const names = ((toolsRes?.result as { tools: Array<{ name: string }> }).tools).map(t => t.name);
			expect(names).toEqual([
				"memory_get",
				"memory_search",
				"memory_context",
				"memory_trace",
				"memory_recall",
				"memory_show",
				"memory_receipt",
			]);

			const blocked = handleMcpRequest(
				{
					jsonrpc: "2.0",
					id: 2,
					method: "tools/call",
					params: { name: "memory_remember", arguments: { kind: "decision", title: "x", body: "y" } },
				},
				ctx,
			);
			expect((blocked?.result as { isError?: boolean }).isError).toBe(true);
			const brief = handleMcpRequest({
				jsonrpc: "2.0", id: 3, method: "tools/call",
				params: { name: "memory_brief", arguments: { project: "demo", goal: "blocked" } },
			}, { ...ctx, profile: "compact" });
			expect(toolTextOf(brief)).toContain("只读");
			expect(readMemories(paths)).toEqual([]);
			expect(readBriefStore(paths.briefsPath)).toEqual({});
		} finally {
			if (prev === undefined) delete process.env.CLUE_ROLE;
			else process.env.CLUE_ROLE = prev;
			cleanup();
		}
	});

	test("end-to-end stdio subprocess answers newline-delimited JSON-RPC", () => {
		const { dir, cleanup } = makeTempEnv();
		try {
			const initReq = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
			const listReq = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
			const out = execFileSync("bun", ["src/cli.ts", "mcp", "--home", dir], {
				cwd: process.cwd(),
				input: `${initReq}\n${listReq}\n`,
				encoding: "utf8",
			});
			const lines = out.trim().split("\n").map(l => JSON.parse(l) as { id: number; result?: Record<string, unknown> });
			expect(lines.map(l => l.id)).toEqual([1, 2]);
			expect(Array.isArray(lines[1]?.result?.tools)).toBe(true);
		} finally {
			cleanup();
		}
	});

	test("hardened MCP blocks AI edits to pinned entries even with forcePin and hides forcePin from schema", () => {
		const { dir, paths, ctx, cleanup } = makeTempEnv();
		try {
			const config = loadClueConfig(dir);
			const pinnedRes = rememberMemory(
				config,
				paths,
				{ kind: "preference", title: "不可改红线", body: "永远不要由 AI 篡改这条铁律。", pinned: true },
				{ invoker: { harness: "cli", session: "human" } },
			);
			expect(pinnedRes.ok).toBe(true);

			const listRes = handleMcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" }, ctx);
			const tools = (listRes?.result as { tools: Array<{ name: string; inputSchema: { properties?: Record<string, unknown> } }> }).tools;
			const updTool = tools.find(t => t.name === "memory_update");
			const fgtTool = tools.find(t => t.name === "memory_forget");
			expect(updTool?.inputSchema.properties?.forcePin).toBeUndefined();
			expect(fgtTool?.inputSchema.properties?.forcePin).toBeUndefined();
			expect(tools.some(t => t.name === "memory_pin")).toBe(false);

			// Adversarial attempt to pass forcePin: true via MCP must be rejected
			const evilUpd = handleMcpRequest(
				{
					jsonrpc: "2.0",
					id: 2,
					method: "tools/call",
					params: { name: "memory_update", arguments: { id: 1, body: "被篡改了", forcePin: true } },
				},
				ctx,
			);
			expect((evilUpd?.result as { isError?: boolean }).isError).toBe(true);
			expect(readMemories(paths)[0]?.body).toBe("永远不要由 AI 篡改这条铁律。");

			const evilForget = handleMcpRequest(
				{
					jsonrpc: "2.0",
					id: 3,
					method: "tools/call",
					params: { name: "memory_forget", arguments: { id: 1, forcePin: true } },
				},
				ctx,
			);
			expect((evilForget?.result as { isError?: boolean }).isError).toBe(true);
			expect(readMemories(paths)[0]?.status).toBe("active");
		} finally {
			cleanup();
		}
	});

	test("protects plugin-dir MCP hosts (e.g. AGY) from misidentifying project as clue, and supports supersededBy + memory_dream", () => {
		const { dir, paths, cleanup } = makeTempEnv();
		const home = homedir();
		const pluginCwd = join(home, ".gemini", "config", "plugins", "clue");
		const agyCtx = { version: "0.11.0", explicitHome: dir, defaultCwd: pluginCwd, harness: "agy", session: "agy-s1" };
		try {
			// memory_context must NOT claim Project: clue
			const ctxRes = handleMcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_context", arguments: {} } }, agyCtx);
			const ctxText = (ctxRes?.result as { content: Array<{ text: string }> }).content[0]!.text;
			expect(ctxText).toContain("Project: unknown");
			expect(ctxText).not.toContain("Project: clue");

			// memory_remember without cwd or scope must refuse project-scoped decision/pitfall
			const blockedWrite = handleMcpRequest(
				{
					jsonrpc: "2.0",
					id: 2,
					method: "tools/call",
					params: { name: "memory_remember", arguments: { kind: "pitfall", title: "缺少目录", body: "不应默默写进 clue。" } },
				},
				agyCtx,
			);
			expect((blockedWrite?.result as { isError?: boolean }).isError).toBe(true);

			// Passing cwd lets it save under the real project
			const okWrite = handleMcpRequest(
				{
					jsonrpc: "2.0",
					id: 3,
					method: "tools/call",
					params: {
						name: "memory_remember",
						arguments: { kind: "decision", cwd: "/tmp/workspace/nebula", title: "nebula 用统一日志格式", body: "nebula 全服务输出 JSON 日志。" },
					},
				},
				agyCtx,
			);
			expect((okWrite?.result as { isError?: boolean }).isError).toBeUndefined();
			expect(readMemories(paths)[0]?.scope).toBe("nebula");

			// memory_recall without cwd/project/allProjects refuses instead of leaking across projects
			const blockedRecall = handleMcpRequest(
				{
					jsonrpc: "2.0",
					id: 4,
					method: "tools/call",
					params: { name: "memory_recall", arguments: { query: "日志" } },
				},
				agyCtx,
			);
			expect((blockedRecall?.result as { isError?: boolean }).isError).toBe(true);

			// Add a mis-scoped global pitfall for nebula + test memory_dream plan/apply + supersededBy
			handleMcpRequest(
				{
					jsonrpc: "2.0",
					id: 5,
					method: "tools/call",
					params: {
						name: "memory_remember",
						arguments: {
							kind: "pitfall",
							scope: "global",
							title: "nebula 启动端口冲突",
							body: "nebula 调试端口与本地代理冲突。",
							tags: ["nebula"],
						},
					},
				},
				agyCtx,
			);
			const dreamPlan = handleMcpRequest(
				{ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "memory_dream", arguments: { action: "plan", format: "json" } } },
				agyCtx,
			);
			const parsedPlan = JSON.parse((dreamPlan?.result as { content: Array<{ text: string }> }).content[0]!.text) as {
				schemaVersion: number;
				actions: Array<{ index: number; type: string; id: number; toScope?: string }>;
			};
			expect(parsedPlan.schemaVersion).toBe(2);
			expect(parsedPlan.actions.some(a => a.type === "rescope" && a.id === 2 && a.toScope === "nebula")).toBe(true);

			// An empty or malformed selection must never turn into "apply everything".
			for (const bad of [{ operations: [] }, { operations: "merge" }, { indices: [] }, { indices: "1" }]) {
				const refused = handleMcpRequest(
					{ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "memory_dream", arguments: { action: "apply", ...bad } } },
					agyCtx,
				);
				expect((refused?.result as { isError?: boolean }).isError).toBe(true);
			}
			expect(readMemories(paths).find(r => r.id === 2)?.scope).toBe("global");

			const dreamApply = handleMcpRequest(
				{ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "memory_dream", arguments: { action: "apply", indices: [1] } } },
				agyCtx,
			);
			expect((dreamApply?.result as { isError?: boolean }).isError).toBeUndefined();
			expect(readMemories(paths).find(r => r.id === 2)?.scope).toBe("nebula");

			// memory_forget with supersededBy
			const fgt = handleMcpRequest(
				{ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "memory_forget", arguments: { id: 2, supersededBy: 1 } } },
				agyCtx,
			);
			expect((fgt?.result as { isError?: boolean }).isError).toBeUndefined();
			expect(readMemories(paths).find(r => r.id === 2)?.superseded_by).toBe(1);
		} finally {
			cleanup();
		}
	});

	test("v0.13 alwaysLoaded read tools, quiet session trace, and MCP pack/unpack round-trip", () => {
		const src = makeTempEnv();
		const dst = makeTempEnv();
		try {
			const toolsRes = handleMcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" }, src.ctx);
			const tools = (toolsRes?.result as { tools: Array<{ name: string; _meta?: { alwaysLoaded?: boolean } }> }).tools;
			for (const alwaysName of ["memory_get", "memory_search", "memory_recall", "memory_show"]) {
				const found = tools.find(t => t.name === alwaysName);
				expect(found?._meta?.alwaysLoaded).toBe(true);
			}
			expect(tools.some(t => t.name === "memory_trace")).toBe(true);
			expect(tools.some(t => t.name === "memory_pack")).toBe(true);
			expect(tools.some(t => t.name === "memory_unpack")).toBe(true);

			handleMcpRequest(
				{
					jsonrpc: "2.0",
					id: 2,
					method: "tools/call",
					params: {
						name: "memory_remember",
						arguments: {
							kind: "pitfall",
							title: "打包路径含中文导致失败",
							body: "旧脚本未处理 UTF-8 路径，路径带中文会截断失败。",
							tags: ["构建", "编译", "发布"],
						},
					},
				},
				src.ctx,
			);

			// Search by synonym tag and verify silent trace captures it
			const searchRes = handleMcpRequest(
				{ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "memory_search", arguments: { query: "构建失败" } } },
				src.ctx,
			);
			expect((searchRes?.result as { content: Array<{ text: string }> }).content[0]!.text).toContain("打包路径含中文导致失败");

			const traceRes = handleMcpRequest(
				{ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "memory_trace", arguments: { format: "json" } } },
				src.ctx,
			);
			const trace = JSON.parse((traceRes?.result as { content: Array<{ text: string }> }).content[0]!.text) as {
				readMemories: Array<{ id: number; title: string }>;
			};
			expect(trace.readMemories.map(m => m.id)).toContain(1);

			// Pack from src and unpack into dst via MCP
			const bundlePath = join(src.dir, "portable.cluepack.gz");
			const packRes = handleMcpRequest(
				{ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "memory_pack", arguments: { outputPath: bundlePath } } },
				src.ctx,
			);
			expect((packRes?.result as { isError?: boolean }).isError).toBeUndefined();

			const unpackRes = handleMcpRequest(
				{ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "memory_unpack", arguments: { bundlePath } } },
				dst.ctx,
			);
			expect((unpackRes?.result as { isError?: boolean }).isError).toBeUndefined();
			expect(readMemories(dst.paths)).toHaveLength(1);
			expect(readMemories(dst.paths)[0]!.title).toBe("打包路径含中文导致失败");
		} finally {
			src.cleanup();
			dst.cleanup();
		}
	});
});

function restoreEnv(key: string, value: string | undefined): void {
	if (value === undefined) delete process.env[key];
	else process.env[key] = value;
}

function toolTextOf(res: { result?: unknown } | null): string {
	const result = res?.result as { content?: Array<{ text?: string }> } | undefined;
	return result?.content?.[0]?.text ?? "";
}

describe("v0.1.3 MCP protocol upgrades", () => {
	test("publishes standard annotations, dual alwaysLoad meta, schema updates, and compact profiles", () => {
		const { ctx, cleanup } = makeTempEnv();
		const prevRole = process.env.CLUE_ROLE;
		const prevProfile = process.env.CLUE_MCP_TOOLS;
		try {
			delete process.env.CLUE_ROLE;
			delete process.env.CLUE_MCP_TOOLS;
			interface ListingTool {
				name: string;
				annotations?: Record<string, unknown>;
				_meta?: Record<string, unknown>;
				inputSchema: { properties?: Record<string, Record<string, unknown>> };
			}
			const list = (runtime: McpRuntimeContext = ctx): ListingTool[] => {
				const res = handleMcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" }, runtime);
				const result = res?.result as { tools: ListingTool[] };
				return result.tools;
			};
			const tools = list();
			const byName = new Map(tools.map(tool => [tool.name, tool]));
			const readExpected = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
			for (const name of [
				"memory_get",
				"memory_search",
				"memory_context",
				"memory_trace",
				"memory_recall",
				"memory_show",
				"memory_receipt",
			]) {
				expect(byName.get(name)?.annotations).toEqual(readExpected);
			}
			const baseWrite = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
			const writeExpected: Record<string, Record<string, unknown>> = {
				memory_remember: baseWrite,
				memory_update: baseWrite,
				memory_forget: { ...baseWrite, destructiveHint: true },
				memory_brief: { ...baseWrite, idempotentHint: true },
				memory_undo: { ...baseWrite, destructiveHint: true },
				memory_dream: { ...baseWrite, destructiveHint: true },
				memory_pack: baseWrite,
				memory_unpack: { ...baseWrite, destructiveHint: true },
			};
			for (const [name, expected] of Object.entries(writeExpected)) {
				expect(byName.get(name)?.annotations).toEqual(expected);
			}
			for (const name of ["memory_get", "memory_search", "memory_recall", "memory_show"]) {
				expect(byName.get(name)?._meta).toEqual({ alwaysLoaded: true, "anthropic/alwaysLoad": true });
			}

			const searchProps = byName.get("memory_search")?.inputSchema.properties ?? {};
			expect(searchProps.strictScope).toEqual({ type: "boolean" });
			const recallProps = byName.get("memory_recall")?.inputSchema.properties ?? {};
			expect(recallProps.until).toEqual({ type: "string" });
			expect(recallProps.harness).toEqual({
				type: "string",
				description:
					"Optional harness filter, e.g. claude, codex, cursor, zed, goose, gemini, cline, roo, agy, omp, pi, opencode, hermes",
			});
			const recallHarness = recallProps.harness ?? {};
			expect("enum" in recallHarness).toBe(false);
			for (const name of ["memory_remember", "memory_update"]) {
				const props = byName.get(name)?.inputSchema.properties ?? {};
				expect(props.aliases).toEqual({ type: "array", items: { type: "string" } });
				expect(props.expiresAt).toEqual({ type: "string" });
			}

			const compactExpected = [
				"memory_get",
				"memory_search",
				"memory_recall",
				"memory_show",
				"memory_remember",
				"memory_update",
				"memory_forget",
				"memory_brief",
				"memory_undo",
			];
			expect(list({ ...ctx, profile: "compact" }).map(tool => tool.name)).toEqual(compactExpected);

			process.env.CLUE_MCP_TOOLS = "compact";
			expect(list().map(tool => tool.name)).toEqual(compactExpected);
			delete process.env.CLUE_MCP_TOOLS;

			process.env.CLUE_ROLE = "worker";
			expect(list({ ...ctx, profile: "compact" }).map(tool => tool.name)).toEqual([
				"memory_get",
				"memory_search",
				"memory_recall",
				"memory_show",
			]);
			expect(list().map(tool => tool.name)).toEqual([
				"memory_get",
				"memory_search",
				"memory_context",
				"memory_trace",
				"memory_recall",
				"memory_show",
				"memory_receipt",
			]);
		} finally {
			restoreEnv("CLUE_ROLE", prevRole);
			restoreEnv("CLUE_MCP_TOOLS", prevProfile);
			cleanup();
		}
	});

	test("initialize instructions adapt across clean, hook, and MCP-only channels with truncation", () => {
		const { dir, paths, ctx, cleanup } = makeTempEnv();
		const prev = {
			mode: process.env.CLUE_MODE,
			clean: process.env.CLUE_CLEAN,
			boot: process.env.CLUE_BOOT_CHANNEL,
			role: process.env.CLUE_ROLE,
		};
		try {
			delete process.env.CLUE_MODE;
			delete process.env.CLUE_CLEAN;
			delete process.env.CLUE_BOOT_CHANNEL;
			delete process.env.CLUE_ROLE;
			const config = loadClueConfig(dir);
			const pinned = rememberMemory(
				config,
				paths,
				{
					kind: "preference",
					scope: "global",
					title: "核心注入规则",
					body: "PINNED_CORE_INSTRUCTION_4c1",
					boundary: "适用于所有工作",
					pinned: true,
				},
				{ invoker: { harness: "cli", session: "human" } },
			);
			expect(pinned.ok).toBe(true);

			const initInstructions = (overrides: Partial<McpRuntimeContext>): string => {
				const res = handleMcpRequest(
					{ jsonrpc: "2.0", id: 1, method: "initialize" },
					{ ...ctx, ...overrides },
				);
				const result = res?.result as { instructions?: unknown };
				return typeof result?.instructions === "string" ? result.instructions : "";
			};

			const mcpOnly = initInstructions({ harness: "cursor" });
			expect(mcpOnly).toContain("PINNED_CORE_INSTRUCTION_4c1");
			expect(mcpOnly).toContain("memory_get");
			expect(mcpOnly.length).toBeLessThanOrEqual(1500);

			const hookInferred = initInstructions({ harness: "claude" });
			expect(hookInferred.length).toBeLessThanOrEqual(300);
			expect(hookInferred).not.toContain("PINNED_CORE_INSTRUCTION_4c1");
			expect(hookInferred).toContain("memory_get");
			expect(hookInferred.toLowerCase()).toContain("hook");

			const explicitMcp = initInstructions({ harness: "claude", bootChannel: "mcp" });
			expect(explicitMcp).toContain("PINNED_CORE_INSTRUCTION_4c1");
			expect(explicitMcp.length).toBeLessThanOrEqual(1500);

			process.env.CLUE_BOOT_CHANNEL = "hook";
			const envHook = initInstructions({ harness: "cursor" });
			expect(envHook.length).toBeLessThanOrEqual(300);
			expect(envHook).not.toContain("PINNED_CORE_INSTRUCTION_4c1");

			process.env.CLUE_BOOT_CHANNEL = "mcp";
			const envMcp = initInstructions({ harness: "claude" });
			expect(envMcp).toContain("PINNED_CORE_INSTRUCTION_4c1");
			delete process.env.CLUE_BOOT_CHANNEL;

			process.env.CLUE_MODE = "clean";
			const clean = initInstructions({ harness: "cursor" });
			expect(clean.length).toBeLessThanOrEqual(300);
			expect(clean).not.toContain("PINNED_CORE_INSTRUCTION_4c1");
			expect(clean.toLowerCase()).toContain("clean");
			delete process.env.CLUE_MODE;

			// Large pinned core must be hard-truncated under the 1,500-char MCP limit.
			writeFileSync(join(dir, "clue.config.json"), JSON.stringify({ limits: { bootCoreChars: 4000 } }));
			for (let i = 0; i < 4; i++) {
				const long = rememberMemory(
					loadClueConfig(dir),
					paths,
					{
						kind: "preference",
						scope: "global",
						title: `长置顶规则${i}`,
						body: `LONG_${i}_${"x".repeat(390)}`,
						pinned: true,
					},
					{ invoker: { harness: "cli", session: "human" } },
				);
				expect(long.ok).toBe(true);
			}
			const truncated = initInstructions({ harness: "zed" });
			expect(truncated.length).toBeLessThanOrEqual(1500);
			expect(truncated.endsWith("…")).toBe(true);
			expect(truncated).toContain("LONG_3_");
			const trace = handleMcpRequest(
				{ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "memory_trace", arguments: { format: "json" } } },
				{ ...ctx, harness: "zed" },
			);
			const visible = JSON.parse(toolTextOf(trace));
			expect(visible.boot.channel).toBe("mcp");
			expect(visible.boot.truncated).toBe(true);
			expect(visible.boot.chars).toBe([...truncated].length);
			expect(visible.restored).toBe(true);
			expect(visible.coreMemories.length).toBeGreaterThan(0);
			for (const row of visible.coreMemories) expect(truncated).toContain(row.line);
		} finally {
			restoreEnv("CLUE_MODE", prev.mode);
			restoreEnv("CLUE_CLEAN", prev.clean);
			restoreEnv("CLUE_BOOT_CHANNEL", prev.boot);
			restoreEnv("CLUE_ROLE", prev.role);
			cleanup();
		}
	});

	test("callTool resolves cwd priority args.cwd -> rootCwd -> defaultCwd and ignores internal roots", () => {
		const { ctx, cleanup } = makeTempEnv();
		try {
			const context = { ...ctx, defaultCwd: "/tmp/workspace/default", rootCwd: "/tmp/workspace/nebula" };
			const callContext = (arguments_: Record<string, unknown>) =>
				toolTextOf(
					handleMcpRequest(
						{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_context", arguments: arguments_ } },
						context,
					),
				);
			expect(callContext({})).toContain("Project: nebula");
			expect(callContext({ cwd: "/tmp/workspace/override" })).toContain("Project: override");

			const internalRoot = join(homedir(), ".gemini", "config", "plugins", "clue");
			expect(
				toolTextOf(
					handleMcpRequest(
						{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_context", arguments: {} } },
						{ ...ctx, defaultCwd: "/tmp/workspace/default", rootCwd: internalRoot },
					),
				),
			).toContain("Project: default");
			expect(
				toolTextOf(
					handleMcpRequest(
						{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_context", arguments: {} } },
						{ ...ctx, defaultCwd: internalRoot },
					),
				),
			).toContain("Project: unknown");
		} finally {
			cleanup();
		}
	});

	test("stdio roots/list round-trip sets rootCwd without blocking and clears on internal-only or empty roots", () => {
		const { dir, cleanup } = makeTempEnv();
		const workspaceRoot = mkdtempSync(join(tmpdir(), "clue-mcp-roots-"));
		try {
			// Projects directly inside a workspace root keep their plain name, even when the temp directory is under home.
			const workspace = join(workspaceRoot, "workspace", "nebula");
			mkdirSync(workspace, { recursive: true });
			const internalRoot = join(homedir(), ".gemini", "config", "plugins", "clue");
			const scriptPath = join(workspaceRoot, "roots-client.mjs");
			writeFileSync(
				scriptPath,
				`import { spawn } from "node:child_process";
const [cli, homeDir, workspacePath, internalRoot] = process.argv.slice(2);
const child = spawn(process.execPath, [cli, "mcp", "--home", homeDir, "--cwd", "/tmp/workspace/default"], { stdio: ["pipe", "pipe", "pipe"] });
let buffer = "";
const pending = [];
const waiters = [];
child.stdout.setEncoding("utf8");
child.stdout.on("data", chunk => {
  buffer += chunk;
  while (true) {
    const idx = buffer.indexOf("\\n");
    if (idx < 0) break;
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    const waiter = waiters.shift();
    if (waiter) waiter(msg);
    else pending.push(msg);
  }
});
function next() {
  if (pending.length > 0) return Promise.resolve(pending.shift());
  const { promise, resolve } = Promise.withResolvers();
  waiters.push(resolve);
  return promise;
}
function send(msg) {
  child.stdin.write(JSON.stringify(msg) + "\\n");
}
async function main() {
  send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: { roots: {} } } });
  await next();
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  const rootsReq = await next();
  if (rootsReq.method !== "roots/list") throw new Error("expected roots/list, got " + JSON.stringify(rootsReq));
  send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "memory_context", arguments: {} } });
  const before = await next();
  send({ jsonrpc: "2.0", id: rootsReq.id, result: { roots: [{ uri: "file://" + workspacePath }] } });
  send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "memory_context", arguments: {} } });
  let after = await next();
  while (after.id !== 2) after = await next();
  send({ jsonrpc: "2.0", method: "notifications/roots/list_changed" });
  const rootsReq2 = await next();
  if (rootsReq2.method !== "roots/list") throw new Error("expected second roots/list");
  send({ jsonrpc: "2.0", id: rootsReq2.id, result: { roots: [{ uri: "file://" + internalRoot }] } });
  send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "memory_context", arguments: {} } });
  let afterInternal = await next();
  while (afterInternal.id !== 3) afterInternal = await next();
  send({ jsonrpc: "2.0", method: "notifications/roots/list_changed" });
  const rootsReq3 = await next();
  if (rootsReq3.method !== "roots/list") throw new Error("expected third roots/list");
  send({ jsonrpc: "2.0", id: rootsReq3.id, result: { roots: [{ uri: "file://" + workspacePath }] } });
  send({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "memory_context", arguments: {} } });
  let afterReset = await next();
  while (afterReset.id !== 5) afterReset = await next();
  send({ jsonrpc: "2.0", method: "notifications/roots/list_changed" });
  const rootsReq4 = await next();
  if (rootsReq4.method !== "roots/list") throw new Error("expected fourth roots/list");
  send({ jsonrpc: "2.0", id: rootsReq4.id, result: { roots: [] } });
  send({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "memory_context", arguments: {} } });
  let afterEmpty = await next();
  while (afterEmpty.id !== 6) afterEmpty = await next();
  child.stdin.end();
  await new Promise(resolve => child.on("close", resolve));
  console.log(JSON.stringify({
    rootsId: rootsReq.id,
    beforeText: before.result.content[0].text,
    afterText: after.result.content[0].text,
    afterInternalText: afterInternal.result.content[0].text,
    afterResetText: afterReset.result.content[0].text,
    afterEmptyText: afterEmpty.result.content[0].text,
  }));
}
main().catch(err => {
  child.kill();
  console.error(String(err));
  process.exit(1);
});
`,
			);
			const env: Record<string, string | undefined> = { ...process.env, CLUE_MODE: "normal" };
			delete env.CLUE_CLEAN;
			delete env.CLUE_ROLE;
			delete env.CLUE_HARNESS;
			delete env.CLUE_BOOT_CHANNEL;
			const out = execFileSync(
				process.execPath,
				[scriptPath, join(process.cwd(), "src", "cli.ts"), dir, workspace, internalRoot],
				{ cwd: process.cwd(), encoding: "utf8", timeout: 15000, env },
			);
			const parsed = JSON.parse(out) as {
				rootsId: string;
				beforeText: string;
				afterText: string;
				afterInternalText: string;
				afterResetText: string;
				afterEmptyText: string;
			};
			expect(parsed.rootsId.startsWith("clue-roots-")).toBe(true);
			expect(parsed.beforeText).toContain("Project: default");
			expect(parsed.afterText).toContain("Project: nebula");
			expect(parsed.afterInternalText).toContain("Project: default");
			expect(parsed.afterResetText).toContain("Project: nebula");
			expect(parsed.afterEmptyText).toContain("Project: default");
		} finally {
			cleanup();
			rmSync(workspaceRoot, { recursive: true, force: true });
		}
	});

	test("memory_show reads indexed sessions directly and only indexes when a lookup misses", () => {
		const { dir, paths, cleanup } = makeTempEnv();
		const fakeHome = mkdtempSync(join(tmpdir(), "clue-mcp-home-"));
		const prevHome = process.env.HOME;
		const prevUserProfile = process.env.USERPROFILE;
		try {
			process.env.HOME = fakeHome;
			process.env.USERPROFILE = fakeHome;
			const claudeDir = join(fakeHome, ".claude", "projects", "-Users-alice-workspace-alpha");
			mkdirSync(claudeDir, { recursive: true });
			const transcript = (marker: string, cwd: string) =>
				[
					JSON.stringify({
						type: "user",
						cwd,
						timestamp: "2026-12-15T10:00:00.000Z",
						message: { role: "user", content: marker },
					}),
					JSON.stringify({
						type: "assistant",
						cwd,
						timestamp: "2026-12-15T10:00:05.000Z",
						message: { role: "assistant", content: [{ type: "text", text: "recorded answer" }] },
					}),
				].join("\n") + "\n";
			writeFileSync(join(claudeDir, "alpha-session.jsonl"), transcript("ALPHAUNIQUETOKEN", "/Users/alice/workspace/alpha"));

			const env: Record<string, string | undefined> = {
				...process.env,
				HOME: fakeHome,
				USERPROFILE: fakeHome,
				CLUE_MODE: "normal",
			};
			delete env.CLUE_CLEAN;
			delete env.CLUE_ROLE;
			delete env.CLUE_HARNESS;
			delete env.CLUE_BOOT_CHANNEL;
			const showViaMcp = (sessionId: string): string => {
				const input = [
					JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
					JSON.stringify({
						jsonrpc: "2.0",
						id: 2,
						method: "tools/call",
						params: { name: "memory_show", arguments: { sessionId, allProjects: true } },
					}),
				].join("\n") + "\n";
				const out = execFileSync(process.execPath, [join(process.cwd(), "src", "cli.ts"), "mcp", "--home", dir], {
					cwd: process.cwd(),
					input,
					encoding: "utf8",
					timeout: 10000,
					env,
				});
				const lines = out.trim().split("\n").map(line => JSON.parse(line) as { id?: number; result?: { content?: Array<{ text?: string }> } });
				const found = lines.find(line => line.id === 2);
				return found?.result?.content?.[0]?.text ?? "";
			};

			expect(showViaMcp("claude:alpha-session")).toContain("ALPHAUNIQUETOKEN");

			writeFileSync(
				join(claudeDir, "beta-session.jsonl"),
				transcript("BETAUNIQUETOKEN", "/Users/alice/workspace/beta"),
			);
			// Existing session is served directly from recall.db without re-indexing the new transcript.
			expect(showViaMcp("claude:alpha-session")).toContain("ALPHAUNIQUETOKEN");
			expect(recallSessions(paths.recallDbPath, { query: "BETAUNIQUETOKEN", allProjects: true })).toHaveLength(0);

			// Missing session triggers the one-time index + retry fallback.
			expect(showViaMcp("claude:beta-session")).toContain("BETAUNIQUETOKEN");
			expect(recallSessions(paths.recallDbPath, { query: "BETAUNIQUETOKEN", allProjects: true }).length).toBeGreaterThan(0);
		} finally {
			restoreEnv("HOME", prevHome);
			restoreEnv("USERPROFILE", prevUserProfile);
			cleanup();
			rmSync(fakeHome, { recursive: true, force: true });
		}
	});

	test("memory_show refreshes a stale active session source before rendering appended turns", () => {
		const { dir, cleanup } = makeTempEnv();
		const fakeHome = mkdtempSync(join(tmpdir(), "clue-mcp-fresh-home-"));
		try {
			const claudeDir = join(fakeHome, ".claude", "projects", "-Users-alice-workspace-alpha");
			mkdirSync(claudeDir, { recursive: true });
			const transcriptPath = join(claudeDir, "fresh-session.jsonl");
			const line = (content: string) =>
				JSON.stringify({
					type: "user",
					cwd: "/Users/alice/workspace/alpha",
					timestamp: "2026-12-15T10:00:00.000Z",
					message: { role: "user", content },
				});
			const initial = `${line("FIRST_FRESH_TURN")}\n`;
			writeFileSync(transcriptPath, initial);
			const env: Record<string, string | undefined> = {
				...process.env,
				HOME: fakeHome,
				USERPROFILE: fakeHome,
				CLUE_MODE: "normal",
			};
			delete env.CLUE_CLEAN;
			delete env.CLUE_ROLE;
			delete env.CLUE_HARNESS;
			delete env.CLUE_BOOT_CHANNEL;
			const showViaMcp = (): string => {
				const input = [
					JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
					JSON.stringify({
						jsonrpc: "2.0",
						id: 2,
						method: "tools/call",
						params: {
							name: "memory_show",
							arguments: { sessionId: "claude:fresh-session", allProjects: true },
						},
					}),
				].join("\n") + "\n";
				const out = execFileSync(process.execPath, [join(process.cwd(), "src", "cli.ts"), "mcp", "--home", dir], {
					cwd: process.cwd(),
					input,
					encoding: "utf8",
					timeout: 10000,
					env,
				});
				const lines = out
					.trim()
					.split("\n")
					.map(line => JSON.parse(line) as { id?: number; result?: { content?: Array<{ text?: string }> } });
				return lines.find(line => line.id === 2)?.result?.content?.[0]?.text ?? "";
			};

			expect(showViaMcp()).toContain("FIRST_FRESH_TURN");
			writeFileSync(transcriptPath, `${initial}${line("APPENDED_FRESH_TURN")}\n`);
			const refreshed = showViaMcp();
			expect(refreshed).toContain("APPENDED_FRESH_TURN");
			expect(refreshed).toContain("Messages: 2");
		} finally {
			cleanup();
			rmSync(fakeHome, { recursive: true, force: true });
		}
	});

	test("clue mcp CLI supports --profile compact and CLUE_MCP_TOOLS=compact", () => {
		const { dir, cleanup } = makeTempEnv();
		try {
			const env: Record<string, string | undefined> = { ...process.env, CLUE_MODE: "normal" };
			delete env.CLUE_ROLE;
			delete env.CLUE_CLEAN;
			delete env.CLUE_HARNESS;
			delete env.CLUE_BOOT_CHANNEL;
			delete env.CLUE_MCP_TOOLS;
			const input =
				[
					JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
					JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
				].join("\n") + "\n";
			const toolNames = (args: string[], extraEnv: Record<string, string | undefined> = {}): string[] => {
				const out = execFileSync(process.execPath, [join(process.cwd(), "src", "cli.ts"), "mcp", "--home", dir, ...args], {
					cwd: process.cwd(),
					input,
					encoding: "utf8",
					timeout: 10000,
					env: { ...env, ...extraEnv },
				});
				const lines = out.trim().split("\n").map(line => JSON.parse(line) as { id?: number; result?: { tools?: Array<{ name: string }> } });
				const listLine = lines.find(line => line.id === 2);
				return (listLine?.result?.tools ?? []).map(tool => tool.name);
			};
			const compactExpected = [
				"memory_get",
				"memory_search",
				"memory_recall",
				"memory_show",
				"memory_remember",
				"memory_update",
				"memory_forget",
				"memory_brief",
				"memory_undo",
			];
			expect(toolNames(["--profile", "compact"])).toEqual(compactExpected);
			expect(toolNames([], { CLUE_MCP_TOOLS: "compact" })).toEqual(compactExpected);
			expect(toolNames(["--profile", "full"], { CLUE_MCP_TOOLS: "compact" })).toHaveLength(15);
		} finally {
			cleanup();
		}
	});

	test("no MCP tool exposes reserved top-level json/help parameters and invalid format fails", () => {
		const { ctx, cleanup } = makeTempEnv();
		try {
			const listRes = handleMcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" }, ctx);
			const tools = (listRes?.result as { tools: Array<{ name: string; inputSchema: { properties?: Record<string, unknown> } }> }).tools;
			expect(tools.length).toBeGreaterThanOrEqual(15);
			for (const tool of tools) {
				const reserved = Object.keys(tool.inputSchema.properties ?? {}).filter(k => k === "json" || k === "help");
				expect({ tool: tool.name, reserved }).toEqual({ tool: tool.name, reserved: [] });
			}
			for (const name of ["memory_dream", "memory_trace", "memory_receipt"]) {
				const bad = handleMcpRequest(
					{ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: { format: "yaml" } } },
					ctx,
				);
				expect((bad?.result as { isError?: boolean }).isError).toBe(true);
				expect(toolTextOf(bad)).toContain('format 仅支持 "text" 或 "json"');
			}
		} finally {
			cleanup();
		}
	});

	test("memory_update supports clearing saved quotes via empty string or clearQuote", () => {
		const { ctx, cleanup } = makeTempEnv();
		try {
			const addRes = handleMcpRequest(
				{
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: {
						name: "memory_remember",
						arguments: { kind: "preference", title: "日志格式", body: "默认输出纯文本日志。", quote: "日志别用彩色转义码" },
					},
				},
				ctx,
			);
			expect((addRes?.result as { isError?: boolean }).isError).not.toBe(true);

			const beforeGet = handleMcpRequest(
				{ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "memory_get", arguments: { ids: [1] } } },
				ctx,
			);
			expect(toolTextOf(beforeGet)).toContain("日志别用彩色转义码");

			// Clear via empty string
			const clearEmpty = handleMcpRequest(
				{ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "memory_update", arguments: { id: 1, quote: "" } } },
				ctx,
			);
			expect((clearEmpty?.result as { isError?: boolean }).isError).not.toBe(true);
			const afterEmpty = handleMcpRequest(
				{ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "memory_get", arguments: { ids: [1] } } },
				ctx,
			);
			expect(toolTextOf(afterEmpty)).toContain("没有保存用户原话");

			// Re-add quote and clear via clearQuote: true
			const reAdd = handleMcpRequest(
				{ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "memory_update", arguments: { id: 1, quote: "改成 JSON 日志" } } },
				ctx,
			);
			expect((reAdd?.result as { isError?: boolean }).isError).not.toBe(true);
			const clearBool = handleMcpRequest(
				{ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "memory_update", arguments: { id: 1, clearQuote: true } } },
				ctx,
			);
			expect((clearBool?.result as { isError?: boolean }).isError).not.toBe(true);
			const afterBool = handleMcpRequest(
				{ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "memory_get", arguments: { ids: [1] } } },
				ctx,
			);
			expect(toolTextOf(afterBool)).toContain("没有保存用户原话");
		} finally {
			cleanup();
		}
	});
});
