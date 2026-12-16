import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { installHarnessAdapter } from "../src/adapters/install.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const NODE_SMOKE = join(REPO_ROOT, "tests", "helpers", "node-runtime-smoke.ts");

describe("Node pi runtime compatibility", () => {
	test("core storage, recall, Zstandard, and the pi extension work under Node", () => {
		const sandbox = mkdtempSync(join(tmpdir(), "clue-node-runtime-"));
		const home = join(sandbox, "home");
		try {
			installHarnessAdapter({ target: "pi", homeDir: home, clueHome: join(sandbox, "memory"), platform: process.platform, compiled: false });
			const env: Record<string, string | undefined> = {
				...process.env,
				HOME: home,
				USERPROFILE: home,
				CLUE_HOME: join(sandbox, "memory"),
				CLUE_MODE: "normal",
			};
			// The synthetic sandbox must not inherit a surrounding worker pane's read-only/clean settings.
			delete env.CLUE_ROLE;
			delete env.CLUE_CLEAN;
			delete env.CLUE_HARNESS;
			const output = execFileSync("node", [NODE_SMOKE, REPO_ROOT, sandbox], { encoding: "utf8", env });
			const result = JSON.parse(output);
			expect(result.runtime).toBe("node");
			expect(result.memoryWrite).toContain("已记住");
			expect(result.recall).toBe(2);
			expect(result.tools).toBeGreaterThanOrEqual(15);
			expect(result.bootInjected).toBe(true);
			expect(result.searchFound).toBe(true);
			expect(result.receiptEntries).toBe(1);
			expect(result.receiptContent).toContain("✦ clue 本轮已记下");
			expect(result.sendMessageCalls).toBe(0);
		} finally {
			rmSync(sandbox, { recursive: true, force: true });
		}
	});
});
