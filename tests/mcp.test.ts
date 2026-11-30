import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureClueStorage, loadClueConfig, readLedger, type NoteRow } from "../src/core/index.ts";
import { handleMcpMessage } from "../src/mcp/server.ts";

let tempHome: string;

beforeEach(() => {
	tempHome = mkdtempSync(join(tmpdir(), "clue-mcp-test-"));
	ensureClueStorage(loadClueConfig(tempHome));
	delete process.env.CLUE_ROLE;
});

afterEach(() => {
	delete process.env.CLUE_ROLE;
	rmSync(tempHome, { recursive: true, force: true });
});

describe("clue stdio MCP server", () => {
	test("initialize, list tools, draft with summary & replaces, guard apply without consent, then apply & search", () => {
		const ctx = { version: "0.8.0", explicitHome: tempHome, defaultCwd: tempHome, harness: "test-mcp" };

		const init = handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } }, ctx);
		expect((init?.result as { serverInfo: { name: string } }).serverInfo.name).toBe("clue");

		const listed = handleMcpMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" }, ctx);
		const names = ((listed?.result as { tools: Array<{ name: string }> }).tools).map(t => t.name);
		expect(names).toContain("memory_search");
		expect(names).toContain("memory_draft");
		expect(names).toContain("memory_apply");

		// Draft #1 then replace with #2
		handleMcpMessage(
			{
				jsonrpc: "2.0",
				id: 3,
				method: "tools/call",
				params: { name: "memory_draft", arguments: { kind: "note", summary: "初版草稿", content: "初版内容" } },
			},
			ctx,
		);
		const d2 = handleMcpMessage(
			{
				jsonrpc: "2.0",
				id: 4,
				method: "tools/call",
				params: {
					name: "memory_draft",
					arguments: {
						kind: "note",
						summary: "记住用户喜欢用大白话确认草稿",
						content: "确认草稿时用简洁大白话说明",
						tags: "草稿, 大白话",
						replaces: [1],
					},
				},
			},
			ctx,
		);
		expect((d2?.result as { content: Array<{ text: string }> }).content[0]?.text).toContain("已替换 #1");

		// Apply without confirmedByUser must fail
		const refused = handleMcpMessage(
			{
				jsonrpc: "2.0",
				id: 5,
				method: "tools/call",
				params: { name: "memory_apply", arguments: { selector: "all", confirmedByUser: false } },
			},
			ctx,
		);
		expect((refused?.result as { isError?: boolean }).isError).toBe(true);

		// Apply with confirmedByUser commits to ledger
		const applied = handleMcpMessage(
			{
				jsonrpc: "2.0",
				id: 6,
				method: "tools/call",
				params: { name: "memory_apply", arguments: { selector: "all", confirmedByUser: true } },
			},
			ctx,
		);
		expect((applied?.result as { content: Array<{ text: string }> }).content[0]?.text).toContain("记忆回执");
		const paths = ensureClueStorage(loadClueConfig(tempHome));
		expect(readLedger<NoteRow>(paths, "note").map(n => n.content)).toEqual(["确认草稿时用简洁大白话说明"]);

		// Search returns the committed memory
		const found = handleMcpMessage(
			{
				jsonrpc: "2.0",
				id: 7,
				method: "tools/call",
				params: { name: "memory_search", arguments: { query: "大白话" } },
			},
			ctx,
		);
		expect((found?.result as { content: Array<{ text: string }> }).content[0]?.text).toContain("确认草稿时用简洁大白话说明");
	});

	test("read-only worker hides write tools and rejects memory_draft", () => {
		process.env.CLUE_ROLE = "worker";
		const ctx = { version: "0.8.0", explicitHome: tempHome, defaultCwd: tempHome, harness: "worker" };
		const listed = handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" }, ctx);
		const names = ((listed?.result as { tools: Array<{ name: string }> }).tools).map(t => t.name);
		expect(names).toContain("memory_search");
		expect(names).not.toContain("memory_draft");
		expect(names).not.toContain("memory_apply");

		const denied = handleMcpMessage(
			{ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "memory_draft", arguments: { kind: "note", content: "x" } } },
			ctx,
		);
		expect((denied?.result as { isError?: boolean }).isError).toBe(true);
	});

	test("end-to-end stdio subprocess answers newline-delimited JSON-RPC", () => {
		const cliPath = join(import.meta.path, "..", "..", "src", "cli.ts");
		const input = [
			JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } }),
			JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
			JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
		].join("\n") + "\n";

		const out = execFileSync("bun", [cliPath, "mcp", "--home", tempHome], { encoding: "utf8", input });
		const lines = out.trim().split("\n").map(l => JSON.parse(l) as { id: number; result?: unknown });
		expect(lines).toHaveLength(2);
		expect(lines[0]?.id).toBe(1);
		expect(lines[1]?.id).toBe(2);
	});
});
