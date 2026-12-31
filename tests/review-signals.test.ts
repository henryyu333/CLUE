import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	atomicWriteFileSync,
	buildDreamPacket,
	buildDreamPlan,
	commitMemoryGit,
	ensureClueStorage,
	evaluateBootHealthQuick,
	evaluateMemoryHealth,
	loadClueConfig,
	rememberMemory,
	unlockFilesWritable,
	type RememberInput,
} from "../src/core/index.ts";
import { importBundledSessions } from "../src/recall/store.ts";

const INV = { harness: "test", session: "sess-review" };
const GIT_ENV = {
	...process.env,
	GIT_AUTHOR_NAME: "clue-test",
	GIT_AUTHOR_EMAIL: "clue-test@local",
	GIT_COMMITTER_NAME: "clue-test",
	GIT_COMMITTER_EMAIL: "clue-test@local",
};

function gitCommit(dir: string, message: string, iso: string) {
	execFileSync("git", ["-C", dir, "add", "-A"], { stdio: "ignore", env: GIT_ENV });
	const env = { ...GIT_ENV, GIT_AUTHOR_DATE: iso, GIT_COMMITTER_DATE: iso };
	execFileSync("git", ["-C", dir, "commit", "-q", "-m", message], { stdio: "ignore", env });
}

function initRepo(dir: string, files: Record<string, string>, iso: string) {
	execFileSync("git", ["init", "-q", "-b", "main", dir], { stdio: "ignore", env: GIT_ENV });
	for (const [rel, content] of Object.entries(files)) {
		mkdirSync(dirname(join(dir, rel)), { recursive: true });
		writeFileSync(join(dir, rel), content, "utf8");
	}
	gitCommit(dir, "chore: init project", iso);
}

function makeFixture() {
	const root = mkdtempSync(join(tmpdir(), "clue-review-"));
	const memDir = join(root, "memory");
	const projectDir = join(root, "workspace", "clue");
	mkdirSync(memDir, { recursive: true });
	mkdirSync(join(projectDir, "src"), { recursive: true });
	writeFileSync(join(memDir, "clue.config.json"), JSON.stringify({ limits: { coldDays: 100_000, dreamMaxDays: 100_000 } }), "utf8");
	const config = loadClueConfig(memDir);
	const paths = ensureClueStorage(config);
	const remember = (input: RememberInput) => {
		const res = rememberMemory(config, paths, input, { invoker: INV });
		expect(res.ok).toBe(true);
		return res.memory!.id;
	};
	const ageAll = (iso: string) => {
		unlockFilesWritable([paths.memoriesPath]);
		const rows = readFileSync(paths.memoriesPath, "utf8")
			.split("\n")
			.filter(Boolean)
			.map(line => {
				const row = JSON.parse(line) as { created_at: string; updated_at: string };
				row.created_at = iso;
				row.updated_at = iso;
				return JSON.stringify(row);
			});
		atomicWriteFileSync(paths.memoriesPath, `${rows.join("\n")}\n`, { readOnly: true });
		commitMemoryGit(paths.home, "test: set memory timestamps");
	};
	const cleanup = () => rmSync(root, { recursive: true, force: true });
	return { projectDir, config, paths, remember, ageAll, cleanup };
}

function addSession(dbPath: string, id: string, project: string, messages: Array<{ seq: number; role: string; content: string }>) {
	importBundledSessions(dbPath, [
		{
			id,
			harness: "agy",
			project,
			title: id,
			firstUserMsg: messages[0]?.content ?? "",
			lastUserMsg: messages[messages.length - 1]?.content ?? "",
			startedAt: "2026-12-10T10:00:00.000Z",
			updatedAt: "2026-12-10T10:10:00.000Z",
			messages: messages.map(m => ({ ...m, ts: "2026-12-10T10:00:00.000Z" })),
		},
	]);
}

describe("v0.1.7 review signals", () => {
	test("flags explicit version mismatch with manifest/git evidence without auto actions or boot probes", () => {
		const f = makeFixture();
		try {
			const pkg = (version: string) => `${JSON.stringify({ name: "clue", version })}\n`;
			initRepo(f.projectDir, { "package.json": pkg("0.1.6") }, "2020-06-01T00:00:00Z");
			writeFileSync(join(f.projectDir, "package.json"), pkg("0.1.7"), "utf8");
			gitCommit(f.projectDir, "release: bump 0.1.7", "2021-01-01T00:00:00Z");
			const head = execFileSync("git", ["-C", f.projectDir, "rev-parse", "HEAD"], { encoding: "utf8", env: GIT_ENV }).trim();

			const mOld = f.remember({
				kind: "decision", scope: "clue", title: "构建脚本旧版本兼容", body: "CLUE v0.1.5 使用旧打包参数。",
			});
			const mVersion = f.remember({
				kind: "decision", scope: "clue", title: "当前版本号记录", body: "当前版本是 v0.1.5，使用旧打包参数。",
			});
			const mSame = f.remember({
				kind: "decision", scope: "clue", title: "当前发布版本记录", body: "CLUE v0.1.7 使用当前打包参数。",
			});
			const mOther = f.remember({
				kind: "pitfall", scope: "clue", title: "上游 SDK 兼容说明", body: "上游 SDK v9.9.9 修复兼容问题。",
			});
			f.ageAll("2020-01-01T00:00:00.000Z");

			expect(evaluateMemoryHealth(f.config, f.paths).metrics.reviewSignals).toEqual([]);
			const health = evaluateMemoryHealth(f.config, f.paths, { cwd: f.projectDir, projectKey: "clue" });
			const versions = health.metrics.reviewSignals.filter(s => s.type === "version-mismatch");
			expect(versions.map(s => s.id)).toEqual([mVersion]);
			expect(versions.some(s => s.id === mOld)).toBe(false);
			expect(versions[0]!.reason).toContain("v0.1.5");
			expect(versions[0]!.reason).toContain("0.1.7");
			expect(versions[0]!.evidence.some(e => e.source === "manifest" && e.path === "package.json" && e.detail.includes("0.1.7"))).toBe(true);
			expect(versions[0]!.evidence.some(e => e.source === "memory" && e.detail.includes("v0.1.5"))).toBe(true);
			expect(versions[0]!.evidence.some(e => e.source === "git" && e.commit === head)).toBe(true);
			expect(health.reasons.some(r => r.includes("复核提示") && r.includes("版本不一致"))).toBe(true);
			expect(health.status).toBe("attention");

			const plan = buildDreamPlan(f.config, f.paths, { cwd: f.projectDir, projectKey: "clue" });
			expect(plan.reviewSignals.map(s => s.id)).toEqual([mVersion]);
			for (const id of [mOld, mVersion, mSame, mOther]) expect(plan.actions.some(a => a.id === id)).toBe(false);
			const packet = buildDreamPacket(f.config, f.paths, { cwd: f.projectDir, projectKey: "clue" });
			expect(packet).toContain("需人工复核的版本/实现变化与流程表述");
			expect(packet).toContain("版本不一致");
			expect(packet).toContain("package.json 当前项目版本为 0.1.7");

			const quick = evaluateBootHealthQuick(f.config, f.paths, { modelName: "test-model" });
			expect("reviewSignals" in quick).toBe(false);
			expect(quick.hint ?? "").not.toContain("复核提示");
		} finally {
			f.cleanup();
		}
	});

	test("only flags version mismatches when the same clause explicitly calls the version current", () => {
		const f = makeFixture();
		try {
			writeFileSync(join(f.projectDir, "package.json"), `${JSON.stringify({ name: "clue", version: "0.1.7" })}\n`, "utf8");
			const historical = [
				"clue 从 v0.2.7 起采用 MIT 许可。",
				"解法：clue v0.7.1 改用直接读取。",
				"clue v0.3.0 只在 Mac 测过。",
				"CLUE v0.1.5 使用旧打包参数。",
				"clue v0.1.5 是旧版本。当前项目继续使用新参数。",
				"clue v0.1.5 was old. now is different.",
			].map((body, index) => f.remember({
				kind: "decision", scope: "clue", title: `历史版本说法 ${index}`, body,
			}));
			const current = [
				"CLUE v0.1.5 是当前版本。",
				"CLUE 目前版本是 v0.1.5。",
				"The current version is v0.1.5.",
				"clue latest version is v0.1.5.",
			].map((body, index) => f.remember({
				kind: "decision", scope: "clue", title: `当前版本说法 ${index}`, body,
			}));
			f.ageAll("2020-01-01T00:00:00.000Z");
			const health = evaluateMemoryHealth(f.config, f.paths, { cwd: f.projectDir, projectKey: "clue" });
			const versions = health.metrics.reviewSignals.filter(s => s.type === "version-mismatch").map(s => s.id);
			for (const id of historical) expect(versions).not.toContain(id);
			for (const id of current) expect(versions).toContain(id);
		} finally {
			f.cleanup();
		}
	});

	test("flags tracked implementation changes with git evidence and ignores unsafe paths", () => {
		const f = makeFixture();
		try {
			initRepo(
				f.projectDir,
				{ "package.json": `${JSON.stringify({ name: "clue", version: "1.0.0" })}\n`, "src/feature.ts": "export const value = 1;\n" },
				"2020-01-01T00:00:00Z",
			);
			const mTracked = f.remember({
				kind: "decision", scope: "clue", title: "缓存失效时清空索引",
				body: "遇到缓存失效异常时重建索引。", paths: ["src/feature.ts"],
			});
			const mUnsafe = f.remember({
				kind: "decision", scope: "clue", title: "项目外脚本路径占位",
				body: "只包含项目外路径和通配路径，不应读取外部文件。", paths: ["../outside.ts", "src/*.ts"],
			});
			f.ageAll("2020-02-01T00:00:00.000Z");
			writeFileSync(join(f.projectDir, "src", "feature.ts"), "export const value = 2;\n", "utf8");
			gitCommit(f.projectDir, "feat: change cache flow", "2021-01-01T00:00:00Z");
			const head = execFileSync("git", ["-C", f.projectDir, "rev-parse", "HEAD"], { encoding: "utf8", env: GIT_ENV }).trim();

			const health = evaluateMemoryHealth(f.config, f.paths, { cwd: f.projectDir, projectKey: "clue" });
			const changes = health.metrics.reviewSignals.filter(s => s.type === "implementation-change");
			expect(changes.map(s => s.id)).toEqual([mTracked]);
			expect(changes[0]!.reason).toContain("src/feature.ts");
			expect(changes[0]!.evidence.some(e => e.source === "git" && e.path === "src/feature.ts" && e.commit === head)).toBe(true);
			expect(health.metrics.reviewSignals.some(s => s.id === mUnsafe)).toBe(false);

			const plan = buildDreamPlan(f.config, f.paths, { cwd: f.projectDir, projectKey: "clue" });
			expect(plan.actions.some(a => a.id === mTracked || a.id === mUnsafe)).toBe(false);
			const packet = buildDreamPacket(f.config, f.paths, { cwd: f.projectDir, projectKey: "clue" });
			expect(packet).toContain("实现已变更");
			expect(packet).toContain("src/feature.ts");
		} finally {
			f.cleanup();
		}
	});

	test("flags assistant-invented procedures while respecting explicit user processes and uncertain evidence", () => {
		const f = makeFixture();
		try {
			writeFileSync(join(f.projectDir, "package.json"), `${JSON.stringify({ name: "clue", version: "1.0.0" })}\n`, "utf8");
			const mAssistant = f.remember({
				kind: "preference", scope: "clue", title: "改完代码先截图三次",
				body: "每次修改代码后必须先运行三次截图检查，再提交代码。", evidence: "agy:sess-proc#2",
			});
			const mUser = f.remember({
				kind: "preference", scope: "clue", title: "发版按团队流程执行",
				body: "发版流程要求：先运行测试，然后提交代码；每次都这样。", evidence: "agy:sess-user#1",
			});
			const mUnknown = f.remember({
				kind: "preference", scope: "clue", title: "发布前执行三遍检查",
				body: "发布前务必执行三遍检查并构建；每次都遵守。", evidence: "agy:missing#9",
			});
			const mNotProcedural = f.remember({
				kind: "preference", scope: "clue", title: "回复保持简洁中文",
				body: "回复尽量简洁，必须使用中文，不要堆砌术语。", evidence: "agy:sess-proc#2",
			});
			const confirmed = f.remember({
				kind: "decision", scope: "clue", title: "签名验证", body: "发行包每次都要执行签名验证。",
				evidence: "agy:confirmed#2",
			});
			addSession(f.paths.recallDbPath, "agy:confirmed", "clue", [
				{ seq: 1, role: "user", content: "每次发布都必须执行签名验证。" },
				{ seq: 2, role: "assistant", content: "发行包的签名验证已执行。" },
			]);
			addSession(f.paths.recallDbPath, "agy:sess-proc", "clue", [
				{ seq: 1, role: "user", content: "帮我修复构建脚本" },
				{ seq: 2, role: "assistant", content: "我先跑三个截图验证，以后每次都先截图三次再提交。" },
			]);
			addSession(f.paths.recallDbPath, "agy:sess-user", "clue", [
				{ seq: 1, role: "user", content: "以后每次提交前都必须先运行测试再提交，这是团队流程。" },
				{ seq: 2, role: "assistant", content: "好的。" },
			]);

			const health = evaluateMemoryHealth(f.config, f.paths, { cwd: f.projectDir, projectKey: "clue" });
			const procedures = health.metrics.reviewSignals.filter(s => s.type === "procedure-requirement");
			expect(procedures.map(s => s.id)).toEqual([mAssistant]);
			expect(procedures[0]!.reason).toContain("助手");
			const recall = procedures[0]!.evidence.find(e => e.source === "recall");
			expect(recall?.role).toBe("assistant");
			expect(recall?.sessionId).toBe("agy:sess-proc");
			expect(recall?.seq).toBe(2);
			for (const id of [mUser, confirmed, mUnknown, mNotProcedural]) {
				expect(health.metrics.reviewSignals.some(s => s.id === id)).toBe(false);
			}

			const plan = buildDreamPlan(f.config, f.paths, { cwd: f.projectDir, projectKey: "clue" });
			expect(plan.reviewSignals.filter(s => s.type === "procedure-requirement").map(s => s.id)).toEqual([mAssistant]);
			expect(plan.actions.some(a => a.id === mAssistant)).toBe(false);
			const packet = buildDreamPacket(f.config, f.paths, { cwd: f.projectDir, projectKey: "clue" });
			expect(packet).toContain("流程表述待复核");
			expect(packet).toContain("来自助手");
			expect(packet).toContain("agy:sess-proc#2");
		} finally {
			f.cleanup();
		}
	});
});
