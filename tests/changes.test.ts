import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	atomicWriteFileSync,
	buildDreamPlan,
	buildReceiptData,
	completeTitle,
	ensureClueStorage,
	executeDreamPlan,
	findPotentialConflicts,
	listMemoryChanges,
	loadClueConfig,
	readMemories,
	rememberMemory,
	setMemoryArchived,
	setMemoryPinned,
	undoMemoryCommit,
	updateMemory,
	updateProjectBrief,
	type ClueConfig,
	type CluePaths,
	type Memory,
	type RememberInput,
} from "../src/core/index.ts";
import { insertMessageWithChunks, listMemoryOrigins, openRecallDb, readMemorySource, stampSourceKey } from "../src/recall/index.ts";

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

function addSession(id: string, project: string, messages: Array<[role: string, ts: string, content: string]>): void {
	const db = openRecallDb(paths.recallDbPath);
	try {
		db.query(
			`INSERT INTO sessions (id, source_key, harness, project, cwd, title, source_path, started_at, updated_at, msg_count)
			 VALUES (?, ?, ?, ?, '', '', '', '', '', ?)`,
		).run(id, stampSourceKey(id), id.split(":")[0]!, project, messages.length);
		messages.forEach(([role, ts, content], i) => insertMessageWithChunks(db, id, i + 1, role, ts, content));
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

test("shared Chinese wording alone is not a conflict; a replacement of the same tool is", () => {
	const row = (id: number, title: string, body: string): Memory =>
		({ id, scope: "alpha", kind: "decision", title, body, tags: [], pinned: false, status: "active", source: "", created_at: "", updated_at: "" });
	const rows = [row(1, "界面内容要完整展示", "界面认知负担要低，内容完整展示。"), row(2, "会话存储用 Redis", "登录会话写进 Redis。")];
	expect(findPotentialConflicts(rows, row(3, "界面文案保持精简", "界面认知负担要低，不再加说明内容。"))).toEqual([]);
	expect(findPotentialConflicts(rows, row(4, "会话改用本地文件", "不再依赖 Redis。")).map(c => c.id)).toEqual([2]);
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
