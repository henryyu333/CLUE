import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	inspectHarnessAdapters,
	isStatusSatisfiedForMode,
	type HarnessAdapterStatus,
	type InstallTarget,
} from "../adapters/status.ts";
import {
	installCustomMcpAdapter,
	installHarnessAdapter,
	type InstallResult,
} from "../adapters/install.ts";
import { INTEGRATION_MODE_DESCRIPTIONS, type IntegrationMode } from "../adapters/registry.ts";
import { inspectAdapterState, type CustomMcpRecord } from "../adapters/state.ts";
import { indexRecallSessions, recallIndexOptions, type IndexSummary } from "../recall/store.ts";
import {
	configuredLanguage,
	getCluePaths,
	loadClueConfig,
	parseLanguageValue,
	writeConfigLanguage,
	type ClueConfig,
	type CluePaths,
} from "./config.ts";
import { currentLanguage, setLanguage, t, type Language } from "./i18n.ts";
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

export interface SetupCustomMcpResult {
	configPath: string;
	status: SetupStatus;
	detail: string;
	changes: string[];
	notes: string[];
}

export interface UiLanguageDetectionOptions {
	platform?: string;
	env?: Record<string, string | undefined>;
	run?: (command: string, args: readonly string[]) => string | null;
	memoryTitles?: readonly string[];
}

/** Detect the interface language for setup without relying on Intl. */
export function detectUiLanguage(options: UiLanguageDetectionOptions = {}): Language {
	const titles = options.memoryTitles ?? [];
	if (titles.length > 0) {
		const hanTitles = titles.filter(title => /[\u4e00-\u9fff]/.test(title)).length;
		if (hanTitles * 2 > titles.length) return "zh";
	}
	const platform = options.platform ?? process.platform;
	const env = options.env ?? process.env;
	const run =
		options.run ??
		((command: string, args: readonly string[]): string | null => {
			try {
				return execFileSync(command, [...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
			} catch {
				return null;
			}
		});
	if (platform === "darwin") {
		const output = run("defaults", ["read", "-g", "AppleLanguages"]);
		const match = output?.match(/"([^"]+)"|([A-Za-z][A-Za-z0-9_-]*)/);
		const locale = (match?.[1] ?? match?.[2] ?? "").toLowerCase();
		return locale.startsWith("zh") ? "zh" : "en";
	}
	if (platform === "win32") {
		const output = run("reg", ["query", "HKCU\\Control Panel\\International", "/v", "LocaleName"]);
		const locale = output?.match(/LocaleName\s+REG_SZ\s+(\S+)/i)?.[1]?.toLowerCase() ?? "";
		return locale.startsWith("zh") ? "zh" : "en";
	}
	const locale =
		[env.LC_ALL, env.LC_MESSAGES, env.LANG]
			.find(value => typeof value === "string" && value.trim().length > 0)
			?.trim()
			.toLowerCase() ?? "";
	return locale.startsWith("zh") ? "zh" : "en";
}

function setupLanguageIsExplicit(home: string): boolean {
	return parseLanguageValue(process.env.CLUE_LANG) !== null || configuredLanguage(home) !== null;
}

function applySetupLanguage(config: ClueConfig, paths: CluePaths, platform: string): boolean {
	const explicit = setupLanguageIsExplicit(config.home);
	if (explicit) return true;
	let titles: string[] = [];
	if (existsSync(paths.memoriesPath)) {
		try {
			titles = inspectMemoriesFile(paths).rows.filter(row => row.status === "active").map(row => row.title);
		} catch {
			titles = [];
		}
	}
	const detected = detectUiLanguage({ platform, memoryTitles: titles });
	setLanguage(detected);
	config.language = detected;
	return false;
}

function formatLanguageLine(): string {
	return t("界面语言：中文（改用英文：clue lang en）", "Language: English (switch to Chinese: clue lang zh)");
}

export interface SetupReport {
	ok: boolean;
	home: string;
	language: Language;
	dryRun: boolean;
	strict: boolean;
	preflight: SetupPreflight;
	storage: { status: SetupStatus; detail: string };
	adapters: SetupAdapterResult[];
	customMcp?: SetupCustomMcpResult;
	index: { status: SetupStatus; detail: string; summary?: IndexSummary };
	verification: { status: SetupStatus; detail: string };
}

export interface SetupOptions {
	home?: string;
	homeDir?: string;
	platform?: string;
	bin?: string;
	dryRun?: boolean;
	strict?: boolean;
	targets?: InstallTarget[];
	skip?: InstallTarget[];
	mode?: IntegrationMode;
	modes?: Partial<Record<InstallTarget, IntegrationMode>>;
	mcpConfig?: string;
}

export type DiscoveredAdapterOption = HarnessAdapterStatus;

export interface SetupGenericOption {
	id: "custom-mcp" | "cli";
	label: string;
	summary: string;
	usage: string;
}

export interface SetupDiscoveryReport {
	ok: boolean;
	home: string;
	language: Language;
	preflight: SetupPreflight;
	adapters: DiscoveredAdapterOption[];
	customMcp: CustomMcpRecord[];
	cliSkillEnabled: boolean;
	genericOptions: SetupGenericOption[];
}

export interface SetupDiscoveryOptions {
	home?: string;
	homeDir?: string;
	platform?: string;
}

function validateBriefs(paths: CluePaths): string | null {
	if (!existsSync(paths.briefsPath)) return null;
	try {
		const parsed = JSON.parse(readFileSync(paths.briefsPath, "utf8")) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			return t("briefs.json 必须是 JSON 对象。", "briefs.json must be a JSON object.");
		}
		for (const [key, value] of Object.entries(parsed)) {
			if (!value || typeof value !== "object" || Array.isArray(value)) {
				return t(`briefs.json 的 ${key} 必须是对象。`, `briefs.json entry ${key} must be an object.`);
			}
			const brief = value as Record<string, unknown>;
			if (typeof brief.goal !== "string" || typeof brief.checkpoint !== "string") {
				return t(
					`briefs.json 的 ${key} 缺少字符串 goal/checkpoint。`,
					`briefs.json entry ${key} is missing string goal/checkpoint fields.`,
				);
			}
		}
		return null;
	} catch (error) {
		return t(
			`briefs.json 无法读取：${error instanceof Error ? error.message : String(error)}`,
			`Could not read briefs.json: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

export function preflightSetup(config: ClueConfig, paths: CluePaths, homeDir = homedir()): SetupPreflight {
	const errors: string[] = [];
	const warnings: string[] = [];
	const needsStorage = !existsSync(paths.memoriesPath) && !existsSync(paths.briefsPath);
	try {
		execFileSync("git", ["--version"], { stdio: "ignore" });
	} catch {
		errors.push(t("未找到 Git。请先安装 Git，再运行 clue setup。", "Git was not found. Install Git, then run clue setup."));
	}

	const configPath = join(paths.home, "clue.config.json");
	if (existsSync(configPath)) {
		try {
			const parsed = JSON.parse(readFileSync(configPath, "utf8")) as unknown;
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
				errors.push(t("clue.config.json 必须是 JSON 对象。", "clue.config.json must be a JSON object."));
			}
		} catch (error) {
			errors.push(
				t(
					`clue.config.json 无法读取：${error instanceof Error ? error.message : String(error)}`,
					`Could not read clue.config.json: ${error instanceof Error ? error.message : String(error)}`,
				),
			);
		}
	}

	const legacyNames = ["PROFILE.md", "PROJECTS.md", "INTENTS.json", "pitfalls.jsonl", "decisions.jsonl", "notes.jsonl", "pitfalls.db"];
	const legacy = legacyNames.filter(name => existsSync(join(paths.home, name)));
	if (!existsSync(paths.memoriesPath) && legacy.length > 0) {
		errors.push(
			t(
				`检测到旧版记忆文件（${legacy.join(", ")}）。请先备份并运行 clue migrate，再运行 clue setup。`,
				`Legacy memory files found (${legacy.join(", ")}). Back them up, run clue migrate, then run clue setup.`,
			),
		);
	}
	if (existsSync(paths.memoriesPath)) {
		const inspected = inspectMemoriesFile(paths);
		if (inspected.corruptLines.length > 0) {
			errors.push(
				t(
					`memories.jsonl 第 ${inspected.corruptLines.join(", ")} 行损坏，已停止 setup。`,
					`memories.jsonl has corrupt content on line ${inspected.corruptLines.join(", ")}; setup stopped.`,
				),
			);
		}
	}
	const briefError = validateBriefs(paths);
	if (briefError) errors.push(briefError);

	if (existsSync(paths.home) && !needsStorage) {
		if (!existsSync(join(paths.home, ".git", "HEAD"))) {
			errors.push(
				t(
					"记忆库缺少 Git 基线。请先运行 clue doctor 检查，不要直接覆盖现有记忆。",
					"The memory store has no Git baseline. Run clue doctor first; do not overwrite existing memories.",
				),
			);
		} else {
			try {
				execFileSync("git", ["-C", paths.home, "rev-parse", "--verify", "HEAD"], { stdio: "ignore" });
				const dirty = detectUnauthorizedChanges(paths.home);
				if (dirty.dirty) {
					errors.push(
						t(
							`记忆文件有未提交改动（${dirty.files.join(", ")}）。请先运行 clue restore 或 clue accept。`,
							`Memory files have uncommitted changes (${dirty.files.join(", ")}). Run clue restore or clue accept first.`,
						),
					);
				}
				try {
					execFileSync("git", ["-C", paths.home, "ls-files", "--error-unmatch", "--", "clue.config.json"], { stdio: "ignore" });
					warnings.push(
						t(
							"clue.config.json 曾被 Git 跟踪；后续提交会停止跟踪它，但旧历史仍保留，请勿公开记忆库。",
							"clue.config.json was once tracked by Git; future commits will stop tracking it, but old history remains—do not publish the memory store.",
						),
					);
				} catch {
					// Private configuration is not tracked.
				}
			} catch (error) {
				errors.push(
					t(
						`记忆库 Git 检查失败：${error instanceof Error ? error.message : String(error)}`,
						`Memory store Git check failed: ${error instanceof Error ? error.message : String(error)}`,
					),
				);
			}
		}
	}

	for (const harness of ["omp", "pi"] as const) {
		const dir = join(homeDir, `.${harness}`, "agent", "extensions");
		if (existsSync(join(dir, "clue-memory.ts")) && existsSync(join(dir, "clue-memory.js"))) {
			warnings.push(
				t(
					`${harness} 同时存在 clue-memory.ts 和 clue-memory.js；setup 会尝试清理由 clue 生成的旧扩展。`,
					`${harness} has both clue-memory.ts and clue-memory.js; setup will try to remove the old clue-generated extension.`,
				),
			);
		}
	}
	return { ok: errors.length === 0, errors, warnings, needsStorage };
}

function buildGenericSetupOptions(): SetupGenericOption[] {
	return [
		{
			id: "custom-mcp",
			label: t("自定义 MCP 配置文件", "Custom MCP config file"),
			summary: t(
				"把 clue 写入任意 JSON/JSONC MCP 配置文件的指定根键。",
				"Write clue into a chosen root key of any JSON/JSONC MCP config file.",
			),
			usage: "clue setup --yes --mcp-config <path>",
		},
		{
			id: "cli",
			label: t("纯 CLI + 通用技能", "CLI only + universal skill"),
			summary: t(
				"只安装通用 Skill，不改动宿主配置文件。",
				"Install only the universal skill without changing host config files.",
			),
			usage: "clue setup --yes --modes <harness>:cli",
		},
	];
}

export function discoverSetup(options: SetupDiscoveryOptions = {}): SetupDiscoveryReport {
	const homeDir = options.homeDir ?? homedir();
	const platform = options.platform ?? process.platform;
	const config = loadClueConfig(options.home);
	const paths = getCluePaths(config.home);
	applySetupLanguage(config, paths, platform);
	let preflight: SetupPreflight;
	try {
		preflight = preflightSetup(config, paths, homeDir);
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		preflight = {
			ok: false,
			errors: [
				t(
					`记忆库预检失败：${detail}`,
					`Memory store preflight failed: ${detail}`,
				),
			],
			warnings: [],
			needsStorage: false,
		};
	}
	const adapters = inspectHarnessAdapters(homeDir, platform)
		.filter(adapter => adapter.detected)
		.map(adapter => ({ ...adapter, supportedModes: [...adapter.supportedModes] }));
	const state = inspectAdapterState(config.home).state;
	return {
		ok: preflight.ok,
		home: config.home,
		language: currentLanguage(),
		preflight,
		adapters,
		customMcp: state.customMcp,
		cliSkillEnabled: state.cliSkillEnabled === true,
		genericOptions: buildGenericSetupOptions(),
	};
}

export function formatDiscoveryReport(report: SetupDiscoveryReport): string {
	const lines: string[] = [t("🔍 clue setup 探测结果（只读）", "🔍 clue setup discovery (read-only)"), formatLanguageLine()];
	if (!report.preflight.ok) {
		lines.push(...report.preflight.errors.map(error => `❌ ${error}`));
	} else if (report.preflight.warnings.length > 0) {
		lines.push(...report.preflight.warnings.map(warning => t(`- 注意：${warning}`, `- Note: ${warning}`)));
	}
	if (report.adapters.length === 0) {
		lines.push(t("- 未检测到已安装的 AI 工具。", "- No installed AI tools were detected."));
	} else {
		lines.push(t("检出的工具：", "Detected tools:"));
		for (const adapter of report.adapters) {
			const current = adapter.currentMode ?? t("未接入", "not connected");
			const { label } = INTEGRATION_MODE_DESCRIPTIONS[adapter.recommendedMode];
			const recommended = t(`${adapter.recommendedMode}（${label}）`, `${adapter.recommendedMode} (${label})`);
			lines.push(
				t(
					`- ${adapter.harness}: 当前 ${current} · 推荐 ${recommended} · 可选 ${adapter.supportedModes.join(" / ")}`,
					`- ${adapter.harness}: current ${current} · recommended ${recommended} · available ${adapter.supportedModes.join(" / ")}`,
				),
			);
		}
	}
	if (report.customMcp.length > 0) {
		lines.push(
			t(
				`自定义 MCP：已登记 ${report.customMcp.length} 个（${report.customMcp.map(record => record.path).join(", ")}）`,
				`Custom MCP: ${report.customMcp.length} registered (${report.customMcp.map(record => record.path).join(", ")})`,
			),
		);
	} else {
		lines.push(t("自定义 MCP：未登记", "Custom MCP: none registered"));
	}
	lines.push(
		t(
			`纯 CLI 通用技能：${report.cliSkillEnabled ? "已启用" : "未启用"}`,
			`CLI-only universal skill: ${report.cliSkillEnabled ? "enabled" : "disabled"}`,
		),
	);
	lines.push(
		t(
			`通用接入：${report.genericOptions.map(option => `${option.label}（${option.usage}）`).join("；")}`,
			`Generic integration: ${report.genericOptions.map(option => `${option.label} (${option.usage})`).join("; ")}`,
		),
	);
	if (report.preflight.ok) {
		lines.push(
			t(
				"下一步：在终端运行 `clue setup` 交互选择接入方式，或运行 `clue setup --yes` 按推荐一键开箱配置。",
				"Next: run `clue setup` in a terminal to choose an integration interactively, or `clue setup --yes` to apply the recommended setup.",
			),
		);
	} else {
		lines.push(t("请先修复以上预检问题，再运行 `clue setup`。", "Fix the preflight issues above, then run `clue setup`."));
	}
	return lines.join("\n");
}

function verifyStorage(paths: CluePaths): { status: SetupStatus; detail: string } {
	const errors: string[] = [];
	const head = getHeadSha(paths.home);
	if (!head) errors.push(t("Git 基线不存在", "Git baseline does not exist"));
	const inspected = inspectMemoriesFile(paths);
	if (inspected.corruptLines.length > 0) {
		errors.push(
			t(
				`memories.jsonl 第 ${inspected.corruptLines.join(", ")} 行损坏`,
				`memories.jsonl has corrupt content on line ${inspected.corruptLines.join(", ")}`,
			),
		);
	}
	const briefError = validateBriefs(paths);
	if (briefError) errors.push(briefError);
	const dirty = detectUnauthorizedChanges(paths.home);
	if (dirty.dirty) {
		errors.push(
			t(
				`记忆文件有未提交改动（${dirty.files.join(", ")}）`,
				`Memory files have uncommitted changes (${dirty.files.join(", ")})`,
			),
		);
	}
	if (errors.length > 0) return { status: "failed", detail: errors.join(t("；", "; ")) };
	return {
		status: "verified",
		detail: t(
			`${inspected.rows.length} 条记忆，Git 基线 ${head.slice(0, 7)}`,
			`${inspected.rows.length} ${inspected.rows.length === 1 ? "memory" : "memories"}, Git baseline ${head.slice(0, 7)}`,
		),
	};
}

function selectedModeFor(adapter: HarnessAdapterStatus, options: SetupOptions): IntegrationMode {
	if (options.modes) {
		for (const [key, value] of Object.entries(options.modes)) {
			if (key.toLowerCase() === adapter.harness && value) return value;
		}
	}
	return options.mode ?? adapter.recommendedMode;
}

export function runSetup(options: SetupOptions = {}): SetupReport {
	const homeDir = options.homeDir ?? homedir();
	const platform = options.platform ?? process.platform;
	const config = loadClueConfig(options.home);
	const paths = getCluePaths(config.home);
	const languageExplicit = applySetupLanguage(config, paths, platform);
	let preflight: SetupPreflight;
	try {
		preflight = preflightSetup(config, paths, homeDir);
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		preflight = {
			ok: false,
			errors: [
				t(
					`记忆库预检失败：${detail}`,
					`Memory store preflight failed: ${detail}`,
				),
			],
			warnings: [],
			needsStorage: false,
		};
	}
	const report: SetupReport = {
		ok: false,
		home: config.home,
		language: currentLanguage(),
		dryRun: options.dryRun === true,
		strict: options.strict === true,
		preflight,
		storage: {
			status: preflight.needsStorage ? "planned" : "verified",
			detail: preflight.needsStorage
				? t("将初始化记忆库与 Git 基线", "Will initialize the memory store and Git baseline")
				: t("记忆库已存在", "Memory store already exists"),
		},
		adapters: [],
		index: { status: "planned", detail: t("将建立或更新历史会话索引", "Will build or update the conversation index") },
		verification: { status: "planned", detail: t("将在写入后重新检查", "Will re-check after writing") },
	};
	if (!preflight.ok) {
		report.storage = { status: "skipped", detail: t("预检失败，未写入任何文件", "Preflight failed; no files written") };
		report.index = { status: "skipped", detail: t("预检失败，未建立索引", "Preflight failed; index not built") };
		report.verification = { status: "skipped", detail: t("预检失败，未验证", "Preflight failed; not verified") };
		return report;
	}

	const targetFilter = options.targets
		? new Set(options.targets)
		: options.modes
			? new Set(Object.keys(options.modes).map(key => key.toLowerCase() as InstallTarget))
			: null;
	const skipFilter = new Set(options.skip ?? []);
	const detected = inspectHarnessAdapters(homeDir, platform).filter(
		adapter =>
			adapter.detected &&
			(!targetFilter || targetFilter.has(adapter.harness)) &&
			!skipFilter.has(adapter.harness),
	);
	const customRequested = options.mcpConfig !== undefined;
	const customMode = options.mode === "mcp-compact" ? "mcp-compact" : "mcp";

	if (options.dryRun) {
		for (const adapter of detected) {
			const mode = selectedModeFor(adapter, options);
			try {
				const applied = installHarnessAdapter({
					target: adapter.harness,
					clueBin: options.bin,
					homeDir,
					clueHome: config.home,
					dryRun: true,
					mode,
					platform,
				});
				const manual = applied.manualRequired === true && !(mode === "native" && adapter.wired);
				const duplicateWarning = (applied.duplicateExtensions?.length ?? 0) > 0;
				const staleGuard = adapter.warnings.includes("stale-guard-hook");
				const status = !applied.ok || duplicateWarning || staleGuard ? "failed" : manual && options.strict ? "manual" : "planned";
				const detail = !applied.ok
					? applied.notes.join(t("；", "; ")) || t("安装预检失败", "Install preflight failed")
					: duplicateWarning
						? t("检测到其他 clue 扩展，可能重复注入", "Another clue extension was detected; injection may be duplicated")
						: staleGuard
							? t("存在已废弃的 guard Hook", "A deprecated guard hook exists")
							: manual && options.strict
								? t("需要手动配置 Hermes Hook", "Manual Hermes hook configuration required")
								: t(`预检通过，计划按 ${mode} 模式写入`, `Preflight passed; plan to write in ${mode} mode`);
				report.adapters.push({ harness: adapter.harness, status, detail, changes: applied.changes, notes: applied.notes });
			} catch (error) {
				report.adapters.push({
					harness: adapter.harness,
					status: "failed",
					detail: error instanceof Error ? error.message : String(error),
					changes: [],
					notes: [],
				});
			}
		}
		if (customRequested) {
			try {
				const custom = installCustomMcpAdapter({
					configPath: options.mcpConfig ?? "",
					mode: customMode,
					clueBin: options.bin,
					homeDir,
					clueHome: config.home,
					dryRun: true,
					platform,
				});
				report.customMcp = {
					configPath: custom.configPath,
					status: custom.ok ? "planned" : "failed",
					detail: custom.ok
						? t("预检通过，计划写入自定义 MCP 配置", "Preflight passed; plan to write custom MCP config")
						: custom.notes.join(t("；", "; ")) || t("自定义 MCP 预检失败", "Custom MCP preflight failed"),
					changes: custom.changes,
					notes: custom.notes,
				};
			} catch (error) {
				report.customMcp = {
					configPath: options.mcpConfig ?? "",
					status: "failed",
					detail: error instanceof Error ? error.message : String(error),
					changes: [],
					notes: [],
				};
			}
		}
		report.verification = {
			status: "planned",
			detail: t("dry-run 未执行写入或索引", "dry-run: no writes or indexing performed"),
		};
		const customOk = report.customMcp === undefined || report.customMcp.status !== "failed";
		const hasTarget = detected.length > 0 || report.customMcp !== undefined;
		report.ok = customOk && report.adapters.every(adapter => adapter.status === "planned") && (hasTarget || !options.strict);
		return report;
	}

	if (!languageExplicit) {
		try {
			writeConfigLanguage(config.home, currentLanguage());
		} catch (error) {
			preflight.warnings.push(
				t(
					`无法保存界面语言：${error instanceof Error ? error.message : String(error)}`,
					`Could not save the interface language: ${error instanceof Error ? error.message : String(error)}`,
				),
			);
		}
	}
	try {
		ensureClueStorage(config);
		report.storage = verifyStorage(paths);
		if (report.storage.status === "failed") {
			report.index = {
				status: "skipped",
				detail: t("记忆库验证失败，未修改适配器", "Memory store verification failed; adapters were not changed"),
			};
			report.verification = { status: "failed", detail: report.storage.detail };
			return report;
		}
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		report.storage = { status: "failed", detail };
		report.index = {
			status: "skipped",
			detail: t("记忆库初始化失败，未修改适配器", "Memory store initialization failed; adapters were not changed"),
		};
		report.verification = { status: "failed", detail };
		return report;
	}

	const failedAdapters: SetupAdapterResult[] = [];
	const appliedByHarness = new Map<InstallTarget, InstallResult>();
	const selectedModes = new Map<InstallTarget, IntegrationMode>();
	for (const adapter of detected) {
		const mode = selectedModeFor(adapter, options);
		selectedModes.set(adapter.harness, mode);
		try {
			const applied = installHarnessAdapter({
				target: adapter.harness,
				clueBin: options.bin,
				homeDir,
				clueHome: config.home,
				mode,
				platform,
			});
			appliedByHarness.set(adapter.harness, applied);
			const result: SetupAdapterResult = {
				harness: adapter.harness,
				status: !applied.ok ? "failed" : applied.manualRequired ? "manual" : "applied",
				detail: !applied.ok
					? applied.notes.join(t("；", "; ")) || t("安装失败", "Install failed")
					: applied.manualRequired
						? applied.notes[0] ?? t("需要手动完成配置", "Manual configuration required")
						: t(`已按 ${mode} 模式写入配置`, `Wrote config in ${mode} mode`),
				changes: applied.changes,
				notes: applied.notes,
			};
			report.adapters.push(result);
			if (!applied.ok) failedAdapters.push(result);
		} catch (error) {
			const result: SetupAdapterResult = {
				harness: adapter.harness,
				status: "failed",
				detail: error instanceof Error ? error.message : String(error),
				changes: [],
				notes: [],
			};
			report.adapters.push(result);
			failedAdapters.push(result);
		}
	}

	if (customRequested) {
		try {
			const custom = installCustomMcpAdapter({
				configPath: options.mcpConfig ?? "",
				mode: customMode,
				clueBin: options.bin,
				homeDir,
				clueHome: config.home,
				dryRun: false,
				platform,
			});
			report.customMcp = {
				configPath: custom.configPath,
				status: custom.ok ? "verified" : "failed",
				detail: custom.ok
					? t(`已写入自定义 MCP 配置（${customMode}）`, `Wrote custom MCP config (${customMode})`)
					: custom.notes.join(t("；", "; ")) || t("自定义 MCP 安装失败", "Custom MCP install failed"),
				changes: custom.changes,
				notes: custom.notes,
			};
		} catch (error) {
			report.customMcp = {
				configPath: options.mcpConfig ?? "",
				status: "failed",
				detail: error instanceof Error ? error.message : String(error),
				changes: [],
				notes: [],
			};
		}
	}

	const statuses = inspectHarnessAdapters(homeDir, platform);
	for (const result of report.adapters) {
		const status = statuses.find(item => item.harness === result.harness);
		if (!status) {
			result.status = "failed";
			result.detail = t("安装后未检测到该工具", "Tool was not detected after installation");
			failedAdapters.push(result);
			continue;
		}
		if (result.status === "failed") continue;
		const mode = selectedModes.get(result.harness) ?? status.recommendedMode;
		const applied = appliedByHarness.get(result.harness);
		if (
			result.harness === "hermes" &&
			applied?.manualRequired === true &&
			(mode !== "native" || status.hookWired !== true)
		) {
			result.status = "manual";
			result.detail =
				mode === "cli"
					? t(
							"检测到 Hermes 手工 Hook；请手动清理 ~/.hermes/config.yaml 后再验收纯 CLI 模式",
							"Manual Hermes hook detected; remove it from ~/.hermes/config.yaml before verifying CLI-only mode",
						)
					: t(
							"技能已安装；请按提示手动添加 Hermes Hook",
							"Skill installed; add the Hermes hook manually as instructed",
						);
			continue;
		}
		const extensionDuplicate =
			(result.harness === "omp" || result.harness === "pi") &&
			existsSync(join(homeDir, `.${result.harness}`, "agent", "extensions", "clue-memory.ts")) &&
			existsSync(join(homeDir, `.${result.harness}`, "agent", "extensions", "clue-memory.js"));
		const duplicateWarning = (applied?.duplicateExtensions?.length ?? 0) > 0;
		const staleGuard = status.warnings.includes("stale-guard-hook");
		if (!isStatusSatisfiedForMode(status, mode) || extensionDuplicate || duplicateWarning || staleGuard) {
			result.status = "failed";
			result.detail = extensionDuplicate
				? t("同时存在 .ts 和 .js 扩展，可能重复注入", "Both .ts and .js extensions exist; injection may be duplicated")
				: duplicateWarning
					? t("检测到其他 clue 扩展，可能重复注入", "Another clue extension was detected; injection may be duplicated")
					: staleGuard
						? t("存在已废弃的 guard Hook，请重新安装", "A deprecated guard hook exists; reinstall it")
						: t(
								`安装后未满足 ${mode} 模式（${status.detail}）`,
								`${mode} mode is not satisfied after installation (${status.detail})`,
							);
			failedAdapters.push(result);
		} else {
			result.status = "verified";
			result.detail = status.detail;
		}
	}

	try {
		const summary = indexRecallSessions(paths.recallDbPath, {
			homeDir,
			backfill: true,
			...recallIndexOptions(config, paths),
		});
		report.index = {
			status: summary.warnings.length > 0 ? "warning" : "applied",
			detail: t(
				`扫描 ${summary.scannedFiles} 项，更新 ${summary.indexedSessions} 个会话（${summary.indexedMessages} 条消息）`,
				`Scanned ${summary.scannedFiles} items; updated ${summary.indexedSessions} ${summary.indexedSessions === 1 ? "conversation" : "conversations"} (${summary.indexedMessages} ${summary.indexedMessages === 1 ? "message" : "messages"})`,
			),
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
	const customFailed = report.customMcp?.status === "failed";
	const stageFailed = [report.storage.status, report.verification.status].includes("failed");
	const hasTarget = detected.length > 0 || report.customMcp !== undefined;
	report.ok =
		!stageFailed &&
		report.index.status !== "failed" &&
		failedAdapters.length === 0 &&
		!customFailed &&
		(hasTarget || !report.strict) &&
		(!report.strict || (!manual && !warning));
	return report;
}

export function formatSetupReport(report: SetupReport): string {
	const lines = [
		report.ok
			? t("✅ clue setup 完成", "✅ clue setup complete")
			: t("❌ clue setup 未完成", "❌ clue setup incomplete"),
		t(`记忆库：${report.home}`, `Memory store: ${report.home}`),
		formatLanguageLine(),
		t(`存储：${report.storage.detail}`, `Storage: ${report.storage.detail}`),
	];
	if (report.preflight.errors.length > 0) lines.push(...report.preflight.errors.map(error => `- ${error}`));
	if (report.preflight.warnings.length > 0) {
		lines.push(...report.preflight.warnings.map(warning => t(`- 注意：${warning}`, `- Note: ${warning}`)));
	}
	if (report.adapters.length === 0 && !report.customMcp) {
		lines.push(
			t(
				"- 未检测到已安装的 AI 工具；请安装工具后重新运行 clue setup。",
				"- No installed AI tools detected; install a tool and run clue setup again.",
			),
		);
	}
	for (const adapter of report.adapters) {
		lines.push(`- ${adapter.harness}: ${adapter.detail}`);
		for (const note of adapter.notes) lines.push(`  ${note.replaceAll("\n", "\n  ")}`);
	}
	if (report.customMcp) {
		lines.push(
			t(
				`- 自定义 MCP（${report.customMcp.configPath}）: ${report.customMcp.detail}`,
				`- Custom MCP (${report.customMcp.configPath}): ${report.customMcp.detail}`,
			),
		);
		for (const note of report.customMcp.notes) lines.push(`  ${note.replaceAll("\n", "\n  ")}`);
	}
	lines.push(t(`索引：${report.index.detail}`, `Index: ${report.index.detail}`));
	lines.push(t(`验证：${report.verification.detail}`, `Verification: ${report.verification.detail}`));
	if (report.ok && !report.dryRun) {
		lines.push(
			report.adapters.length > 0 || report.customMcp !== undefined
				? t("请新开一个 AI 会话开始使用。", "Start a new AI conversation to begin.")
				: t(
						"clue 已安装；安装 AI 工具后重新运行 clue setup 即可接入。",
						"clue is installed; install an AI tool and run clue setup again to connect it.",
					),
		);
	}
	return lines.join("\n");
}
