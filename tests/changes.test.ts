import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
	atomicWriteFileSync,
	buildDreamPacket,
	buildDreamPlan,
	buildReceiptData,
	collectDreamRuleHashes,
	completeTitle,
	ensureClueStorage,
	evaluateBootHealthQuick,
	evaluateMemoryHealth,
	executeDreamPlan,
	findRelated,
	findRelatedRules,
	formatMemoryList,
	formatMemorySearch,
	groupRelated,
	listMemoryChanges,
	loadClueConfig,
	markDreamDone,
	readMemories,
	searchMemories,
	splitRulePassages,
	unmatchedTerms,
	rememberMemory,
	setMemoryArchived,
	setMemoryPinned,
	undoMemoryCommit,
	updateMemory,
	updateProjectBrief,
	type ClueConfig,
	type CluePaths,
	type MemoryBatchOperation,
	type RememberInput,
} from "../src/core/index.ts";
import { insertMessageWithChunks, listMemoryOrigins, listMemoryQuotes, messageMatchesQuote, openRecallDb, readMemorySource, stampSourceKey } from "../src/recall/index.ts";

const A = { harness: "omp", session: "sess-a" };
const B = { harness: "claude", session: "sess-b" };

let dir: string;
let config: ClueConfig;
let paths: CluePaths;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "clue-changes-"));
	config = loadClueConfig(dir);
	paths = ensureClueStorage(config);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function remember(input: Partial<RememberInput>, invoker = A, defaultScope: string | null = "alpha") {
	const res = rememberMemory(config, paths, { kind: "decision", title: "标题", body: "正文。", ...input }, { defaultScope, invoker });
	if (!res.ok) throw new Error(res.message);
	return res.memory!;
}
const undo = (targetSha: string) => undoMemoryCommit(paths.home, { targetSha, restoreReadOnly: config.readOnlyGuard });
const titleOf = (id: number) => readMemories(paths).find(m => m.id === id)?.title;

function addSession(id: string, project: string, messages: Array<[role: string, ts: string, content: string, withdrawn?: boolean]>): void {
	const db = openRecallDb(paths.recallDbPath);
	try {
		db.query(
			`INSERT INTO sessions (id, source_key, harness, project, cwd, title, source_path, started_at, updated_at, msg_count)
			 VALUES (?, ?, ?, ?, '', '', '', '', '', ?)`,
		).run(id, stampSourceKey(id), id.split(":")[0]!, project, messages.length);
		messages.forEach(([role, ts, content, withdrawn], i) => insertMessageWithChunks(db, id, i + 1, role, ts, content, withdrawn));
		db.query("UPDATE sessions SET updated_at = (SELECT MAX(ts) FROM messages WHERE session_id = ?) WHERE id = ?").run(id, id);
	} finally {
		db.close();
	}
}

describe("change list and single-change undo", () => {
	test("lists every session's changes and undoes one without touching the others", () => {
		const first = remember({ title: "会话甲的决定", body: "甲方案。" });
		const second = remember({ title: "会话乙的决定", body: "乙方案。" }, B);

		const changes = listMemoryChanges(paths);
		expect(changes.map(c => [c.ids[0], c.harness, c.action])).toEqual([[second.id, "claude", "added"], [first.id, "omp", "added"]]);

		expect(undo(changes[1]!.undo!).ok).toBe(true);
		expect(readMemories(paths).map(m => m.id)).toEqual([second.id]);
	});

	test("an undone change can be brought back, and receipts follow", () => {
		const m = remember({ title: "原来的标题" });
		updateMemory(config, paths, { id: m.id, title: "改过的标题" }, { invoker: A });

		expect(undo(listMemoryChanges(paths)[0]!.undo!).ok).toBe(true);
		expect(titleOf(m.id)).toBe("原来的标题");
		const undone = listMemoryChanges(paths)[0]!;
		expect(undone.reverted).toBe(true);
		expect(buildReceiptData(paths, { project: "alpha", session: A.session }).changes.map(c => c.action)).toEqual(["added"]);

		expect(undo(undone.undo!).ok).toBe(true);
		expect(titleOf(m.id)).toBe("改过的标题");
		expect(listMemoryChanges(paths)[0]!.reverted).toBe(false);
		expect(buildReceiptData(paths, { project: "alpha", session: A.session }).changes.map(c => c.action)).toEqual(["added", "updated"]);

		expect(undo(listMemoryChanges(paths)[0]!.undo!).ok).toBe(true);
		expect(titleOf(m.id)).toBe("原来的标题");
	});

	test("refuses to undo an edit that a later edit builds on", () => {
		const m = remember({ title: "第一版" });
		updateMemory(config, paths, { id: m.id, title: "第二版" }, { invoker: A });
		updateMemory(config, paths, { id: m.id, title: "第三版" }, { invoker: B });

		const [latest, middle] = listMemoryChanges(paths);
		expect(middle!.undo).toBeNull();
		expect(undo(middle!.commit)).toMatchObject({ ok: false, code: "changed_since" });
		expect(titleOf(m.id)).toBe("第三版");

		expect(undo(latest!.undo!).ok).toBe(true);
		const unlocked = listMemoryChanges(paths)[1]!;
		expect(undo(unlocked.undo!).ok).toBe(true);
		expect(titleOf(m.id)).toBe("第一版");
	});

	test("undoing an undone creation never overwrites a memory that reused its number", () => {
		const m = remember({ title: "先写的" });
		undo(listMemoryChanges(paths)[0]!.undo!);
		const reused = remember({ title: "后写的" }, B);
		expect(reused.id).toBe(m.id);

		const old = listMemoryChanges(paths)[1]!;
		expect(old).toMatchObject({ reverted: true, undo: null });
		const undoCommit = execFileSync("git", ["-C", dir, "rev-parse", "HEAD~1"], { encoding: "utf8" }).trim();
		expect(undo(undoCommit).ok).toBe(false);
		expect(titleOf(m.id)).toBe("后写的");
	});

	test("tidy batches and briefs toggle too; paging continues after a commit", () => {
		const m = remember({ title: "归档我" });
		executeDreamPlan(config, paths, { invoker: A, operations: [{ type: "archive", id: m.id }] });
		updateProjectBrief(config, paths, { project: "alpha", goal: "目标" }, { defaultProject: "alpha", invoker: A });

		const [brief, batch, added] = listMemoryChanges(paths);
		expect([brief!.action, batch!.action, added!.action]).toEqual(["brief", "dream-apply", "added"]);
		expect(listMemoryChanges(paths, { before: brief!.commit, limit: 1 })).toEqual([batch!]);
		expect(listMemoryChanges(paths, { before: "0000000" })).toEqual([]);

		undo(batch!.undo!);
		expect(readMemories(paths)[0]!.status).toBe("active");
		undo(listMemoryChanges(paths)[1]!.undo!);
		expect(readMemories(paths)[0]!.status).toBe("archived");

		expect(undo(brief!.undo!).ok).toBe(true);
		expect(JSON.parse(readFileSync(paths.briefsPath, "utf8"))).toEqual({});
		expect(undo(listMemoryChanges(paths)[0]!.undo!).ok).toBe(true);
		expect(JSON.parse(readFileSync(paths.briefsPath, "utf8")).alpha.goal).toBe("目标");
	});

	test("a write based on an outdated copy is refused", () => {
		const m = remember({ title: "打开时的标题" });
		const before = m.updated_at;
		const newer = updateMemory(config, paths, { id: m.id, title: "别处改过" }, { invoker: B }).memory!;
		// Two writes can land in the same millisecond on a fast machine.
		const stale = before === newer.updated_at ? "2020-01-01T00:00:00.000Z" : before;

		expect(updateMemory(config, paths, { id: m.id, title: "旧窗口保存", ifUpdatedAt: stale }, { invoker: A })).toMatchObject({ ok: false, code: "stale" });
		expect(setMemoryArchived(config, paths, m.id, true, { invoker: A, ifUpdatedAt: stale })).toMatchObject({ ok: false, code: "stale" });
		expect(titleOf(m.id)).toBe("别处改过");
		expect(updateMemory(config, paths, { id: m.id, title: "新窗口保存", ifUpdatedAt: newer.updated_at }, { invoker: A }).ok).toBe(true);
	});
});

test("refusals the caller can act on carry a code", () => {
	const m = remember({ title: "置顶的", pinned: true });
	expect(setMemoryArchived(config, paths, m.id, true, { invoker: A })).toMatchObject({ ok: false, code: "pinned" });
	expect(updateMemory(config, paths, { id: m.id, title: "改" }, { invoker: A })).toMatchObject({ ok: false, code: "pinned" });
	const long = remember({ title: "放不下", body: "字".repeat(400) });
	config = { ...config, limits: { ...config.limits, bootCoreChars: 100 } };
	expect(setMemoryPinned(config, paths, long.id, true, { invoker: A })).toMatchObject({ ok: false, code: "core_full" });
});

describe("current-project scope", () => {
	test('"project" resolves to the current project, or is refused when there is none', () => {
		expect(remember({ scope: "project" }).scope).toBe("alpha");
		expect(rememberMemory(config, paths, { kind: "decision", title: "t", body: "b", scope: "Project" }, { defaultScope: null, invoker: A }).ok).toBe(false);
		const m = remember({ scope: "global", title: "通用", body: "先放全局。" });
		expect(updateMemory(config, paths, { id: m.id, scope: "当前项目" }, { defaultScope: "beta", invoker: A }).memory!.scope).toBe("beta");
		expect(updateMemory(config, paths, { id: m.id, scope: "project" }, { invoker: A }).ok).toBe(false);
	});
});

describe("memory source", () => {
	const at = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();

	test("finds the quoted user message, ignoring spacing and later repeats", () => {
		addSession("omp:sess-a", "alpha", [
			["user", at(-30), "标志请直接对齐 magpie，\n不要自己找了"],
			["assistant", at(-29), "好，不要自己找了"],
			["user", at(-5), "继续"],
			["user", at(30), "标志请直接对齐 magpie，不要自己找了"],
		]);
		const m = remember({ title: "标志来源", quote: "「标志请直接对齐magpie，不要自己找了」" });
		const source = readMemorySource(paths, m.id, { window: 1 });
		expect(source).toMatchObject({ status: "quote", anchorSeq: 1, origin: { sessionId: "omp:sess-a", project: "alpha" } });
		expect(source.messages.map(x => x.seq)).toEqual([1, 2]);
	});

	test("falls back to the moment of writing when there is no quote or it was never said", () => {
		addSession("omp:sess-a", "alpha", [["user", at(-30), "第一句"], ["user", at(-5), "第二句"], ["user", at(30), "第三句"]]);
		const plain = remember({ title: "没有原话" });
		const invented = remember({ title: "编出来的原话", body: "另一条。", quote: "用户没说过这句" });
		expect(readMemorySource(paths, plain.id)).toMatchObject({ status: "moment", anchorSeq: 2 });
		expect(readMemorySource(paths, invented.id)).toMatchObject({ status: "moment", anchorSeq: 2 });
	});

	test("a message the user took back is not a source, and quotes nobody said are pointed out", () => {
		addSession("omp:sess-a", "alpha", [
			["user", at(-30), "备份每天跑一次", true],
			["user", at(-29), "备份多久跑一次我还没想好"],
			["assistant", at(5), "好"],
		]);
		const taken = remember({ title: "备份频率", body: "每天。", quote: "备份每天跑一次" });
		const said = remember({ title: "备份待定", body: "还没定。", quote: "我还没想好" });
		const tidied = remember({ title: "改过字的原话", body: "另一条。", quote: "备份多久跑一次，我没想好" });
		expect(readMemorySource(paths, taken.id)).toMatchObject({ status: "moment", anchorSeq: 2 });
		expect(buildDreamPlan(config, paths, { homeDir: dir }).quoteProblems).toEqual([
			{ id: taken.id, problem: "withdrawn" },
			{ id: tidied.id, problem: "missing" },
		]);
		expect(buildDreamPacket(config, paths, { homeDir: dir })).toContain(`#${taken.id} 备份频率：这句话只出现在用户已撤回的消息里`);
		expect(readMemorySource(paths, said.id)).toMatchObject({ status: "quote", anchorSeq: 2 });
	});

	test("expanding a memory says whether the user's own words back it", () => {
		const quoted = remember({ title: "有原话", kind: "preference", quote: "以后都用深色" });
		remember({ title: "没有原话", body: "另一条。" });
		remember({ title: "踩坑", body: "第三条。", kind: "pitfall" });
		updateMemory(config, paths, { id: quoted.id, body: "默认深色。" }, { invoker: A });
		const [a, b, c] = formatMemoryList(readMemories(paths).map(m => ({ ...m, hit_count: 0, last_hit_at: "" })), listMemoryQuotes(paths)).split("\n\n");
		expect(a).toMatch(/依据：用户原话「以后都用深色」（\d{4}-\d{2}-\d{2}）/);
		expect(b).toContain("依据：没有保存用户原话");
		expect(c).not.toContain("依据");
	});

	test("words saved by a tool that does not name its conversation are still shown", () => {
		addSession("omp:sess-a", "alpha", [["user", at(-5), "记住这个"]]);
		const m = remember({ title: "来自命令行", quote: "提交前都要跑测试" }, { harness: "cli", session: "" });
		expect(listMemoryQuotes(paths).get(m.id)?.text).toBe("提交前都要跑测试");
		expect(readMemorySource(paths, m.id).status).toBe("none");
		expect(buildDreamPlan(config, paths, { homeDir: dir }).quoteProblems).toEqual([]);
	});

	test("later edits without a quote keep the original source; missing conversations have none", () => {
		addSession("omp:sess-a", "alpha", [["user", at(-5), "记住这个"]]);
		const m = remember({ title: "会改的" });
		const gone = remember({ title: "会话已删", body: "找不到。" }, B);
		updateMemory(config, paths, { id: m.id, title: "改过了" }, { invoker: B });
		expect(readMemorySource(paths, m.id).origin!.sessionId).toBe("omp:sess-a");
		expect(readMemorySource(paths, gone.id)).toMatchObject({ status: "none", origin: null, messages: [] });
		expect([...listMemoryOrigins(paths).keys()]).toEqual([m.id]);
	});

	test("a quote containing a credential is dropped without blocking the write", () => {
		const m = remember({ title: "带密钥的原话", quote: "token = sk-proj-abcdefghijklmnopqrstuvwxyz123456" });
		expect(m.id).toBe(1);
		expect(execFileSync("git", ["-C", dir, "log", "--format=%B"], { encoding: "utf8" })).not.toContain("sk-proj");
	});
});

describe("tidy repairs", () => {
	function rewrite(edit: (row: Record<string, unknown>) => void): void {
		const rows = readFileSync(paths.memoriesPath, "utf8").trim().split("\n").map(l => JSON.parse(l) as Record<string, unknown>);
		rows.forEach(edit);
		atomicWriteFileSync(paths.memoriesPath, `${rows.map(r => JSON.stringify(r)).join("\n")}\n`, { readOnly: config.readOnlyGuard });
		execFileSync("git", ["-C", dir, "commit", "-qam", "test: damage"]);
	}

	test("completes cut titles and refiles literal project scopes, in one undoable commit", () => {
		addSession("omp:sess-a", "alpha", [["user", "", "x"]]);
		const cut = remember({ title: "占位", body: "习惯把机械任务（如隔固定时间依序发版、长时冒烟和批量截图）下放给独立执行窗格跑，主对话只守最终检查结果。其他说明。" });
		const lost = remember({ title: "归错的", body: "归到了字面项目名。" });
		rewrite(row => {
			if (row.id === cut.id) row.title = "习惯把机械任务（如隔固定…";
			if (row.id === lost.id) row.scope = "project";
		});

		const { actions } = buildDreamPlan(config, paths);
		expect(actions).toMatchObject([
			{ type: "rescope", id: lost.id, toScope: "alpha", certain: true },
			{ type: "retitle", id: cut.id, toTitle: "习惯把机械任务下放给独立执行窗格跑，主对话只守最终检查结果", certain: true },
		]);
		expect(executeDreamPlan(config, paths, { invoker: A }).ok).toBe(true);
		expect(readMemories(paths).map(m => [m.title.endsWith("…"), m.scope])).toEqual([[false, "alpha"], [false, "alpha"]]);
		expect(undo(listMemoryChanges(paths)[0]!.undo!).ok).toBe(true);
		expect(readMemories(paths)[1]!.scope).toBe("project");
	});

	test("a batch skips entries changed after the plan was read and commits only the rest", () => {
		const a = remember({ title: "甲", body: "第一条完整标题。" });
		const b = remember({ title: "乙", body: "第二条完整标题。" });
		rewrite(row => { row.title = row.id === a.id ? "第一条完…" : "第二条完…"; });
		const plan = buildDreamPlan(config, paths).actions;
		expect(plan.map(x => x.updatedAt)).toEqual([a.updated_at, b.updated_at]);
		const operations = plan.map(x => ({ type: "retitle" as const, id: x.id, title: x.toTitle!, ifUpdatedAt: x.updatedAt }));

		while (new Date().toISOString() === a.updated_at) { /* the race needs a later timestamp */ }
		updateMemory(config, paths, { id: a.id, title: "别处新改的" }, { invoker: B });
		const res = executeDreamPlan(config, paths, { invoker: A, operations });
		expect(res).toMatchObject({ ok: true, applied: 1, changedIds: [b.id], skippedItems: [{ id: a.id, code: "stale" }] });
		expect(res.skipped).toEqual([`#${a.id}: 已被改过`]);
		expect(readMemories(paths).map(m => m.title)).toEqual(["别处新改的", "第二条完整标题"]);
		expect(listMemoryChanges(paths)[0]!.ids).toEqual([b.id]);

		const head = listMemoryChanges(paths)[0]!.commit;
		const again = executeDreamPlan(config, paths, { invoker: A, operations, markDone: true });
		expect(again).toMatchObject({ ok: true, applied: 0, changedIds: [], skippedItems: [{ code: "stale" }, { code: "stale" }] });
		expect(again.commit).toBe(undefined);
		expect(listMemoryChanges(paths)[0]!.commit).toBe(head);
	});

	test("several operations on one entry share its precondition; other skips carry their reason", () => {
		const m = remember({ title: "旧标题", scope: "global" });
		const pinned = remember({ title: "置顶", body: "不能动。", pinned: true });
		const res = executeDreamPlan(config, paths, {
			invoker: A,
			operations: [
				{ type: "rescope", id: m.id, toScope: "beta", ifUpdatedAt: m.updated_at },
				{ type: "retitle", id: m.id, title: "新标题", ifUpdatedAt: m.updated_at },
				{ type: "retitle", id: m.id, title: "新标题" },
				{ type: "retitle", id: m.id, title: "" },
				{ type: "archive", id: pinned.id },
				{ type: "archive", id: 99 },
			],
		});
		expect(readMemories(paths)[0]).toMatchObject({ title: "新标题", scope: "beta" });
		expect(res.skippedItems.map(x => x.code)).toEqual(["unchanged", "invalid", "pinned", "missing"]);
	});

	test("completeTitle never cuts mid-phrase", () => {
		expect(completeTitle("1) 短句。后文", 20)).toBe("短句");
		expect(completeTitle("前半句说完了，后半句非常非常非常非常长", 12)).toBe("前半句说完了");
		expect(completeTitle("没有任何停顿的一整段非常长的文字", 8)).toBeNull();
	});
});

describe("merging and relating entries", () => {
	const merge = (op: object) => executeDreamPlan(config, paths, { invoker: A, operations: [{ type: "merge", ...op } as MemoryBatchOperation] });
	const later = (iso: string) => new Date(Date.parse(iso) + 1).toISOString();

	test("a merge archives the originals in favour of one entry, keeps their origin, and is undone as a whole", () => {
		addSession("omp:sess-a", "alpha", [["user", "2020-01-01T00:00:00.000Z", "以后发版前先跑一遍备份"]]);
		const a = remember({ title: "发版前备份", body: "发版前先备份数据库。", tags: ["发版"], quote: "发版前先跑一遍备份" });
		const b = remember({ title: "备份放两处", body: "发版备份存本机和移动硬盘。", tags: ["备份"], paths: ["ops/backup.md"], evidence: "omp:sess-a#1" });
		const before = readMemories(paths);

		const res = merge({ ids: [a.id, b.id], title: "发版前备份到两处", body: "发版前先备份数据库，存本机和移动硬盘。", asOf: b.updated_at });
		expect(res).toMatchObject({ ok: true, applied: 3, skippedItems: [] });
		const [oldA, oldB, merged] = readMemories(paths);
		expect([oldA, oldB].map(m => [m!.status, m!.superseded_by])).toEqual([["archived", merged!.id], ["archived", merged!.id]]);
		expect(merged).toMatchObject({
			status: "active", kind: "decision", scope: "alpha", tags: ["发版", "备份"], paths: ["ops/backup.md"], evidence: "omp:sess-a#1",
			source: `合并自 #${a.id}、#${b.id}`, created_at: a.created_at,
		});
		expect(listMemoryChanges(paths)[0]!.title).toBe(`合并 #${a.id}、#${b.id} 为 #${merged!.id}「发版前备份到两处」`);
		expect(readMemorySource(paths, merged!.id)).toMatchObject({ status: "quote", anchorSeq: 1, origin: { quote: "发版前先跑一遍备份" } });

		expect(undo(res.commit!).ok).toBe(true);
		expect(readMemories(paths)).toEqual(before);

		const c = remember({ title: "丙", body: "第三条。" });
		executeDreamPlan(config, paths, {
			invoker: A,
			operations: [{ type: "merge", ids: [a.id, b.id], title: "发版前备份", body: "发版前先备份。" }, { type: "archive", id: c.id }],
		});
		expect(listMemoryChanges(paths)[0]!.title).toMatch(/「发版前备份」；另整理 1 条记忆$/);
	});

	test("a merge that would lose or overwrite something changes nothing and says why", () => {
		const a = remember({ title: "甲", body: "第一条。" });
		const b = remember({ title: "乙", body: "第二条。", boundary: "只限测试环境" });
		const c = remember({ title: "丙", body: "第三条。", kind: "pitfall" });
		const d = remember({ title: "丁", body: "第四条。" }, A, "beta");
		const pinned = remember({ title: "戊", body: "第五条。", pinned: true });
		const gone = remember({ title: "己", body: "第六条。" });
		setMemoryArchived(config, paths, gone.id, true, { invoker: A });
		const before = readMemories(paths);
		const head = listMemoryChanges(paths)[0]!.commit;
		const draft = { title: "合并", body: "合并后的正文。" };

		for (const [op, code, why] of [
			[{ ...draft, ids: [a.id] }, "invalid", "至少需要两条"],
			[{ ...draft, ids: [a.id, a.id] }, "invalid", "至少需要两条"],
			[{ ...draft }, "invalid", "至少需要两条"],
			[{ ...draft, ids: [a.id, 99] }, "missing", "不存在"],
			[{ ...draft, ids: [a.id, gone.id] }, "invalid", "已归档"],
			[{ ...draft, ids: [a.id, pinned.id] }, "pinned", "已置顶"],
			[{ ...draft, ids: [a.id, b.id] }, "invalid", "适用边界"],
			[{ ...draft, ids: [a.id, c.id] }, "invalid", "kind"],
			[{ ...draft, ids: [a.id, d.id] }, "invalid", "scope"],
			[{ ...draft, ids: [a.id, b.id], boundary: "", body: "长".repeat(config.limits.bodyChars + 1) }, "invalid", "正文过长"],
			[{ ...draft, ids: [a.id, b.id], boundary: "", body: " " }, "invalid", "不能为空"],
			[{ ...draft, ids: [a.id, b.id], boundary: "", asOf: "2020-01-01T00:00:00.000Z" }, "stale", "读取后被改过"],
			[{ ...draft, ids: [a.id, b.id], boundary: "", asOf: "昨天" }, "invalid", "asOf"],
		] as const) {
			const res = merge(op);
			expect(res).toMatchObject({ applied: 0, changedIds: [], skippedItems: [{ code }] });
			expect(res.skippedItems[0]!.message).toContain(why);
		}
		expect(readMemories(paths)).toEqual(before);
		expect(listMemoryChanges(paths)[0]!.commit).toBe(head);
	});

	test("related entries are grouped by subject; ones the user left alone return only after a change", () => {
		remember({ title: "整套测试留到最后跑", body: "窗格写代码时只跑改到的测试，整套测试全部做完再跑。" });
		remember({ title: "界面配色用暖白", body: "页面背景用暖白，按钮保持圆角。" });
		const b = remember({ title: "整套测试每段都跑", body: "窗格每段交付前都要把整套测试跑一遍。" });
		remember({ title: "数据库用 Postgres", body: "订单写进 Postgres，不用 MySQL。" });
		remember({ title: "整套测试只在夜里跑", body: "窗格的整套测试只在夜里跑。" }, A, "beta");
		const groups = () => buildDreamPlan(config, paths, { projectKey: "alpha" }).relatedGroups.map(g => g.ids);
		expect(groups()).toEqual([[1, 3]]);
		expect(buildDreamPlan(config, paths, { projectKey: "alpha", allProjects: true }).relatedGroups.flatMap(g => g.ids)).not.toContain(2);

		const packet = buildDreamPacket(config, paths, { projectKey: "alpha" });
		expect(packet).toContain("整套测试全部做完再跑");
		expect(packet).toContain("每段交付前都要把整套测试跑一遍");
		expect(packet).not.toContain("只在夜里跑");

		markDreamDone(paths, undefined, [[1, 3]]);
		expect(groups()).toEqual([]);
		while (new Date().toISOString() <= later(new Date(b.updated_at).toISOString())) { /* a later timestamp */ }
		updateMemory(config, paths, { id: b.id, body: "窗格每段交付前都要把整套测试跑两遍。" }, { invoker: A });
		expect(groups()).toEqual([[1, 3]]);
	});

	test("saving an entry points at an older one on the same subject, not at one that shares only common words", () => {
		const row = (id: number, title: string, body: string) => ({ id, scope: "alpha", title, body, tags: [], updated_at: "" });
		const rows = [row(1, "首页卡片保持圆角", "卡片和按钮都用圆角。"), row(2, "会话存储用 Redis", "登录会话写进 Redis。"), row(3, "周报每周五发", "周报写完发到群里。")];
		expect(findRelated(rows, row(4, "会话改用本地文件", "登录会话不再依赖 Redis。")).map(r => r.id)).toEqual([2]);
		expect(findRelated(rows, row(5, "备份放移动硬盘", "每次备份完写进移动硬盘。"))).toEqual([]);
		expect(groupRelated(rows)).toEqual([]);
	});
});

test("CLI reports failures as JSON and exposes the store location", () => {
	const cli = join(import.meta.dir, "..", "src", "cli.ts");
	const env = { ...process.env, CLUE_HOME: dir, CLUE_ROLE: "" };
	const spawn = (args: string[], input?: string) => spawnSync(process.execPath, [cli, ...args], { env, cwd: dir, encoding: "utf8", input });
	const run = (...args: string[]) => {
		const p = spawn(args);
		return { code: p.status, json: JSON.parse(p.stdout) as Record<string, unknown> };
	};
	expect(run("version", "--json").json).toMatchObject({ home: dir, memoriesPath: paths.memoriesPath });
	expect(run("update", "99", "--title", "x", "--json")).toMatchObject({ code: 1, json: { ok: false } });
	expect(run("undo", "HEAD", "--json")).toMatchObject({ code: 1, json: { ok: false } });
	remember({ title: "命令行撤销" });
	expect(run("list", "--origins", "--json").json).toMatchObject({ memories: [{ title: "命令行撤销", origin: null }] });
	const { changes } = run("changes", "--json").json as { changes: Array<{ undo: string }> };
	expect(run("undo", changes[0]!.undo, "--json")).toMatchObject({ code: 0, json: { ok: true } });

	// A malformed selection must never fall through to applying the whole plan.
	const cut = remember({ title: "会被补全的…", body: "会被补全的标题。" });
	for (const input of ['[{"type":"archive","id":1}]', "{}"]) expect(spawn(["dream", "--apply", "--stdin"], input).status).toBe(1);
	expect(spawn(["dream", "--apply", "--only", "x"]).status).toBe(1);
	const none = spawn(["dream", "--apply", "--stdin", "--json"], '{"operations":[]}');
	expect([none.status, JSON.parse(none.stdout).applied]).toEqual([0, 0]);
	expect(titleOf(cut.id)).toBe("会被补全的…");
});

describe("search terms without a match", () => {
	const ask = (query: string) => {
		const hits = searchMemories(paths, { query, recordUsage: false });
		return formatMemorySearch(hits, new Map(), unmatchedTerms(query, hits));
	};

	test("a hit on one stray word is reported; a covered alternative is not", () => {
		remember({ title: "相册应用的定价", body: "一次买断，不做订阅。" });
		remember({ title: "相册应用用 SQLite", body: "本地存储。" });
		expect(ask("相册 值多少钱")).toMatch(/^⚠️ 没有匹配到：「值多少钱」/);
		expect(ask("相册 值多少钱 | 定价")).toMatch(/^#/);
		expect(ask("SQLite 本地存储")).toMatch(/^#/);
		expect(ask("完全无关的词语")).toMatch(/^未检索到匹配的记忆/);
	});
});

describe("rule files", () => {
	const write = (rel: string, text: string) => {
		const path = join(dir, rel);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, text);
		return path;
	};
	/** Windows runners name the temporary directory both `RUNNER~1` and `runneradmin`, so compare what follows it. */
	const inside = (path: string) => path.slice(path.indexOf(basename(dir)));
	const git = (cwd: string, ...args: string[]) =>
		execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { stdio: "ignore" });

	test("without any rule file the plan has no such section", () => {
		remember({});
		const opts = { homeDir: join(dir, "home"), cwd: dir };
		expect(buildDreamPlan(config, paths, opts).rules).toEqual({ files: [], problems: [], related: [] });
		expect(buildDreamPacket(config, paths, opts)).not.toContain("规则文件");
	});

	test("lists shared, project and configured files once, and says which configured ones are missing", () => {
		const shared = write("home/.agents/AGENTS.md", "- 回复用中文，先给结论再补依据。\n");
		mkdirSync(join(dir, "home/.claude"), { recursive: true });
		symlinkSync(shared, join(dir, "home/.claude/CLAUDE.md"));
		const project = write("work/app/AGENTS.md", "- 提交前运行类型检查。\n");
		git(join(dir, "work/app"), "init", "-q");
		git(join(dir, "work/app"), "commit", "-q", "--allow-empty", "-m", "init");
		// Ignored notes exist only in the main checkout, yet belong to every worktree.
		const notes = write("work/app/notes/process.md", "- 发布前先备份数据库，再通知值班的人。\n");
		git(join(dir, "work/app"), "worktree", "add", "-q", join(dir, "work/app-fix"));
		const flows = [write("home/flow/a.md", "- 审查只看高风险改动。\n"), write("home/flow/b.md", "- 合并前跑一次全套。\n")];
		writeFileSync(join(dir, "clue.config.json"), JSON.stringify({ ruleFiles: ["~/flow/*.md", "notes/process.md", "~/gone.md", "docs/none.md"] }));
		config = loadClueConfig(dir);
		const m = remember({ title: "发布前先备份数据库", body: "备份完再通知值班的人。" });

		const { rules } = buildDreamPlan(config, paths, { homeDir: join(dir, "home"), cwd: join(dir, "work/app-fix"), projectKey: "alpha" });
		expect(rules.files.map(f => inside(f.path))).toEqual([shared, project, ...flows, notes].map(inside));
		expect(rules.problems).toEqual(["~/gone.md：没有找到"]);
		expect(rules.related.map(r => [r.id, inside(r.path), r.line])).toEqual([[m.id, inside(notes), 1]]);
	});

	test("rules are compared sentence by sentence, wrapped lines joined and templates in code blocks included", () => {
		const text = "# 标题在这里不算一条规则\n\n- 第一条规则写得很长，\n  换行后还是同一条。短句。\n- 前一句讲的是备份怎么做。后一句讲的是发布前要做什么。\n\n```md\n模板里的要求也是一条规则。\n```\n";
		expect(splitRulePassages("r.md", text).map(p => [p.line, p.text])).toEqual([
			[3, "- 第一条规则写得很长， 换行后还是同一条。短句。"],
			[5, "- 前一句讲的是备份怎么做。"],
			[5, "后一句讲的是发布前要做什么。"],
			[8, "模板里的要求也是一条规则。"],
		]);
	});

	test("discovers project rule files across active scopes when running outside a project, and isolates cross-project matches", () => {
		const homeDir = join(dir, "home");
		const appA = join(dir, "repos", "orbit");
		const appB = join(dir, "repos", "lantern");
		const ruleA = write("repos/orbit/notes/GUIDE.md", "- 每次发布轨道版本前必须执行冒烟脚本并检查校验和。\n");
		const ruleB = write("repos/lantern/AGENTS.md", "- 灯光配色只在夜间模式启用暗灰背景。\n");
		git(appA, "init", "-q");
		git(appA, "commit", "-q", "--allow-empty", "-m", "init");
		git(appB, "init", "-q");
		git(appB, "commit", "-q", "--allow-empty", "-m", "init");

		// Orbit comes from projectDirs; Lantern is discovered automatically via recall.db.
		writeFileSync(
			join(dir, "clue.config.json"),
			JSON.stringify({ ruleFiles: ["notes/GUIDE.md"], projectDirs: { orbit: appA } }),
		);
		config = loadClueConfig(dir);

		const db = openRecallDb(paths.recallDbPath);
		const nowIso = new Date().toISOString();
		db.query(
			`INSERT INTO sessions (id, source_key, harness, project, cwd, title, first_user_msg, last_user_msg, started_at, updated_at, msg_count, is_noise, source_path)
			 VALUES (?, ?, 'omp', 'lantern', ?, 't', '你好', '结束', ?, ?, 4, 0, '')`,
		).run("omp:sess-lantern", stampSourceKey("omp:sess-lantern"), appB, nowIso, nowIso);
		db.close();

		const mOrbit = remember({ scope: "orbit", title: "轨道发布先跑冒烟脚本", body: "发布轨道版本前执行冒烟脚本检查校验和。" });
		const mLantern = remember({ scope: "lantern", title: "轨道发布也记一条", body: "发布轨道版本前执行冒烟脚本检查校验和。" });
		const mPitfall = remember({ kind: "pitfall", scope: "orbit", title: "轨道冒烟脚本踩坑", body: "冒烟脚本检查校验和时偶发超时。" });

		const plan = buildDreamPlan(config, paths, { homeDir, cwd: join(dir, "repos"), projectKey: null });
		expect(plan.rules.files.map(f => inside(f.path))).toEqual([ruleB, ruleA].map(inside));
		// Orbit memory matches orbit rule; lantern memory does not cross-match orbit rule; pitfall is excluded.
		expect(plan.rules.related.map(r => r.id)).toEqual([mOrbit.id]);
		expect(plan.rules.related.some(r => r.id === mLantern.id || r.id === mPitfall.id)).toBe(false);
	});

	test("incremental review skips unchanged rule files and memories until a file changes or full=true", () => {
		const homeDir = join(dir, "home");
		const proj = join(dir, "work", "alpha");
		const ruleA = write("work/alpha/AGENTS.md", "- 所有接口变更必须补集成测试并更新文档。\n");
		const ruleB = write("work/alpha/CLAUDE.md", "- 默认使用浅色表格与紧凑间距。\n");
		git(proj, "init", "-q");
		const mOld = remember({ scope: "alpha", title: "接口变更补集成测试", body: "修改接口时同步补充集成测试。" });
		const opts = { homeDir, cwd: proj, projectKey: "alpha" };

		const first = buildDreamPlan(config, paths, opts);
		expect(first.rules.files.map(f => inside(f.path))).toEqual([ruleA, ruleB].map(inside));
		expect(first.rules.incremental).toBeUndefined();

		const hashes = collectDreamRuleHashes(config, paths, opts);
		markDreamDone(paths, "checked", [], { ruleHashes: hashes, session: "omp:review-1" });

		// Nothing changed -> skip all rule files and old titles in packet.
		const second = buildDreamPlan(config, paths, opts);
		expect(second.rules.incremental).toBe(true);
		expect(second.rules.files).toEqual([]);
		expect(second.rules.unchangedFiles?.map(f => inside(f.path))).toEqual([ruleA, ruleB].map(inside));
		const quietPacket = buildDreamPacket(config, paths, opts);
		expect(quietPacket).toContain("均未改动，已跳过重读");
		expect(quietPacket).not.toContain(`#${mOld.id} [alpha`);

		// Modify one rule file -> only that file is listed for re-reading.
		writeFileSync(ruleA, "- 所有接口变更必须补集成测试、更新文档并跑回归。\n");
		const third = buildDreamPlan(config, paths, opts);
		expect(third.rules.files.map(f => inside(f.path))).toEqual([ruleA].map(inside));
		expect(third.rules.unchangedFiles?.map(f => inside(f.path))).toEqual([ruleB].map(inside));

		// full: true restores every rule file.
		const full = buildDreamPlan(config, paths, { ...opts, full: true });
		expect(full.rules.files.map(f => inside(f.path))).toEqual([ruleA, ruleB].map(inside));
		expect(full.rules.incremental).toBeUndefined();
	});

	test("findRelatedRules excludes pitfalls and drops weak accidental word overlap", () => {
		const entries = [
			{ id: 1, kind: "pitfall" as const, scope: "global", title: "提交前检查失败", body: "运行脚本失败。", tags: [], updated_at: "" },
			{ id: 2, kind: "decision" as const, scope: "global", title: "夜间静默不弹窗", body: "超过十一点后不要弹确认框。", tags: [], updated_at: "" },
		];
		const passages = [
			{ path: "AGENTS.md", line: 1, text: "提交前必须确保工作区干净并通过检查脚本。", scope: "global" },
			{ path: "AGENTS.md", line: 2, text: "超过三天未响应的任务标记为阻塞状态。", scope: "global" },
		];
		expect(findRelatedRules(entries, passages)).toEqual([]);
	});

	test("rememberMemory advises without blocking when a new preference/decision closely matches a project rule file", () => {
		const proj = join(dir, "work", "gamma");
		write("work/gamma/AGENTS.md", "- 发布前必须运行全量构建并核对校验和文件。\n");
		git(proj, "init", "-q");
		const res = rememberMemory(
			config,
			paths,
			{ kind: "decision", scope: "gamma", title: "发布前运行全量构建核对校验和", body: "每次发布前先跑全量构建再核对校验和文件。" },
			{ defaultScope: "gamma", invoker: A, cwd: proj },
		);
		expect(res.ok).toBe(true);
		expect(res.message).toContain("AGENTS.md:1");
		expect(res.message).toContain("clue undo");
	});
});

describe("quote clearing, stale body warnings, ellipsis matching, supersede chaining & dream hygiene", () => {
	const cli = join(import.meta.dir, "..", "src", "cli.ts");

	test("quotes can be cleared via clearQuote or empty string, updated standalone, and exposed in CLI JSON", () => {
		const at = (sec: number) => new Date(Date.now() + sec * 1000).toISOString();
		addSession("omp:sess-q", "alpha", [
			["user", at(-20), "以后优先考虑方案甲"],
			["assistant", at(30), "好"],
		]);

		const m = rememberMemory(
			config,
			paths,
			{ kind: "decision", scope: "alpha", title: "默认选型", body: "拿不准时优先用方案甲。", evidence: "omp:sess-q#1", quote: "以后优先考虑方案甲" },
			{ invoker: { harness: "omp", session: "sess-q" } },
		).memory!;
		expect(listMemoryQuotes(paths).get(m.id)?.text).toBe("以后优先考虑方案甲");

		// Text rendering labels evidence as 证据 (distinct from 依据：用户原话)
		const text = formatMemoryList(readMemories(paths).map(r => ({ ...r, hit_count: 0, last_hit_at: "" })), listMemoryQuotes(paths));
		expect(text).toContain("依据：用户原话「以后优先考虑方案甲」");
		expect(text).toContain("证据：omp:sess-q#1");
		expect(text).not.toContain("原文：");

		// CLI get --json and search --json include quote
		const env = { ...process.env, CLUE_HOME: dir, CLUE_ROLE: "" };
		const getJson = JSON.parse(spawnSync(process.execPath, [cli, "get", String(m.id), "--json"], { env, cwd: dir, encoding: "utf8" }).stdout);
		expect(getJson.memories[0].quote?.text).toBe("以后优先考虑方案甲");
		const searchJson = JSON.parse(spawnSync(process.execPath, [cli, "search", "选型", "--json"], { env, cwd: dir, encoding: "utf8" }).stdout);
		expect(searchJson.memories[0].quote?.text).toBe("以后优先考虑方案甲");

		// Editing body without touching quote warns and flags stale_body in dream
		const edited = updateMemory(
			config,
			paths,
			{ id: m.id, body: "不再默认方案甲，一切以项目配置文件里的指定为准。" },
			{ invoker: { harness: "omp", session: "sess-q" } },
		);
		expect(edited.ok).toBe(true);
		expect(edited.message).toContain("仍保留旧的用户原话");
		const stalePlan = buildDreamPlan(config, paths, { homeDir: join(dir, "empty-home") });
		expect(stalePlan.quoteProblems).toEqual([{ id: m.id, problem: "stale_body" }]);
		expect(buildDreamPacket(config, paths, { homeDir: join(dir, "empty-home") })).toContain("正文在保存原话后有较大改动");

		// Clearing quote via CLI `--quote ""` (even without session) clears quote everywhere while keeping origin session
		const clearViaCli = spawnSync(process.execPath, [cli, "update", String(m.id), "--quote", "", "--json"], { env, cwd: dir, encoding: "utf8" });
		expect(clearViaCli.status).toBe(0);
		expect(listMemoryQuotes(paths).has(m.id)).toBe(false);
		expect(readMemorySource(paths, m.id).origin?.sessionId).toBe("omp:sess-q");
		expect(readMemorySource(paths, m.id).origin?.quote).toBeUndefined();
		expect(buildDreamPlan(config, paths, { homeDir: join(dir, "empty-home") }).quoteProblems).toEqual([]);

		// Clearing again when no quote exists returns no substantive changes
		const clearAgain = updateMemory(config, paths, { id: m.id, clearQuote: true }, { invoker: A });
		expect(clearAgain.ok).toBe(false);
		expect(clearAgain.message).toContain("没有实质改动");

		// Updating only quote works, and then --clear-quote clears it again
		const addQuoteOnly = updateMemory(config, paths, { id: m.id, quote: "改以项目配置文件为准" }, { invoker: A });
		expect(addQuoteOnly.ok).toBe(true);
		expect(listMemoryQuotes(paths).get(m.id)?.text).toBe("改以项目配置文件为准");
		const clearFlag = spawnSync(process.execPath, [cli, "update", String(m.id), "--clear-quote", "--json"], { env, cwd: dir, encoding: "utf8" });
		expect(clearFlag.status).toBe(0);
		expect(listMemoryQuotes(paths).has(m.id)).toBe(false);
	});

	test("ellipsis quotes match ordered segments within a user message without false positives", () => {
		const msg = "我们交接完成之后不要在原对话里继续提问了，所有待拍板事项都写进交班文档里";
		expect(messageMatchesQuote(msg, "交接完成之后……写进交班文档里")).toBe(true);
		expect(messageMatchesQuote(msg, "交接完成之后...待拍板事项...写进交班文档")).toBe(true);
		// Out-of-order segments or overly short filler must not pass
		expect(messageMatchesQuote(msg, "写进交班文档里……交接完成之后")).toBe(false);
		expect(messageMatchesQuote(msg, "之……里")).toBe(false);

		const at = (sec: number) => new Date(Date.now() + sec * 1000).toISOString();
		addSession("omp:sess-el", "alpha", [
			["user", at(-20), msg],
			["assistant", at(30), "好"],
		]);

		const m = rememberMemory(
			config,
			paths,
			{ kind: "preference", scope: "global", title: "交接后不提问", body: "待拍板写进交班。", quote: "交接完成之后……写进交班文档里" },
			{ invoker: { harness: "omp", session: "sess-el" } },
		).memory!;
		expect(readMemorySource(paths, m.id)).toMatchObject({ status: "quote", anchorSeq: 1 });
		expect(buildDreamPlan(config, paths, { homeDir: join(dir, "empty-home") }).quoteProblems).toEqual([]);
	});

	test("archiving or merging an entry automatically repoints archived entries that pointed to it, and dream repairs existing chains", () => {
		const a = remember({ title: "规则第一版", body: "第一版内容。" });
		const b = remember({ title: "规则第二版", body: "第二版内容。" });
		const c = remember({ title: "规则第三版", body: "第三版内容。" });

		expect(setMemoryArchived(config, paths, a.id, true, { invoker: A, supersededBy: b.id }).ok).toBe(true);
		const archiveB = setMemoryArchived(config, paths, b.id, true, { invoker: A, supersededBy: c.id });
		expect(archiveB.ok).toBe(true);
		expect(archiveB.message).toContain(`#${a.id}`);
		expect(readMemories(paths).find(r => r.id === a.id)?.superseded_by).toBe(c.id);

		// Merging C + D into E repoints A and B to E in one atomic commit
		const d = remember({ title: "规则补充版", body: "补充说明内容。" });
		const merged = executeDreamPlan(config, paths, {
			invoker: A,
			operations: [{ type: "merge", ids: [c.id, d.id], title: "规则最终版", body: "合并第三版和补充版。" }],
		});
		expect(merged.ok).toBe(true);
		const rowsAfterMerge = readMemories(paths);
		const finalId = rowsAfterMerge.find(r => r.title === "规则最终版")!.id;
		expect(rowsAfterMerge.find(r => r.id === a.id)?.superseded_by).toBe(finalId);
		expect(rowsAfterMerge.find(r => r.id === b.id)?.superseded_by).toBe(finalId);

		// Existing hand-crafted chain A -> B -> finalId is detected and auto-planned as a repair
		const broken = rowsAfterMerge.map(r => (r.id === a.id ? { ...r, superseded_by: b.id } : r));
		atomicWriteFileSync(paths.memoriesPath, `${broken.map(r => JSON.stringify(r)).join("\n")}\n`, { readOnly: config.readOnlyGuard });
		execFileSync("git", ["-C", dir, "add", "memories.jsonl"], { stdio: "ignore" });
		execFileSync("git", ["-C", dir, "commit", "-m", "test: inject chained supersede"], { stdio: "ignore" });
		const health = evaluateMemoryHealth(config, paths);
		expect(health.metrics.brokenLinks.some(bl => bl.kind === "invalid-superseded-by" && bl.id === a.id)).toBe(true);
		const repairPlan = buildDreamPlan(config, paths, { homeDir: join(dir, "empty-home") });
		expect(repairPlan.actions.some(act => act.id === a.id && act.type === "supersede" && act.supersededBy === finalId && act.certain)).toBe(true);
	});

	test("dream excludes recorded review sessions and dream-prompt sessions from unreviewed conversations, and cools down reminders within 24h", () => {
		const db = openRecallDb(paths.recallDbPath);
		const t1 = new Date(Date.now() + 1000).toISOString();
		const t2 = new Date(Date.now() + 2000).toISOString();
		const t3 = new Date(Date.now() + 3000).toISOString();
		for (const [id, first, ts] of [
			["omp:sess-review-recorded", "帮我看一下状态", t1],
			["omp:sess-review-prompt", "整理记忆", t2],
			["omp:sess-real-work", "修复登录回调超时问题", t3],
		] as const) {
			db.query(
				`INSERT INTO sessions (id, source_key, harness, project, cwd, title, first_user_msg, last_user_msg, started_at, updated_at, msg_count, is_noise, source_path)
				 VALUES (?, ?, 'omp', 'alpha', '', ?, ?, '完成', ?, ?, 6, 0, '')`,
			).run(id, stampSourceKey(id), first, first, ts, ts);
		}
		db.close();

		markDreamDone(paths, "done", [], { session: "omp:sess-review-recorded" });
		const plan = buildDreamPlan(config, paths, { homeDir: join(dir, "empty-home"), session: "omp:sess-current" });
		expect(plan.unreviewedSessions.map(s => s.id)).toEqual(["omp:sess-real-work"]);

		// Reminder cooldown: within 24h of markDreamDone, writes >= dreamMaxWrites does not immediately re-nag
		writeFileSync(join(dir, "clue.config.json"), JSON.stringify({ limits: { dreamMaxWrites: 1, dreamMaxDays: 14 } }));
		config = loadClueConfig(dir);
		remember({ title: "冷却期内写入", body: "刚整理完就写了一条。" });
		expect(evaluateBootHealthQuick(config, paths).hint).toBeNull();

		// Backdate lastDreamAt by 2 days -> reminder fires normally
		const meta = JSON.parse(readFileSync(paths.metaPath, "utf8")) as Record<string, unknown>;
		meta.lastDreamAt = new Date(Date.now() - 2 * 86_400_000).toISOString();
		writeFileSync(paths.metaPath, `${JSON.stringify(meta, null, 2)}\n`);
		expect(evaluateBootHealthQuick(config, paths).hint).toContain("距上次整理已累计");
	});
});
