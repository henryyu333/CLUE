import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { inspectHarnessAdapters, type InstallTarget } from "../adapters/status.ts";
import { installHarnessAdapter, type InstallResult } from "../adapters/install.ts";
import { indexRecallSessions, type IndexSummary } from "../recall/store.ts";
import { getCluePaths, loadClueConfig, type ClueConfig, type CluePaths } from "./config.ts";
import { ensureClueStorage } from "./storage.ts";
import { detectUnauthorizedChanges, getHeadSha } from "./git.ts";
import { inspectMemoriesFile } from "./memory.ts";

export type SetupStatus = "applied" | "verified" | "planned" | "manual" | "warning" | "failed" | "skipped";

export interface SetupPreflight {
	ok: boolean;
	errors: string[];
	warnings: string[];
	needsStorage: boolean;
}

export interface SetupAdapterResult {
	harness: InstallTarget;
	status: SetupStatus;
	detail: string;
	changes: string[];
	notes: string[];
}

export interface SetupReport {
	ok: boolean;
	home: string;
	dryRun: boolean;
	strict: boolean;
	preflight: SetupPreflight;
	storage: { status: SetupStatus; detail: string };
	adapters: SetupAdapterResult[];
	index: { status: SetupStatus; detail: string; summary?: IndexSummary };
	verification: { status: SetupStatus; detail: string };
}

export interface SetupOptions {
	home?: string;
	homeDir?: string;
	bin?: string;
	dryRun?: boolean;
	strict?: boolean;
	targets?: InstallTarget[];
	skip?: InstallTarget[];
}

function validateBriefs(paths: CluePaths): string | null {
	if (!existsSync(paths.briefsPath)) return null;
	try {
		const parsed = JSON.parse(readFileSync(paths.briefsPath, "utf8")) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "briefs.json 必须是 JSON 对象。";
		for (const [key, value] of Object.entries(parsed)) {
			if (!value || typeof value !== "object" || Array.isArray(value)) return `briefs.json 的 ${key} 必须是对象。`;
			const brief = value as Record<string, unknown>;
			if (typeof brief.goal !== "string" || typeof brief.checkpoint !== "string") return `briefs.json 的 ${key} 缺少字符串 goal/checkpoint。`;
		}
		return null;
	} catch (error) {
		return `briefs.json 无法读取：${error instanceof Error ? error.message : String(error)}`;
	}
}

export function preflightSetup(config: ClueConfig, paths: CluePaths, homeDir = homedir()): SetupPreflight {
	const errors: string[] = [];
	const warnings: string[] = [];
	const needsStorage = !existsSync(paths.memoriesPath) && !existsSync(paths.briefsPath);
	try {
		execFileSync("git", ["--version"], { stdio: "ignore" });
	} catch {
		errors.push("未找到 Git。请先安装 Git，再运行 clue setup。");
	}

	const configPath = join(paths.home, "clue.config.json");
	if (existsSync(configPath)) {
		try {
			const parsed = JSON.parse(readFileSync(configPath, "utf8")) as unknown;
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) errors.push("clue.config.json 必须是 JSON 对象。");
		} catch (error) {
			errors.push(`clue.config.json 无法读取：${error instanceof Error ? error.message : String(error)}`);
		}
	}

	const legacyNames = ["PROFILE.md", "PROJECTS.md", "INTENTS.json", "pitfalls.jsonl", "decisions.jsonl", "notes.jsonl", "pitfalls.db"];
	const legacy = legacyNames.filter(name => existsSync(join(paths.home, name)));
	if (!existsSync(paths.memoriesPath) && legacy.length > 0) {
		errors.push(`检测到旧版记忆文件（${legacy.join(", ")}）。请先备份并运行 clue migrate，再运行 clue setup。`);
	}
	if (existsSync(paths.memoriesPath)) {
		const inspected = inspectMemoriesFile(paths);
		if (inspected.corruptLines.length > 0) errors.push(`memories.jsonl 第 ${inspected.corruptLines.join(", ")} 行损坏，已停止 setup。`);
	}
	const briefError = validateBriefs(paths);
	if (briefError) errors.push(briefError);

	if (existsSync(paths.home) && !needsStorage) {
		if (!existsSync(join(paths.home, ".git", "HEAD"))) {
			errors.push("记忆库缺少 Git 基线。请先运行 clue doctor 检查，不要直接覆盖现有记忆。");
		} else {
			try {
				execFileSync("git", ["-C", paths.home, "rev-parse", "--verify", "HEAD"], { stdio: "ignore" });
				const dirty = detectUnauthorizedChanges(paths.home);
				if (dirty.dirty) errors.push(`记忆文件有未提交改动（${dirty.files.join(", ")}）。请先运行 clue restore 或 clue accept。`);
				try {
					execFileSync("git", ["-C", paths.home, "ls-files", "--error-unmatch", "--", "clue.config.json"], { stdio: "ignore" });
					warnings.push("clue.config.json 曾被 Git 跟踪；后续提交会停止跟踪它，但旧历史仍保留，请勿公开记忆库。");
				} catch {
					// Private configuration is not tracked.
				}
			} catch (error) {
				errors.push(`记忆库 Git 检查失败：${error instanceof Error ? error.message : String(error)}`);
			}
		}
	}

	for (const harness of ["omp", "pi"] as const) {
		const dir = join(homeDir, `.${harness}`, "agent", "extensions");
		if (existsSync(join(dir, "clue-memory.ts")) && existsSync(join(dir, "clue-memory.js"))) {
			warnings.push(`${harness} 同时存在 clue-memory.ts 和 clue-memory.js；setup 会尝试清理由 clue 生成的旧扩展。`);
		}
	}
	return { ok: errors.length === 0, errors, warnings, needsStorage };
}

function verifyStorage(paths: CluePaths): { status: SetupStatus; detail: string } {
	const errors: string[] = [];
	const head = getHeadSha(paths.home);
	if (!head) errors.push("Git 基线不存在");
	const inspected = inspectMemoriesFile(paths);
	if (inspected.corruptLines.length > 0) errors.push(`memories.jsonl 第 ${inspected.corruptLines.join(", ")} 行损坏`);
	const briefError = validateBriefs(paths);
	if (briefError) errors.push(briefError);
	const dirty = detectUnauthorizedChanges(paths.home);
	if (dirty.dirty) errors.push(`记忆文件有未提交改动（${dirty.files.join(", ")}）`);
	if (errors.length > 0) return { status: "failed", detail: errors.join("；") };
	return { status: "verified", detail: `${inspected.rows.length} 条记忆，Git 基线 ${head.slice(0, 7)}` };
}

export function runSetup(options: SetupOptions = {}): SetupReport {
	const homeDir = options.homeDir ?? homedir();
	const config = loadClueConfig(options.home);
	const paths = getCluePaths(config.home);
	let preflight: SetupPreflight;
	try {
		preflight = preflightSetup(config, paths, homeDir);
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		preflight = { ok: false, errors: [`记忆库预检失败：${detail}`], warnings: [], needsStorage: false };
	}
	const report: SetupReport = {
		ok: false,
		home: config.home,
		dryRun: options.dryRun === true,
		strict: options.strict === true,
		preflight,
		storage: { status: preflight.needsStorage ? "planned" : "verified", detail: preflight.needsStorage ? "将初始化记忆库与 Git 基线" : "记忆库已存在" },
		adapters: [],
		index: { status: "planned", detail: "将建立或更新历史会话索引" },
		verification: { status: "planned", detail: "将在写入后重新检查" },
	};
	if (!preflight.ok) {
		report.storage = { status: "skipped", detail: "预检失败，未写入任何文件" };
		report.index = { status: "skipped", detail: "预检失败，未建立索引" };
		report.verification = { status: "skipped", detail: "预检失败，未验证" };
		return report;
	}

	const targetFilter = options.targets ? new Set(options.targets) : null;
	const skipFilter = new Set(options.skip ?? []);
	const detected = inspectHarnessAdapters(homeDir).filter(
		adapter =>
			adapter.detected &&
			(!targetFilter || targetFilter.has(adapter.harness)) &&
			!skipFilter.has(adapter.harness),
	);
	if (options.dryRun) {
		for (const adapter of detected) {
			try {
				const applied = installHarnessAdapter({ target: adapter.harness, clueBin: options.bin, homeDir, clueHome: config.home, dryRun: true });
				const manual = applied.manualRequired === true && !adapter.wired;
				const duplicateWarning = (applied.duplicateExtensions?.length ?? 0) > 0;
				const staleGuard = adapter.warnings.includes("stale-guard-hook");
				const status = !applied.ok || duplicateWarning || staleGuard ? "failed" : manual && options.strict ? "manual" : "planned";
				const detail = !applied.ok
					? "安装预检失败"
					: duplicateWarning
						? "检测到其他 clue 扩展，可能重复注入"
						: staleGuard
							? "存在已废弃的 guard Hook"
							: manual && options.strict
								? "需要手动配置 Hermes Hook"
								: "预检通过，计划写入";
				report.adapters.push({ harness: adapter.harness, status, detail, changes: applied.changes, notes: applied.notes });
			} catch (error) {
				report.adapters.push({ harness: adapter.harness, status: "failed", detail: error instanceof Error ? error.message : String(error), changes: [], notes: [] });
			}
		}
		report.verification = { status: "planned", detail: "dry-run 未执行写入或索引" };
		report.ok = report.adapters.every(adapter => adapter.status === "planned") && (detected.length > 0 || !report.strict);
		return report;
	}

	try {
		ensureClueStorage(config);
		report.storage = verifyStorage(paths);
		if (report.storage.status === "failed") {
			report.index = { status: "skipped", detail: "记忆库验证失败，未修改适配器" };
			report.verification = { status: "failed", detail: report.storage.detail };
			return report;
		}
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		report.storage = { status: "failed", detail };
		report.index = { status: "skipped", detail: "记忆库初始化失败，未修改适配器" };
		report.verification = { status: "failed", detail };
		return report;
	}

	const failedAdapters: SetupAdapterResult[] = [];
	const appliedByHarness = new Map<InstallTarget, InstallResult>();
	for (const adapter of detected) {
		try {
			const applied = installHarnessAdapter({ target: adapter.harness, clueBin: options.bin, homeDir, clueHome: config.home });
			appliedByHarness.set(adapter.harness, applied);
			const manual = applied.manualRequired === true;
			const result: SetupAdapterResult = {
				harness: adapter.harness,
				status: !applied.ok ? "failed" : manual ? "manual" : "applied",
				detail: applied.ok ? "已写入配置" : "安装失败",
				changes: applied.changes,
				notes: applied.notes,
			};
			report.adapters.push(result);
			if (!applied.ok) failedAdapters.push(result);
		} catch (error) {
			const result: SetupAdapterResult = { harness: adapter.harness, status: "failed", detail: error instanceof Error ? error.message : String(error), changes: [], notes: [] };
			report.adapters.push(result);
			failedAdapters.push(result);
		}
	}

	const statuses = inspectHarnessAdapters(homeDir);
	for (const result of report.adapters) {
		const status = statuses.find(item => item.harness === result.harness);
		if (!status) {
			result.status = "failed";
			result.detail = "安装后未检测到该工具";
			failedAdapters.push(result);
			continue;
		}
		if (result.status === "failed") continue;
		if (result.harness === "hermes" && status.hookWired !== true) {
			result.status = "manual";
			result.detail = "技能已安装；请按提示手动添加 Hermes Hook";
			continue;
		}
		const applied = appliedByHarness.get(result.harness);
		const extensionDuplicate =
			(result.harness === "omp" || result.harness === "pi") &&
			existsSync(join(homeDir, `.${result.harness}`, "agent", "extensions", "clue-memory.ts")) &&
			existsSync(join(homeDir, `.${result.harness}`, "agent", "extensions", "clue-memory.js"));
		const duplicateWarning = (applied?.duplicateExtensions?.length ?? 0) > 0;
		const staleGuard = status.warnings.includes("stale-guard-hook");
		const isMcpOnly = status.tier === "mcp-only";
		const wiredAndWiredPrereqs = isMcpOnly
			? status.wired
			: status.wired && status.skillWired === true && status.mcpWired !== false;
		if (!wiredAndWiredPrereqs || extensionDuplicate || duplicateWarning || staleGuard) {
			result.status = "failed";
			result.detail = extensionDuplicate
				? "同时存在 .ts 和 .js 扩展，可能重复注入"
				: duplicateWarning
					? "检测到其他 clue 扩展，可能重复注入"
					: staleGuard
						? "存在已废弃的 guard Hook，请重新安装"
						: status.detail;
			failedAdapters.push(result);
		} else {
			result.status = "verified";
			result.detail = status.detail;
		}
	}

	try {
		const summary = indexRecallSessions(paths.recallDbPath, {
			homeDir,
			lockPath: paths.recallLockPath,
			worktreeSuffixes: config.worktreeSuffixes,
			workspaceRoots: config.workspaceRoots,
			projectAliases: config.projectAliases,
			customSources: config.recall.customSources,
		});
		report.index = {
			status: summary.warnings.length > 0 ? "warning" : "applied",
			detail: `扫描 ${summary.scannedFiles} 项，更新 ${summary.indexedSessions} 个会话（${summary.indexedMessages} 条消息）`,
			summary,
		};
	} catch (error) {
		report.index = { status: "failed", detail: error instanceof Error ? error.message : String(error) };
	}

	try {
		report.verification = verifyStorage(paths);
	} catch (error) {
		report.verification = { status: "failed", detail: error instanceof Error ? error.message : String(error) };
	}
	const manual = report.adapters.some(adapter => adapter.status === "manual");
	const warning = report.index.status === "warning";
	const stageFailed = [report.storage.status, report.verification.status].includes("failed");
	report.ok = !stageFailed && report.index.status !== "failed" && failedAdapters.length === 0 && (detected.length > 0 || !report.strict) && (!report.strict || (!manual && !warning));
	return report;
}

export function formatSetupReport(report: SetupReport): string {
	const lines = [
		report.ok ? "✅ clue setup 完成" : "❌ clue setup 未完成",
		`记忆库：${report.home}`,
		`存储：${report.storage.detail}`,
	];
	if (report.preflight.errors.length > 0) lines.push(...report.preflight.errors.map(error => `- ${error}`));
	if (report.preflight.warnings.length > 0) lines.push(...report.preflight.warnings.map(warning => `- 注意：${warning}`));
	if (report.adapters.length === 0) lines.push("- 未检测到已安装的 AI 工具；请安装工具后重新运行 clue setup。");
	for (const adapter of report.adapters) {
		lines.push(`- ${adapter.harness}: ${adapter.detail}`);
		for (const note of adapter.notes) lines.push(`  ${note.replaceAll("\n", "\n  ")}`);
	}
	lines.push(`索引：${report.index.detail}`);
	lines.push(`验证：${report.verification.detail}`);
	if (report.ok && !report.dryRun) {
		lines.push(report.adapters.length > 0 ? "请新开一个 AI 会话开始使用。" : "clue 已安装；安装 AI 工具后重新运行 clue setup 即可接入。");
	}
	return lines.join("\n");
}
