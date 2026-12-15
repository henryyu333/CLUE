import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { commitMemoryGit, ensureClueStorage, loadClueConfig, readMemories, rememberMemory } from "../src/core/index.ts";
import { handleMcpRequest } from "../src/mcp/server.ts";

function makeTempEnv() {
	const dir = mkdtempSync(join(tmpdir(), "clue-mcp-"));
	const config = loadClueConfig(dir);
	const paths = ensureClueStorage(config);
	commitMemoryGit(paths.home, "chore: init mcp test");
	return {
		dir,
		paths,
		ctx: { version: "0.9.0", explicitHome: dir, defaultCwd: "/tmp/workspace/demo", harness: "mcp", session: "mcp-s1" },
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
				{ jsonrpc: "2.0", id: 55, method: "tools/call", params: { name: "memory_receipt", arguments: { json: true } } },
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

	test("read-only worker hides write tools and rejects memory_remember", () => {
		const { ctx, cleanup } = makeTempEnv();
		const prev = process.env.CLUE_ROLE;
		process.env.CLUE_ROLE = "worker";
		try {
			const toolsRes = handleMcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" }, ctx);
			const names = ((toolsRes?.result as { tools: Array<{ name: string }> }).tools).map(t => t.name);
			expect(names).toEqual(["memory_get", "memory_search", "memory_context", "memory_trace", "memory_recall", "memory_show"]);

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
				{ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "memory_dream", arguments: { action: "plan", json: true } } },
				agyCtx,
			);
			const parsedPlan = JSON.parse((dreamPlan?.result as { content: Array<{ text: string }> }).content[0]!.text) as {
				schemaVersion: number;
				actions: Array<{ index: number; type: string; id: number; toScope?: string }>;
			};
			expect(parsedPlan.schemaVersion).toBe(2);
			expect(parsedPlan.actions.some(a => a.type === "rescope" && a.id === 2 && a.toScope === "nebula")).toBe(true);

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
				{ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "memory_trace", arguments: { json: true } } },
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
