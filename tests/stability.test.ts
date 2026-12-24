import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	atomicWriteFileSync,
	buildDreamPacket,
	buildDreamPlan,
	buildReceiptData,
	ensureClueStorage,
	evaluateMemoryHealth,
	executeDreamPlan,
	getProjectBrief,
	getReadOnlyGuardedFiles,
	loadClueConfig,
	packMemoryBundle,
	readMemories,
	rememberMemory,
	renderReceiptText,
	setMemoryArchived,
	undoMemoryCommit,
	unpackMemoryBundle,
	updateProjectBrief,
	withMemoryLock,
} from "../src/core/index.ts";
import { Database } from "../src/core/sqlite.ts";
import { indexRecallSessions, recallSessions } from "../src/recall/index.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const CLI_PATH = join(REPO_ROOT, "src", "cli.ts");

let tempRoot = "";

beforeEach(() => {
	tempRoot = mkdtempSync(join(tmpdir(), "clue-stability-"));
});

afterEach(() => {
	rmSync(tempRoot, { recursive: true, force: true });
});

describe("engineering stability: locks, SAVEPOINT, WAL sync, Scheme-B full unpack undo, anti-rot, CLI args", () => {
	test("Scheme-B full-bundle unpack + undo restores memories, briefs, config, and recall.db without clobbering later writes", () => {
		const srcHome = join(tempRoot, "src-home");
		const srcMem = join(tempRoot, "src-mem");
		const dstMem = join(tempRoot, "dst-mem");
		const bundleFile = join(tempRoot, "migration.cluepack.gz");

		// 1) Build source store with memory, brief, custom config, and referenced transcript
		mkdirSync(join(srcHome, ".claude", "projects", "-Users-alice-workspace-rocket"), { recursive: true });
		writeFileSync(
			join(srcHome, ".claude", "projects", "-Users-alice-workspace-rocket", "sess-rocket-1.jsonl"),
			JSON.stringify({
				type: "user",
				cwd: "/Users/alice/workspace/rocket",
				timestamp: "2026-12-10T10:00:00.000Z",
				message: { role: "user", content: "rocket 引擎采用零拷贝环形缓冲区方案 ringbuf_sentinel_77" },
			}) + "\n",
		);
		const srcCfg = loadClueConfig(srcMem);
		const srcPaths = ensureClueStorage(srcCfg);
		writeFileSync(join(srcMem, "clue.config.json"), JSON.stringify({ autoRecall: true, workspaceRoots: ["workspace", "src"] }, null, 2));
		indexRecallSessions(srcPaths.recallDbPath, { homeDir: srcHome, harness: "claude", rebuild: true });
		const srcInv = { harness: "claude", session: "src-s1" };
		expect(
			rememberMemory(
				srcCfg,
				srcPaths,
				{
					kind: "decision",
					scope: "rocket",
					title: "零拷贝环形缓冲区",
					body: "数据通道采用零拷贝环形缓冲区。",
					evidence: "claude:sess-rocket-1#1",
				},
				{ invoker: srcInv },
			).ok,
		).toBe(true);
		expect(
			updateProjectBrief(
				srcCfg,
				srcPaths,
				{ project: "rocket", goal: "完成引擎重构", checkpoint: "来自源机器的最新停点" },
				{ defaultProject: "rocket", invoker: srcInv },
			).ok,
		).toBe(true);

		const packed = packMemoryBundle(srcCfg, srcPaths, { outputPath: bundleFile, includeConfig: true });
		expect(packed.ok).toBe(true);
		expect(packed.sessionCount).toBe(1);

		// 2) Prepare non-empty destination store with existing memory, older rocket brief, own config, and own recall session
		const dstHome = join(tempRoot, "dst-home");
		mkdirSync(join(dstHome, ".claude", "projects", "-Users-alice-workspace-local"), { recursive: true });
		writeFileSync(
			join(dstHome, ".claude", "projects", "-Users-alice-workspace-local", "sess-local-1.jsonl"),
			JSON.stringify({
				type: "user",
				cwd: "/Users/alice/workspace/local",
				timestamp: "2026-12-01T10:00:00.000Z",
				message: { role: "user", content: "本地原话 local_existing_sentinel_11" },
			}) + "\n",
		);
		const dstCfg = loadClueConfig(dstMem);
		const dstPaths = ensureClueStorage(dstCfg);
		const originalDstConfig = `${JSON.stringify({ autoRecall: false, limits: { coldDays: 90 } }, null, 2)}\n`;
		writeFileSync(join(dstMem, "clue.config.json"), originalDstConfig);
		indexRecallSessions(dstPaths.recallDbPath, { homeDir: dstHome, harness: "claude", rebuild: true });
		const dstInv = { harness: "omp", session: "dst-s1" };
		expect(
			rememberMemory(
				dstCfg,
				dstPaths,
				{ kind: "preference", scope: "global", title: "目标机原有偏好", body: "保持精简输出。" },
				{ invoker: dstInv },
			).ok,
		).toBe(true);
		expect(
			updateProjectBrief(
				dstCfg,
				dstPaths,
				{ project: "rocket", goal: "旧目标", checkpoint: "目标机旧停点" },
				{ defaultProject: "rocket", invoker: dstInv },
			).ok,
		).toBe(true);
		// Ensure destination rocket brief timestamp is older than source brief so unpack merges it
		const oldBriefs = JSON.parse(readFileSync(dstPaths.briefsPath, "utf8")) as Record<string, { updated_at: string }>;
		oldBriefs.rocket!.updated_at = "2026-01-01T00:00:00.000Z";
		atomicWriteFileSync(dstPaths.briefsPath, `${JSON.stringify(oldBriefs, null, 2)}\n`, { readOnly: dstCfg.readOnlyGuard });
		execFileSync("git", ["-C", dstMem, "add", "briefs.json"], { stdio: "ignore" });
		execFileSync("git", ["-C", dstMem, "commit", "-m", "test: age dst rocket brief"], { stdio: "ignore" });

		// 3) Unpack with importConfig: true
		const unpackInv = { harness: "cli", session: "unpack-session" };
		const unpacked = unpackMemoryBundle(dstCfg, dstPaths, bundleFile, { invoker: unpackInv, importConfig: true });
		expect(unpacked.ok).toBe(true);
		expect(unpacked.addedMemories).toBe(1);
		expect(unpacked.mergedBriefs).toBe(1);
		expect(unpacked.importedSessions).toBe(1);
		expect(unpacked.configImported).toBe(true);
		expect(unpacked.commit).toBeTruthy();

		// Verify receipt recognizes `unpack` action (no longer reports "本次无新增记忆")
		const receipt = buildReceiptData(dstPaths, { project: "rocket", session: "unpack-session" });
		expect(receipt.changes.some(c => c.action === "unpack")).toBe(true);
		expect(renderReceiptText(receipt)).toContain("导入 ·");

		// Verify imported data is present across all 4 stores
		expect(readMemories(dstPaths)).toHaveLength(2);
		expect(getProjectBrief(dstPaths.briefsPath, "rocket")?.checkpoint).toBe("来自源机器的最新停点");
		expect(JSON.parse(readFileSync(join(dstMem, "clue.config.json"), "utf8")).autoRecall).toBe(true);
		expect(recallSessions(dstPaths.recallDbPath, { query: "ringbuf_sentinel_77", project: "rocket" })).toHaveLength(1);

		// 4) Perform an UNRELATED memory + brief write AFTER unpack (must survive unpack undo!)
		expect(
			rememberMemory(
				dstCfg,
				dstPaths,
				{ kind: "decision", scope: "other", title: "导入后的无关决定", body: "必须在撤回导入后完整保留。" },
				{ invoker: { harness: "claude", session: "later-session" } },
			).ok,
		).toBe(true);
		expect(
			updateProjectBrief(
				dstCfg,
				dstPaths,
				{ project: "other", goal: "无关项目目标", checkpoint: "无关项目停点" },
				{ defaultProject: "other", invoker: { harness: "claude", session: "later-session" } },
			).ok,
		).toBe(true);

		// 5) Undo the specific unpack commit (out-of-order, conflict-free!)
		const undone = undoMemoryCommit(dstMem, {
			targetSha: unpacked.commit!,
			guardedFiles: getReadOnlyGuardedFiles(dstPaths),
			restoreReadOnly: dstCfg.readOnlyGuard,
		});
		expect(undone.ok).toBe(true);
		expect(undone.message).toContain("已整包撤回迁移导入");

		// Assert ALL 4 artifacts rolled back while pre-existing & post-unpack unrelated writes survived!
		const finalMems = readMemories(dstPaths);
		expect(finalMems.map(m => m.title)).toEqual(["目标机原有偏好", "导入后的无关决定"]);
		expect(getProjectBrief(dstPaths.briefsPath, "rocket")?.checkpoint).toBe("目标机旧停点");
		expect(getProjectBrief(dstPaths.briefsPath, "other")?.checkpoint).toBe("无关项目停点");
		expect(readFileSync(join(dstMem, "clue.config.json"), "utf8")).toBe(originalDstConfig);
		expect(recallSessions(dstPaths.recallDbPath, { query: "ringbuf_sentinel_77", project: "rocket" })).toHaveLength(0);
		expect(recallSessions(dstPaths.recallDbPath, { query: "local_existing_sentinel_11", project: "local" })).toHaveLength(1);
	}, 15_000);

	test("lock.ts reclaims dead-PID, rebooted bootTimeSec, and orphaned crash locks without leaking temp files", () => {
		const lockDir = join(tempRoot, ".test.lock");

		// 1. Dead PID lock reclaimed cleanly
		mkdirSync(lockDir, { recursive: true });
		writeFileSync(join(lockDir, "owner"), JSON.stringify({ pid: 999_999_999, hostname: hostname(), startedAt: Date.now(), nonce: "dead" }));
		const r1 = withMemoryLock(lockDir, () => "acquired-dead", 500);
		expect(r1).toBe("acquired-dead");
		expect(existsSync(lockDir)).toBe(false);

		// 2. Rebooted host (same live process.pid, stale bootTimeSec from previous boot) reclaimed cleanly!
		mkdirSync(lockDir, { recursive: true });
		writeFileSync(
			join(lockDir, "owner"),
			JSON.stringify({ pid: process.pid, hostname: hostname(), bootTimeSec: 1_000_000, startedAt: Date.now(), nonce: "old-boot" }),
		);
		const r2 = withMemoryLock(lockDir, () => "acquired-reboot", 500);
		expect(r2).toBe("acquired-reboot");

		// 3. Ownerless crash dir older than 2.5s grace window reclaimed (no 5-minute wedge!)
		mkdirSync(lockDir, { recursive: true });
		const oldTime = new Date(Date.now() - 4000);
		utimesSync(lockDir, oldTime, oldTime);
		const r3 = withMemoryLock(lockDir, () => "acquired-ownerless", 500);
		expect(r3).toBe("acquired-ownerless");

		// 4. atomicWriteFileSync leaves zero orphaned .tmp files and preserves read-only guard
		const target = join(tempRoot, "truth.jsonl");
		atomicWriteFileSync(target, "line1\n", { readOnly: true });
		atomicWriteFileSync(target, "line2\n", { readOnly: true });
		expect(readFileSync(target, "utf8")).toBe("line2\n");
		const leftovers = readdirSync(tempRoot).filter(n => n.includes(".tmp."));
		expect(leftovers).toEqual([]);
	});

	test("sqlite.ts supports SAVEPOINT nested transactions cleanly", () => {
		const dbPath = join(tempRoot, "savepoint.db");
		const db = new Database(dbPath);
		try {
			db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL)");
			const outer = db.transaction(() => {
				db.query("INSERT INTO items (name) VALUES (?)").run("outer-kept");
				const innerFail = db.transaction(() => {
					db.query("INSERT INTO items (name) VALUES (?)").run("inner-rolled-back");
					throw new Error("boom-inner");
				});
				expect(() => innerFail()).toThrow("boom-inner");
				db.query("INSERT INTO items (name) VALUES (?)").run("outer-after-inner");
			});
			outer();
			const rows = db.query("SELECT name FROM items ORDER BY id").all() as Array<{ name: string }>;
			expect(rows.map(r => r.name)).toEqual(["outer-kept", "outer-after-inner"]);
		} finally {
			db.close();
		}
	});

	test("OpenCode WAL-mode writes without main-DB checkpoint are detected by indexRecallSessions", () => {
		const fakeHome = join(tempRoot, "oc-home");
		const ocDir = join(fakeHome, ".local", "share", "opencode");
		mkdirSync(ocDir, { recursive: true });
		const ocDbPath = join(ocDir, "opencode.db");
		const recallDb = join(tempRoot, "recall.db");

		const ocDb = new Database(ocDbPath);
		try {
			ocDb.exec(`
				PRAGMA journal_mode = WAL;
				PRAGMA wal_autocheckpoint = 0;
				CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER, parent_id TEXT);
				CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, seq INTEGER, type TEXT, time_created INTEGER, data TEXT);
			`);
			ocDb.query("INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, NULL)").run("s1", "/Users/alice/workspace/alpha", "First", 1000, 1000);
			ocDb
				.query("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)")
				.run("m1", "s1", 1, "user", 1000, JSON.stringify({ role: "user", text: "first_opencode_wal_msg" }));

			const first = indexRecallSessions(recallDb, { homeDir: fakeHome, harness: "opencode" });
			expect(first.indexedSessions).toBe(1);

			// Insert a second session into WAL only (autocheckpoint = 0 -> main .db untouched, only .db-wal grows!)
			ocDb.query("INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, NULL)").run("s2", "/Users/alice/workspace/alpha", "Second", 2000, 2000);
			ocDb
				.query("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)")
				.run("m2", "s2", 1, "user", 2000, JSON.stringify({ role: "user", text: "second_wal_uncheckpointed_sentinel" }));

			const second = indexRecallSessions(recallDb, { homeDir: fakeHome, harness: "opencode" });
			expect(second.indexedSessions).toBe(1);
			const hits = recallSessions(recallDb, { query: "second_wal_uncheckpointed_sentinel", project: "alpha" });
			expect(hits).toHaveLength(1);
		} finally {
			ocDb.close();
		}
	});

	test("anti-rot core detects write-time conflicts, expired items, broken paths/evidence, and kind-aware coldness", () => {
		const memHome = join(tempRoot, "antirot-mem");
		const projDir = join(tempRoot, "workspace-demo");
		mkdirSync(join(projDir, "src"), { recursive: true });
		writeFileSync(join(projDir, "src", "alive.ts"), "export const ok = true;\n");

		const cfg = loadClueConfig(memHome);
		const paths = ensureClueStorage(cfg);
		const inv = { harness: "test", session: "anti-rot" };

		// 1. Seed initial decision on src/alive.ts + missing path + expired temp workaround
		const m1 = rememberMemory(
			cfg,
			paths,
			{
				kind: "decision",
				scope: "demo",
				title: "缓存层采用 Redis 集群存储会话",
				body: "网关鉴权会话默认写入 Redis 集群。",
				paths: ["src/alive.ts", "src/deleted-module.ts"],
			},
			{ invoker: inv },
		);
		expect(m1.ok).toBe(true);

		// 2. Write conflicting decision on the same path -> surfaces implicit conflict warning without blocking
		const m2 = rememberMemory(
			cfg,
			paths,
			{
				kind: "decision",
				scope: "demo",
				title: "改用本地 SQLite WAL 替代 Redis",
				body: "不再依赖外部 Redis，改用本地 SQLite WAL 存储状态。",
				paths: ["src/alive.ts"],
			},
			{ invoker: inv },
		);
		expect(m2.ok).toBe(true);
		expect(m2.conflicts?.length).toBeGreaterThanOrEqual(1);
		expect(m2.message).toContain("潜在相关/冲突旧记忆");

		// 3. Expired volatile workaround
		const m3 = rememberMemory(
			cfg,
			paths,
			{
				kind: "pitfall",
				scope: "demo",
				title: "临时关闭压缩绕过上游 bug",
				body: "上游 SDK v1.2 修复前临时禁用 gzip。",
				expiresAt: "2020-01-01",
			},
			{ invoker: inv },
		);
		expect(m3.ok).toBe(true);

		// 4. Kind-aware coldness: 80-day-old preference is NOT cold (threshold 2.5x = 150d), 80-day-old pitfall IS cold (60d)
		const mPref = rememberMemory(
			cfg,
			paths,
			{ kind: "preference", scope: "global", title: "偏好简洁中文回复", body: "解释技术问题用大白话。" },
			{ invoker: inv },
		);
		const mOldPit = rememberMemory(
			cfg,
			paths,
			{ kind: "pitfall", scope: "demo", title: "旧版构建缓存失效", body: "清理 dist 目录即可恢复。" },
			{ invoker: inv },
		);
		const oldIso = new Date(Date.now() - 80 * 86_400_000).toISOString();
		const agedRaw = readFileSync(paths.memoriesPath, "utf8")
			.split("\n")
			.filter(Boolean)
			.map(line => {
				const obj = JSON.parse(line) as { id: number; created_at: string; updated_at: string };
				if (obj.id === mPref.memory!.id || obj.id === mOldPit.memory!.id) {
					obj.created_at = oldIso;
					obj.updated_at = oldIso;
				}
				return JSON.stringify(obj);
			})
			.join("\n") + "\n";
		atomicWriteFileSync(paths.memoriesPath, agedRaw, { readOnly: cfg.readOnlyGuard });
		execFileSync("git", ["-C", memHome, "add", "memories.jsonl"], { stdio: "ignore" });
		execFileSync("git", ["-C", memHome, "commit", "-m", "test: age entries"], { stdio: "ignore" });

		// 5. Archived entry pointing to another archived entry -> broken superseded_by link
		expect(setMemoryArchived(cfg, paths, mOldPit.memory!.id, true, { invoker: inv }).ok).toBe(true);
		const mChained = rememberMemory(
			cfg,
			paths,
			{ kind: "pitfall", scope: "demo", title: "更早的构建问题", body: "已被取代。" },
			{ invoker: inv },
		);
		expect(setMemoryArchived(cfg, paths, mChained.memory!.id, true, { invoker: inv, supersededBy: mOldPit.memory!.id }).ok).toBe(true);

		const health = evaluateMemoryHealth(cfg, paths, { cwd: projDir, projectKey: "demo" });
		expect(health.metrics.expiredItems.map(e => e.id)).toContain(m3.memory!.id);
		expect(health.metrics.brokenLinks.some(b => b.kind === "missing-path" && b.target === "src/deleted-module.ts")).toBe(true);
		expect(health.metrics.brokenLinks.some(b => b.kind === "invalid-superseded-by" && b.id === mChained.memory!.id)).toBe(true);
		expect(health.metrics.conflictCandidates.length).toBeGreaterThanOrEqual(1);
		expect(health.metrics.coldItems.some(c => c.id === mPref.memory!.id)).toBe(false);

		const packet = buildDreamPacket(cfg, paths, { cwd: projDir, projectKey: "demo" });
		expect(packet).toContain("已到复核/有效期的易变条目");
		expect(packet).toContain("断链与路径漂移检查");
		expect(packet).toContain("疑似隐性冲突对");

		// Execute dream plan and verify receipt includes `dream-apply`
		const plan = buildDreamPlan(cfg, paths, { cwd: projDir, projectKey: "demo" });
		expect(plan.actions.some(a => a.id === m3.memory!.id && a.type === "archive")).toBe(true);
		const applied = executeDreamPlan(cfg, paths, { invoker: { harness: "cli", session: "dream-sess" }, markDone: true, cwd: projDir, projectKey: "demo" });
		expect(applied.ok).toBe(true);
		const dreamReceipt = buildReceiptData(paths, { project: "demo", session: "dream-sess" });
		expect(dreamReceipt.changes.some(c => c.action === "dream-apply")).toBe(true);
		expect(renderReceiptText(dreamReceipt)).toContain("整理 ·");
	}, 15_000);

	test("CLI workers can read but cannot alter truth, permissions or completion markers", () => {
		const paths = ensureClueStorage(loadClueConfig(join(tempRoot, "memory")));
		const env = { ...process.env, HOME: tempRoot, USERPROFILE: tempRoot, CLUE_HOME: paths.home, CLUE_ROLE: "worker" };
		const before = readFileSync(paths.briefsPath, "utf8");
		for (const args of [
			["remember", "--kind", "decision", "--title", "test", "--body", "blocked"],
			["brief", "--project", "demo", "--goal", "blocked"],
			["setup", "--yes"], ["install", "cursor"], ["uninstall", "--all"],
			["dream", "--mark-done"], ["unlock"], ["migrate"], ["digest", "--out", paths.briefsPath],
		]) {
			const result = spawnSync(process.execPath, [CLI_PATH, ...args], { encoding: "utf8", env });
			expect(result.status).toBe(1);
			expect(result.stderr).toContain("只读");
		}
		expect(readFileSync(paths.briefsPath, "utf8")).toBe(before);
		expect(readMemories(paths)).toEqual([]);
		const status = execFileSync(process.execPath, [CLI_PATH, "status", "--json"], { encoding: "utf8", env });
		expect(JSON.parse(status).home).toBe(paths.home);
	});

	test("hook identifies the current prompt for CLI and MCP without hiding explicit show", () => {
		const dir = join(tempRoot, ".claude", "projects", "sample");
		mkdirSync(dir, { recursive: true });
		const prompt = "recallecho newest";
		writeFileSync(join(dir, "active.jsonl"), ["recallecho earlier", prompt].map(content =>
			JSON.stringify({ type: "user", message: { role: "user", content } }),
		).join("\n"));
		const env = {
			...process.env, HOME: tempRoot, USERPROFILE: tempRoot, CLUE_HOME: join(tempRoot, "memory"),
			TMPDIR: tempRoot, TMP: tempRoot, TEMP: tempRoot, CLUE_MODE: "normal", CLUE_ROLE: "",
			CLUE_HARNESS: "claude", CLUE_SESSION: "active",
		};
		const cli = (args: string[], input = "") =>
			execFileSync(process.execPath, [CLI_PATH, ...args], { env, input, encoding: "utf8" });
		cli(["hook", "prompt", "--harness", "claude"], JSON.stringify({ session_id: "active", prompt }));
		const args = { query: "recallecho", includeNoise: true, allProjects: true };
		const request = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_recall", arguments: args } };
		expect(cli(["mcp"], `${JSON.stringify(request)}\n`)).toContain("recallecho earlier");
		expect(JSON.parse(cli(["recall", args.query, "--all", "--all-projects", "--json"])).hits[0].seq).toBe(1);
		expect(cli(["show", "claude:active", "--all-projects", "--around", "2"])).toContain(prompt);
	});

	test("CLI parseArgs does not let boolean flags swallow trailing positional arguments", () => {
		const memHome = join(tempRoot, "cli-mem");
		const env: Record<string, string | undefined> = { ...process.env, CLUE_HOME: memHome };
		delete env.CLUE_ROLE;
		delete env.CLUE_CLEAN;
		const addOut = execFileSync(
			process.execPath,
			[CLI_PATH, "remember", "--kind", "preference", "--title", "置顶开关测试", "--body", "布尔参数不吞位置参数。", "--pinned"],
			{ encoding: "utf8", env },
		);
		expect(addOut).toContain("已记住 #1");

		// Previously `clue forget --force-pin 1` swallowed `1` as the value of `--force-pin`!
		const forgetOut = execFileSync(process.execPath, [CLI_PATH, "forget", "--force-pin", "1"], {
			encoding: "utf8",
			env,
		});
		expect(forgetOut).toContain("已归档 #1");
	});
});
