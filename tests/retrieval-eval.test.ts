import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	ensureClueStorage,
	loadClueConfig,
	rememberMemory,
	searchMemories,
	type ClueConfig,
	type CluePaths,
} from "../src/core/index.ts";
import { Database } from "../src/core/sqlite.ts";
import { RECALL_SCHEMA_VERSION, indexRecallSessions, recallSessions, showSessionWindow } from "../src/recall/index.ts";

interface EvalCase {
	slice: "cjk_2char" | "cjk_tech_compound" | "code_ident" | "mixed_bilingual" | "long_msg_needle" | "synonyms";
	query: string;
	project?: string | null;
	allProjects?: boolean;
	/** Graded relevance map: target ID -> rel (2 = exact target, 1 = relevant) */
	relevant: Record<string, number>;
	/** Expected term that must appear inside top-1 snippet (recall only) */
	expectedSnippetTerm?: string;
}

function computeRecallAtK(retrieved: readonly string[], relevant: Record<string, number>, k: number): number {
	const relIds = Object.keys(relevant).filter(id => (relevant[id] ?? 0) > 0);
	if (relIds.length === 0) return 1;
	const topK = new Set(retrieved.slice(0, k));
	const hits = relIds.filter(id => topK.has(id)).length;
	return hits / relIds.length;
}

function computeMrrAtK(retrieved: readonly string[], relevant: Record<string, number>, k: number): number {
	const topK = retrieved.slice(0, k);
	for (let i = 0; i < topK.length; i++) {
		if ((relevant[topK[i]!] ?? 0) > 0) return 1 / (i + 1);
	}
	return 0;
}

function computeNdcgAtK(retrieved: readonly string[], relevant: Record<string, number>, k: number): number {
	const dcg = (ids: readonly string[]) =>
		ids.slice(0, k).reduce((sum, id, idx) => {
			const rel = relevant[id] ?? 0;
			return sum + (Math.pow(2, rel) - 1) / Math.log2(idx + 2);
		}, 0);
	const ideal = Object.entries(relevant)
		.sort((a, b) => b[1] - a[1])
		.map(([id]) => id);
	const idcg = dcg(ideal);
	return idcg === 0 ? 1 : dcg(retrieved) / idcg;
}

let tempRoot = "";
let fakeHome = "";
let memHome = "";
let config: ClueConfig;
let paths: CluePaths;

beforeEach(() => {
	tempRoot = mkdtempSync(join(tmpdir(), "clue-retrieval-eval-"));
	fakeHome = join(tempRoot, "home");
	memHome = join(tempRoot, "memory");
	mkdirSync(fakeHome, { recursive: true });
	config = loadClueConfig(memHome);
	paths = ensureClueStorage(config);
});

afterEach(() => {
	rmSync(tempRoot, { recursive: true, force: true });
});

describe("deterministic retrieval eval harness (BM25F + Chunked FTS5 + RRF)", () => {
	test("meets Recall@5, MRR@5, and nDCG@5 floors across all slices for searchMemories (BM25F)", () => {
		const invoker = { harness: "eval", session: "eval-mem" };
		const seeded: Record<string, number> = {};
		const add = (
			key: string,
			input: { kind: "preference" | "decision" | "pitfall"; scope: string; title: string; body: string; tags?: string[]; paths?: string[]; aliases?: string[] },
		) => {
			const r = rememberMemory(config, paths, input, { invoker });
			expect(r.ok).toBe(true);
			seeded[key] = r.memory!.id;
		};

		add("deadlock", {
			kind: "pitfall",
			scope: "alpha",
			title: "SQLite WAL 并发写入死锁与 busy_timeout 顺序",
			body: "必须先设置 PRAGMA busy_timeout 再切换 WAL，否则并发读会立即触发 ERR_SQLITE_BUSY 死锁报错。",
			tags: ["sqlite", "wal", "死锁"],
			paths: ["src/recall/db.ts"],
		});
		add("vec_index", {
			kind: "decision",
			scope: "alpha",
			title: "放弃向量化索引改用本地确定性分词",
			body: "系统分词器会把向量化错切成向+量化，改用保留位置与词频的重叠 bigram 与 FTS5。",
			tags: ["索引", "检索", "向量化"],
			paths: ["src/core/text.ts"],
		});
		add("retry_code", {
			kind: "pitfall",
			scope: "alpha",
			title: "getUserMaxRetry 在空配置下返回 NaN",
			body: "解析用户重试上限 getUserMaxRetry 时未校验非负整数，导致重试循环直接跳过。",
			tags: ["retry", "config"],
			paths: ["src/core/config.ts"],
		});
		add("auth_jwt", {
			kind: "decision",
			scope: "alpha",
			title: "API 网关统一采用 OAuth2 + JWT 令牌校验",
			body: "所有外部接口统一验证 Bearer JWT token 并强制校验过期时间与签名算法。",
			tags: ["oauth", "jwt", "token"],
			aliases: ["鉴权方案", "登录态校验"],
		});
		add("hot_reload", {
			kind: "pitfall",
			scope: "alpha",
			title: "开发态热更新丢失 WebSocket 订阅句柄",
			body: "模块热更新重新挂载时未清理旧监听器，导致重复推送和内存缓慢上涨。",
			tags: ["热更新", "hmr", "websocket"],
		});
		add("idempotent", {
			kind: "decision",
			scope: "alpha",
			title: "支付回调接口必须保证幂等性",
			body: "按订单外部流水号建立唯一约束，重复回调直接返回已处理状态。",
			tags: ["幂等性", "支付"],
		});
		add("cross_proj_lock", {
			kind: "pitfall",
			scope: "beta",
			title: "Windows 杀毒软件占句柄导致 renameSync 报 EPERM",
			body: "原子替换配置文件时 Windows Defender 短暂占用句柄，需在 src/core/lock.ts 增加指数退避重试。",
			tags: ["windows", "rename", "eperm", "lock"],
			paths: ["src/core/lock.ts"],
		});
		add("global_rollback", {
			kind: "preference",
			scope: "global",
			title: "所有破坏性改动前必须留可一键回滚备份",
			body: "改配置和迁移数据前先落盘备份，确保任何时候可以干净回滚到修改前状态。",
			tags: ["回滚", "备份"],
		});
		add("distractor1", {
			kind: "preference",
			scope: "alpha",
			title: "界面保持紧凑留白克制",
			body: "列表优先单行清晰展示，不堆砌过多装饰图标和嵌套卡片。",
			tags: ["ui", "排版"],
		});
		add("distractor2", {
			kind: "decision",
			scope: "alpha",
			title: "日志统一输出 ISO-8601 UTC 时间戳",
			body: "所有后台任务和导出记录统一使用 UTC ISO 时间戳避免跨时区混乱。",
			tags: ["logging", "timezone"],
		});

		const cases: EvalCase[] = [
			{ slice: "cjk_2char", query: "死锁", project: "alpha", relevant: { [String(seeded.deadlock)]: 2 } },
			{ slice: "cjk_2char", query: "回滚", project: "alpha", relevant: { [String(seeded.global_rollback)]: 2 } },
			{ slice: "cjk_tech_compound", query: "向量化", project: "alpha", relevant: { [String(seeded.vec_index)]: 2 } },
			{ slice: "cjk_tech_compound", query: "热更新", project: "alpha", relevant: { [String(seeded.hot_reload)]: 2 } },
			{ slice: "cjk_tech_compound", query: "幂等性", project: "alpha", relevant: { [String(seeded.idempotent)]: 2 } },
			{ slice: "code_ident", query: "getUserMaxRetry", project: "alpha", relevant: { [String(seeded.retry_code)]: 2 } },
			{ slice: "code_ident", query: "max retry", project: "alpha", relevant: { [String(seeded.retry_code)]: 2 } },
			{ slice: "code_ident", query: "ERR_SQLITE_BUSY", project: "alpha", relevant: { [String(seeded.deadlock)]: 2 } },
			{ slice: "code_ident", query: "src/core/lock.ts", project: "alpha", relevant: { [String(seeded.cross_proj_lock)]: 2 } },
			{ slice: "mixed_bilingual", query: "SQLite死锁", project: "alpha", relevant: { [String(seeded.deadlock)]: 2 } },
			{ slice: "mixed_bilingual", query: "Windows renameSync EPERM", project: "alpha", relevant: { [String(seeded.cross_proj_lock)]: 2 } },
			{ slice: "synonyms", query: "鉴权", project: "alpha", relevant: { [String(seeded.auth_jwt)]: 2 } },
			{ slice: "synonyms", query: "deadlock", project: "alpha", relevant: { [String(seeded.deadlock)]: 2 } },
		];

		let sumRecall = 0;
		let sumMrr = 0;
		let sumNdcg = 0;
		const failures: string[] = [];

		for (const c of cases) {
			const hits = searchMemories(paths, { query: c.query, scope: c.project, limit: 5, recordUsage: false });
			const ids = hits.map(h => String(h.id));
			const r5 = computeRecallAtK(ids, c.relevant, 5);
			const mrr = computeMrrAtK(ids, c.relevant, 5);
			const ndcg = computeNdcgAtK(ids, c.relevant, 5);
			sumRecall += r5;
			sumMrr += mrr;
			sumNdcg += ndcg;
			if (mrr < 0.5) {
				failures.push(`[${c.slice}] "${c.query}" expected=${Object.keys(c.relevant).join(",")} got=${ids.join(",")}`);
			}
		}

		expect(failures).toEqual([]);
		expect(sumRecall / cases.length).toBeGreaterThanOrEqual(0.95);
		expect(sumMrr / cases.length).toBeGreaterThanOrEqual(0.9);
		expect(sumNdcg / cases.length).toBeGreaterThanOrEqual(0.9);

		// Verify intentional cross-project soft-boost vs explicit strictScope
		const softCross = searchMemories(paths, { query: "Windows renameSync EPERM", scope: "alpha", recordUsage: false });
		expect(softCross[0]?.id).toBe(seeded.cross_proj_lock);
		const strictBlocked = searchMemories(paths, {
			query: "Windows renameSync EPERM",
			scope: "alpha",
			strictScope: true,
			recordUsage: false,
		});
		expect(strictBlocked.some(h => h.id === seeded.cross_proj_lock)).toBe(false);

		// Verify exclusion `-term`
		const excluded = searchMemories(paths, { query: "SQLite -死锁", scope: "alpha", recordUsage: false });
		expect(excluded.some(h => h.id === seeded.deadlock)).toBe(false);
	}, 15_000);

	test("meets Recall@5, MRR@5, nDCG@5, and Snippet Hit Rate across chunked recallSessions (including 12k-char tail needle)", () => {
		const claudeAlpha = join(fakeHome, ".claude", "projects", "-Users-alice-workspace-alpha");
		const claudeBeta = join(fakeHome, ".claude", "projects", "-Users-alice-workspace-beta");
		mkdirSync(claudeAlpha, { recursive: true });
		mkdirSync(claudeBeta, { recursive: true });

		const writeSession = (dir: string, file: string, cwd: string, messages: Array<{ role: "user" | "assistant"; ts: string; content: string }>) => {
			writeFileSync(
				join(dir, file),
				messages
					.map(m =>
						JSON.stringify({
							type: m.role,
							cwd,
							timestamp: m.ts,
							message: { role: m.role, content: m.content },
						}),
					)
					.join("\n") + "\n",
			);
		};

		// 12,000-char assistant response with the crucial conclusion at offset ~11,400 (well past old 8,000 cap!)
		const fillerBlock = "常规日志输出：检查构建产物、校验环境变量与网络连通性状态正常，继续执行下一步排查流程。\n".repeat(260);
		expect(fillerBlock.length).toBeGreaterThan(10_000);
		const tailConclusion =
			"最终根因定位：长对话尾部结论尾针 sentinel_tail_resolution_9981 是因为数据库连接池最大连接数在热更新后未释放导致的死锁，改为单连接 WAL 池后彻底修复。";
		const longMsg = `${fillerBlock}\n\n## 最终结论\n${tailConclusion}`;

		writeSession(claudeAlpha, "s-long.jsonl", "/Users/alice/workspace/alpha", [
			{ role: "user", ts: "2026-12-10T09:00:00.000Z", content: "请完整排查线上长日志并给出根因结论" },
			{ role: "assistant", ts: "2026-12-10T09:05:00.000Z", content: longMsg },
		]);
		writeSession(claudeAlpha, "s-code.jsonl", "/Users/alice/workspace/alpha", [
			{ role: "user", ts: "2026-12-11T10:00:00.000Z", content: "修复 getUserMaxRetry 在 src/core/config.ts 里返回 NaN 的问题" },
			{ role: "assistant", ts: "2026-12-11T10:02:00.000Z", content: "已增加 Number.isFinite 正整数校验，解决 ERR_SQLITE_BUSY 与非法配置。" },
		]);
		writeSession(claudeAlpha, "s-vec.jsonl", "/Users/alice/workspace/alpha", [
			{ role: "user", ts: "2026-12-12T10:00:00.000Z", content: "为什么不用向量化模型而改用确定性词频检索？" },
			{ role: "assistant", ts: "2026-12-12T10:02:00.000Z", content: "向量化索引难以编辑和撤回，本地 FTS5 配合双语同义词与幂等性校验更可控。" },
		]);
		writeSession(claudeAlpha, "s-auth.jsonl", "/Users/alice/workspace/alpha", [
			{ role: "user", ts: "2026-12-13T10:00:00.000Z", content: "我们的 OAuth2 JWT token 刷新策略怎么定的？" },
			{ role: "assistant", ts: "2026-12-13T10:02:00.000Z", content: "采用短有效期 access token 搭配安全 HttpOnly refresh cookie，避免本地明文存储。" },
		]);
		writeSession(claudeBeta, "s-beta.jsonl", "/Users/alice/workspace/beta", [
			{ role: "user", ts: "2026-12-14T10:00:00.000Z", content: "beta 项目私有数据库连接池密码策略" },
		]);

		indexRecallSessions(paths.recallDbPath, { homeDir: fakeHome, harness: "claude", rebuild: true });

		// Verify long message was stored intact (NOT truncated at 8k!) and show respects 2k default vs --full
		const shownDefault = showSessionWindow(paths.recallDbPath, { idPrefix: "claude:s-long", project: "alpha", full: false });
		expect(shownDefault.ok).toBe(true);
		expect(shownDefault.messages![1]!.content).toContain("[truncated; pass --full for complete text]");

		const shownFull = showSessionWindow(paths.recallDbPath, { idPrefix: "claude:s-long", project: "alpha", full: true });
		expect(shownFull.ok).toBe(true);
		expect(shownFull.messages![1]!.content).toContain("sentinel_tail_resolution_9981");
		expect(shownFull.messages![1]!.content.length).toBeGreaterThan(10_000);

		const recallCases: EvalCase[] = [
			{
				slice: "long_msg_needle",
				query: "sentinel_tail_resolution_9981",
				project: "alpha",
				relevant: { "claude:s-long": 2 },
				expectedSnippetTerm: "sentinel_tail_resolution_9981",
			},
			{
				slice: "cjk_tech_compound",
				query: "数据库连接池",
				project: "alpha",
				relevant: { "claude:s-long": 2 },
				expectedSnippetTerm: "数据库连接池",
			},
			{
				slice: "cjk_2char",
				query: "死锁",
				project: "alpha",
				relevant: { "claude:s-long": 2 },
				expectedSnippetTerm: "死锁",
			},
			{
				slice: "cjk_tech_compound",
				query: "向量化",
				project: "alpha",
				relevant: { "claude:s-vec": 2 },
				expectedSnippetTerm: "向量化",
			},
			{
				slice: "cjk_tech_compound",
				query: "上次排查数据库连接池死锁的问题",
				project: "alpha",
				relevant: { "claude:s-long": 2 },
				expectedSnippetTerm: "数据库连接池",
			},
			{
				slice: "code_ident",
				query: "getUserMaxRetry",
				project: "alpha",
				relevant: { "claude:s-code": 2 },
				expectedSnippetTerm: "getUserMaxRetry",
			},
			{
				slice: "code_ident",
				query: "max retry",
				project: "alpha",
				relevant: { "claude:s-code": 2 },
				expectedSnippetTerm: "getUserMaxRetry",
			},
			{
				slice: "mixed_bilingual",
				query: "ERR_SQLITE_BUSY | 幂等性",
				project: "alpha",
				relevant: { "claude:s-code": 2, "claude:s-vec": 2 },
			},
			{
				slice: "synonyms",
				query: "鉴权",
				project: "alpha",
				relevant: { "claude:s-auth": 2 },
			},
		];

		let sumRecall = 0;
		let sumMrr = 0;
		let sumNdcg = 0;
		let snippetChecks = 0;
		let snippetHits = 0;

		for (const c of recallCases) {
			const hits = recallSessions(paths.recallDbPath, { query: c.query, project: c.project, limit: 5 });
			const ids = hits.map(h => h.sessionId);
			sumRecall += computeRecallAtK(ids, c.relevant, 5);
			sumMrr += computeMrrAtK(ids, c.relevant, 5);
			sumNdcg += computeNdcgAtK(ids, c.relevant, 5);
			if (c.expectedSnippetTerm && hits.length > 0) {
				snippetChecks++;
				if (hits[0]!.snippet.toLowerCase().includes(c.expectedSnippetTerm.toLowerCase())) {
					snippetHits++;
				}
			}
		}

		expect(sumRecall / recallCases.length).toBeGreaterThanOrEqual(0.95);
		expect(sumMrr / recallCases.length).toBeGreaterThanOrEqual(0.9);
		expect(sumNdcg / recallCases.length).toBeGreaterThanOrEqual(0.9);
		expect(snippetHits / snippetChecks).toBe(1);

		// Strict privacy fence: beta must NOT appear under project alpha unless allProjects: true
		const scopedDb = recallSessions(paths.recallDbPath, { query: "数据库连接池", project: "alpha" });
		expect(scopedDb.some(h => h.project === "beta")).toBe(false);

		// Message-level date filtering (since + until)
		const dateFiltered = recallSessions(paths.recallDbPath, {
			query: "数据库连接池 | getUserMaxRetry | 向量化",
			project: "alpha",
			since: "2026-12-11T00:00:00.000Z",
			until: "2026-12-11T23:59:59.000Z",
		});
		expect(dateFiltered.map(h => h.sessionId)).toEqual(["claude:s-code"]);
	});

	test("seamlessly migrates legacy v0/v2 recall.db into v3 chunked FTS5 without data loss", () => {
		const legacyDbPath = join(tempRoot, "legacy-recall.db");
		const db = new Database(legacyDbPath);
		db.exec(`
			CREATE TABLE index_sources (source_key TEXT PRIMARY KEY, harness TEXT NOT NULL, path TEXT NOT NULL, mtime_ms INTEGER NOT NULL, size_bytes INTEGER NOT NULL, indexed_at TEXT NOT NULL);
			CREATE TABLE sessions (id TEXT PRIMARY KEY, source_key TEXT NOT NULL, harness TEXT NOT NULL, project TEXT NOT NULL, cwd TEXT NOT NULL, title TEXT NOT NULL, first_user_msg TEXT NOT NULL DEFAULT '', last_user_msg TEXT NOT NULL DEFAULT '', source_path TEXT NOT NULL, started_at TEXT NOT NULL, updated_at TEXT NOT NULL, is_noise INTEGER NOT NULL DEFAULT 0, msg_count INTEGER NOT NULL DEFAULT 0);
			CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, seq INTEGER NOT NULL, role TEXT NOT NULL, ts TEXT NOT NULL, content TEXT NOT NULL);
			CREATE VIRTUAL TABLE messages_fts USING fts5(content, content='messages', content_rowid='id', tokenize='trigram');
			CREATE VIRTUAL TABLE messages_fts_bi USING fts5(bi, tokenize='unicode61');
			INSERT INTO sessions VALUES ('agy:legacy1', 'agy:legacy1', 'agy', 'alpha', '/tmp/alpha', 'Legacy chat', '死锁排查', '死锁排查', '/tmp/legacy.jsonl', '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z', 0, 1);
			INSERT INTO messages (session_id, seq, role, ts, content) VALUES ('agy:legacy1', 1, 'user', '2026-11-01T00:00:00Z', '老版本数据库遗留的死锁与向量化问题');
		`);
		db.close();

		// Reading triggers transparent one-time upgrade to v3 and backfills message_chunks + chunks_fts
		const hits = recallSessions(legacyDbPath, { query: "死锁", project: "alpha" });
		expect(hits).toHaveLength(1);
		expect(hits[0]!.sessionId).toBe("agy:legacy1");

		const verifyDb = new Database(legacyDbPath, { readonly: true });
		const ver = (verifyDb.query("PRAGMA user_version").get() as { user_version: number }).user_version;
		const chunks = (verifyDb.query("SELECT COUNT(*) AS n FROM message_chunks").get() as { n: number }).n;
		verifyDb.close();
		expect(ver).toBe(RECALL_SCHEMA_VERSION);
		expect(chunks).toBe(1);
	});
});
