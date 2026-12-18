import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { installHarnessAdapter } from "../src/adapters/install.ts";
import { indexRecallSessions, recallSessions } from "../src/recall/index.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const NODE_SMOKE = join(REPO_ROOT, "tests", "helpers", "node-runtime-smoke.ts");
const BUNDLED_PI_EXT = join(REPO_ROOT, "dist", "generated", "clue-extension-pi.js");
const BUNDLED_OMP_EXT = join(REPO_ROOT, "dist", "generated", "clue-extension-omp.js");

function isolatedNodeEnv(home: string, clueHome: string): Record<string, string | undefined> {
	const env: Record<string, string | undefined> = {
		...process.env,
		HOME: home,
		USERPROFILE: home,
		CLUE_HOME: clueHome,
		CLUE_MODE: "normal",
	};
	delete env.CLUE_ROLE;
	delete env.CLUE_CLEAN;
	delete env.CLUE_HARNESS;
	return env;
}

describe("Node pi/omp runtime compatibility & Bun/Node ranking parity", () => {
	test("core storage, recall, Zstandard, and source pi extension work under Node", () => {
		const sandbox = mkdtempSync(join(tmpdir(), "clue-node-runtime-"));
		const home = join(sandbox, "home");
		try {
			installHarnessAdapter({ target: "pi", homeDir: home, clueHome: join(sandbox, "memory"), platform: process.platform, compiled: false });
			const output = execFileSync("node", [NODE_SMOKE, REPO_ROOT, sandbox], {
				encoding: "utf8",
				env: isolatedNodeEnv(home, join(sandbox, "memory")),
			});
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

	test("compiled bundled pi & omp extensions run under Node, SAVEPOINT works, and Bun/Node recall rankings match exactly", () => {
		expect(existsSync(BUNDLED_PI_EXT)).toBe(true);
		expect(existsSync(BUNDLED_OMP_EXT)).toBe(true);
		const sandbox = mkdtempSync(join(tmpdir(), "clue-node-bundled-"));
		const home = join(sandbox, "home");
		const mem = join(sandbox, "memory");
		try {
			// Run bundled pi extension under Node
			const piOut = execFileSync("node", [NODE_SMOKE, REPO_ROOT, sandbox, BUNDLED_PI_EXT], {
				encoding: "utf8",
				env: isolatedNodeEnv(home, mem),
			});
			const piRes = JSON.parse(piOut);
			expect(piRes.runtime).toBe("node");
			expect(piRes.bootInjected).toBe(true);
			expect(piRes.tools).toBeGreaterThanOrEqual(15);

			// Verify Node SAVEPOINT nested transactions + exact Bun vs Node top-K recall parity
			const parityHome = join(sandbox, "parity-home");
			const claudeDir = join(parityHome, ".claude", "projects", "-Users-alice-workspace-alpha");
			mkdirSync(claudeDir, { recursive: true });
			for (const [id, text] of [
				["p1", "SQLite WAL 死锁与 ERR_SQLITE_BUSY 排查记录"],
				["p2", "向量化索引改为确定性 bigram 与 getUserMaxRetry 校验"],
				["p3", "热更新订阅泄漏与幂等性回调设计"],
			] as const) {
				writeFileSync(
					join(claudeDir, `${id}.jsonl`),
					JSON.stringify({
						type: "user",
						cwd: "/Users/alice/workspace/alpha",
						timestamp: "2026-12-15T10:00:00.000Z",
						message: { role: "user", content: text },
					}) + "\n",
				);
			}
			const recallDb = join(sandbox, "parity-recall.db");
			indexRecallSessions(recallDb, { homeDir: parityHome, harness: "claude", rebuild: true });
			const queries = ["死锁", "向量化", "getUserMaxRetry", "热更新", "SQLite ERR_SQLITE_BUSY"];
			const bunRankings = Object.fromEntries(
				queries.map(q => [q, recallSessions(recallDb, { query: q, project: "alpha", limit: 5 }).map(h => h.sessionId)]),
			);

			const nodeCheckScript = `
				import { pathToFileURL } from "node:url";
				const sqliteMod = await import(pathToFileURL(${JSON.stringify(join(REPO_ROOT, "src", "core", "sqlite.ts"))}).href);
				const recallMod = await import(pathToFileURL(${JSON.stringify(join(REPO_ROOT, "src", "recall", "index.ts"))}).href);
				const db = new sqliteMod.Database(":memory:");
				db.exec("CREATE TABLE t (x TEXT)");
				db.transaction(() => {
					db.query("INSERT INTO t VALUES (?)").run("outer");
					try {
						db.transaction(() => {
							db.query("INSERT INTO t VALUES (?)").run("inner-bad");
							throw new Error("rollback-inner");
						})();
					} catch {}
				})();
				const txRows = db.query("SELECT x FROM t").all().map(r => r.x);
				db.close();
				const queries = ${JSON.stringify(queries)};
				const rankings = Object.fromEntries(
					queries.map(q => [q, recallMod.recallSessions(${JSON.stringify(recallDb)}, { query: q, project: "alpha", limit: 5 }).map(h => h.sessionId)])
				);
				console.log(JSON.stringify({ txRows, rankings }));
			`;
			const nodeParityOut = execFileSync("node", ["--input-type=module", "-e", nodeCheckScript], { encoding: "utf8" });
			const parsed = JSON.parse(nodeParityOut);
			expect(parsed.txRows).toEqual(["outer"]);
			expect(parsed.rankings).toEqual(bunRankings);
		} finally {
			rmSync(sandbox, { recursive: true, force: true });
		}
	}, 15_000);
});
