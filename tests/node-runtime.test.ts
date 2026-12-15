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
			const output = execFileSync("node", [NODE_SMOKE, REPO_ROOT, sandbox], {
				encoding: "utf8",
				env: { ...process.env, HOME: home, USERPROFILE: home, CLUE_HOME: join(sandbox, "memory") },
			});
			const result = JSON.parse(output);
			expect(result.runtime).toBe("node");
			expect(result.memoryWrite).toContain("已记住");
			expect(result.recall).toBe(2);
			expect(result.tools).toBeGreaterThanOrEqual(15);
			expect(result.bootInjected).toBe(true);
			expect(result.searchFound).toBe(true);
		} finally {
			rmSync(sandbox, { recursive: true, force: true });
		}
	});
});
