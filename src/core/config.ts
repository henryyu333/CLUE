import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setLanguage, t, type Language } from "./i18n.ts";

export interface ClueLimits {
	/** Max characters for a memory's short 1-line title. */
	titleChars: number;
	/** Max characters for a memory's body text. */
	bodyChars: number;
	/** Max characters for a memory's applicability boundary ("when/where it applies"). */
	boundaryChars: number;
	/** Max characters combined for a project's 2-slot brief (goal + checkpoint). */
	briefChars: number;
	/** Max characters of pinned core text rendered inline in boot snapshot (hard budget for new pins). */
	bootCoreChars: number;
	/** Max non-core memory titles listed in the boot TOC. */
	bootIndexItems: number;
	/** Ceiling for the whole title index, so a growing store never enlarges the session-start block. */
	bootIndexChars: number;
	/** Days since last dream before surfacing a gentle health reminder. */
	dreamMaxDays: number;
	/** Commits since last dream before surfacing a gentle health reminder. */
	dreamMaxWrites: number;
	/** Days without updates or lookups before a memory is flagged as cold in dream. */
	coldDays: number;
}

export type BriefSlot = "goal" | "checkpoint";
export type ClueMode = "normal" | "core-only" | "clean";
export type DreamModelGate = "allowed" | "confirm" | "blocked";

export interface ProjectWorkflowRule {
	name: string;
	/** Relative file path checked in cwd or primary git worktree root (e.g. "docs/STATUS.md"). */
	detectFile: string;
	/** Optional reminder added on start ritual; supports {dir} and {file} placeholders. */
	startHint?: string;
	/** Optional reminder added on wrap-up ritual; supports {dir} and {file} placeholders. */
	wrapUpHint?: string;
	/** Brief slots owned by this workflow's own files; clue refuses to write them for matching projects. */
	briefSkipSlots?: readonly BriefSlot[];
}

export interface CustomRecallSource {
	name: string;
	format: "markdown-turns" | "jsonl";
	/** Paths support ~/ expansion and globs (e.g. **\/*.md) or concrete files/directories. */
	paths: readonly string[];
	/** jsonl field names (default: role, content, timestamp, cwd). */
	roleField?: string;
	contentField?: string;
	timestampField?: string;
	cwdField?: string;
	/** Optional fixed project attribution. */
	project?: string;
}

export interface ClueRecallConfig {
	customSources: readonly CustomRecallSource[];
	/** Text found in the opening message of tasks handed to worker agents; such sessions rank lower in recall. */
	dispatchedMarkers: readonly string[];
}

export interface ClueConfig {
	home: string;
	language: Language;
	limits: ClueLimits;
	projectWorkflows: readonly ProjectWorkflowRule[];
	readOnlyGuard: boolean;
	autoRecall: boolean;
	worktreeSuffixes: readonly string[];
	workspaceRoots: readonly string[];
	/** Optional remoteKey -> projectKey overrides to disambiguate colliding repository names across orgs. */
	projectAliases: Readonly<Record<string, string>>;
	/** Optional projectKey -> directory overrides used to locate project rule files during global reviews. */
	projectDirs: Readonly<Record<string, string>>;
	/** Optional substring allowlist of flagship model names permitted to trigger/run memory dream consolidation. */
	dreamModelAllowlist: readonly string[];
	/** Optional user-defined bilingual synonym groups for query expansion (`term -> peers`). */
	synonyms: Readonly<Record<string, readonly string[]>>;
	/** Further files holding the user's rules, compared with memories during `clue dream`. Relative ones belong to the project. */
	ruleFiles: readonly string[];
	recall: ClueRecallConfig;
}

export interface CluePaths {
	home: string;
	memoriesPath: string;
	briefsPath: string;
	statsPath: string;
	statsLockPath: string;
	recallDbPath: string;
	recallLockPath: string;
	metaPath: string;
	lockPath: string;
	gitignorePath: string;
	unpackManifestsDir: string;
	/** Legacy v0.5–v0.8 files kept as paths strictly for lossless automatic migration. */
	legacy: {
		profilePath: string;
		projectsPath: string;
		intentsPath: string;
		pitfallsPath: string;
		decisionsPath: string;
		notesPath: string;
		draftsPath: string;
		dismissedPath: string;
		dbPath: string;
	};
}

export const DEFAULT_LIMITS: ClueLimits = {
	titleChars: 48,
	bodyChars: 420,
	boundaryChars: 140,
	briefChars: 240,
	bootCoreChars: 1400,
	bootIndexItems: 80,
	bootIndexChars: 2000,
	dreamMaxDays: 14,
	dreamMaxWrites: 15,
	coldDays: 60,
};

export const ENGLISH_LIMITS: ClueLimits = {
	...DEFAULT_LIMITS,
	titleChars: 96,
	bodyChars: 840,
	boundaryChars: 280,
	briefChars: 480,
	bootCoreChars: 2800,
	bootIndexChars: 4000,
};

export function parseLanguageValue(raw: unknown): Language | null {
	if (typeof raw !== "string") return null;
	const value = raw.trim().toLowerCase();
	return value === "zh" || value === "en" ? value : null;
}

/** Read the language explicitly configured for this home, ignoring environment and defaults. */
export function configuredLanguage(home: string): Language | null {
	const file = join(home, "clue.config.json");
	if (!existsSync(file)) return null;
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8")) as { language?: unknown };
		return parseLanguageValue(parsed?.language);
	} catch {
		return null;
	}
}

/** Persist the interface language while keeping every other field in clue.config.json. */
export function writeConfigLanguage(home: string, language: Language): void {
	const file = join(home, "clue.config.json");
	let config: Record<string, unknown> = {};
	if (existsSync(file)) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(readFileSync(file, "utf8"));
		} catch (error) {
			throw new Error(
				t(
					`clue.config.json 无法解析：${error instanceof Error ? error.message : String(error)}`,
					`Could not parse clue.config.json: ${error instanceof Error ? error.message : String(error)}`,
				),
			);
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			throw new Error(t("clue.config.json 必须是 JSON 对象。", "clue.config.json must be a JSON object."));
		}
		config = parsed as Record<string, unknown>;
	}
	config.language = language;
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, "utf8");
}

export const DEFAULT_WORKTREE_SUFFIXES = ["fix", "wt", "worktree", "dev", "tmp"] as const;
export const DEFAULT_WORKSPACE_ROOTS = ["workspace", "projects", "code", "dev", "src"] as const;

const BRIEF_SLOTS: readonly BriefSlot[] = ["goal", "checkpoint"];

/** Files that are local caches, rendered cards, or scratch state and must never be committed. */
export const GITIGNORE_LINES = [
	"*.db-wal",
	"*.db-shm",
	"recall.db",
	"recall.db-*",
	"pitfalls.db",
	"stats.json",
	"clue.config.json",
	"clue.meta.json",
	".adapters.json",
	"drafts.jsonl",
	"drafts.v08.bak.jsonl",
	"dismissed.json",
	".clue.lock/",
	".recall.lock/",
	".stats.lock/",
	".unpack-manifests/",
	"CORE.md",
];

export function resolveClueHome(explicitHome?: string): string {
	if (explicitHome?.trim()) return resolve(explicitHome.trim());
	const envHome = process.env.CLUE_HOME?.trim();
	if (envHome) return resolve(envHome);
	return join(homedir(), ".clue");
}

/** Read-only execution panes (e.g. delegated workers) set CLUE_ROLE=worker: they read memory but never write. */
export function isWorkerRole(): boolean {
	return (process.env.CLUE_ROLE ?? "").trim().toLowerCase() === "worker";
}

/**
 * Boot injection mode:
 * - "normal": inject pinned core + active title index + brief + recent session anchors
 * - "core-only": inject only pinned core habits, omitting project/pitfall index and past sessions
 * - "clean": inject nothing (blank-slate testing mode so prior experience never biases model behavior)
 */
export function resolveClueMode(explicitMode?: string): ClueMode {
	const raw = (explicitMode ?? process.env.CLUE_MODE ?? "").trim().toLowerCase();
	if (raw === "clean" || raw === "pure" || raw === "off" || raw === "none") return "clean";
	if (raw === "core-only" || raw === "core") return "core-only";
	const cleanFlag = (process.env.CLUE_CLEAN ?? "").trim().toLowerCase();
	if (cleanFlag === "1" || cleanFlag === "true" || cleanFlag === "yes") return "clean";
	return "normal";
}

/**
 * Decide whether the current execution context should surface or run a memory dream consolidation:
 * - Read-only workers (`CLUE_ROLE=worker`) are always blocked (silent).
 * - When `dreamModelAllowlist` is configured and a model name is known, non-matching models are blocked.
 * - Otherwise returns `"confirm"` so the prompt explicitly asks the user to verify they are on a flagship model.
 */
export function evaluateDreamModelGate(config: Pick<ClueConfig, "dreamModelAllowlist">, modelName?: string | null): DreamModelGate {
	if (isWorkerRole()) return "blocked";
	const rawModel = (modelName ?? process.env.CLUE_MODEL ?? "").trim().toLowerCase();
	if (config.dreamModelAllowlist.length === 0) return "confirm";
	if (!rawModel) return "confirm";
	const matched = config.dreamModelAllowlist.some(token => rawModel.includes(token.toLowerCase()));
	return matched ? "allowed" : "blocked";
}

export interface InvokerInfo {
	harness: string;
	session: string;
}

/** Best-effort detection of which harness/session is running clue, used for commit provenance. */
export function detectInvoker(): InvokerInfo {
	const env = process.env;
	const explicit = env.CLUE_HARNESS?.trim();
	let harness = "";
	if (explicit) harness = explicit;
	else if (
		env.ANTIGRAVITY_AGENT ||
		env.ANTIGRAVITY_CONVERSATION_ID ||
		env.ANTIGRAVITY_APP_DATA_DIR ||
		env.AGY_CLI_DISABLE_AUTO_UPDATE
	)
		harness = "agy";
	else if (env.OMPCODE) harness = "omp";
	else if (env.PI_SESSION_ID || env.PI_SESSION_FILE) harness = "pi";
	else if (env.CLAUDECODE) harness = "claude";
	else if (env.CODEX_THREAD_ID || env.CODEX_SANDBOX || env.CODEX_MANAGED_BY_NPM) harness = "codex";
	else if (env.OPENCODE) harness = "opencode";
	else if (env.HERMES_SESSION_ID || env.HERMES_HOME) harness = "hermes";
	else if (env.CURSOR_TRACE_ID || env.CURSOR_AGENT) harness = "cursor";
	else if (env.WINDSURF_SESSION || env.CODEIUM_EDITOR) harness = "windsurf";
	else if (env.GEMINI_CLI) harness = "gemini";
	else if (env.QWEN_CODE) harness = "qwen";
	else if (env.ZED_TERM || env.ZED_ENVIRONMENT) harness = "zed";
	else if (env.GOOSE_SESSION || env.GOOSE_PROVIDER) harness = "goose";
	else if (env.CLINE_TASK_ID) harness = "cline";
	else if (env.ROO_CODE) harness = "roo";
	else if (env.VSCODE_PID) harness = "vscode";
	else if (Object.keys(env).some(key => key.startsWith("WORKBUDDY_") && Boolean(env[key]?.trim()))) harness = "workbuddy";
	else if (Object.keys(env).some(key => key.startsWith("CODEBUDDY_") && Boolean(env[key]?.trim()))) harness = "codebuddy";
	else if (Object.keys(env).some(key => key.startsWith("KIMI_CODE_") && Boolean(env[key]?.trim()))) harness = "kimi";
	else if (env.MINIMAX_DATA_DIR?.trim()) harness = "minimax";
	const session = (
		env.CLUE_SESSION ??
		env.ANTIGRAVITY_CONVERSATION_ID ??
		env.PI_SESSION_ID ??
		env.CLAUDE_SESSION_ID ??
		env.CODEX_THREAD_ID ??
		env.HERMES_SESSION_ID ??
		""
	).trim();
	return { harness: harness || "cli", session };
}

interface RawClueConfig {
	language?: unknown;
	limits?: Partial<ClueLimits>;
	projectWorkflows?: Array<ProjectWorkflowRule & { intentSkipSlots?: string[]; briefSkipSlots?: string[] }>;
	readOnlyGuard?: boolean;
	autoRecall?: boolean;
	worktreeSuffixes?: string[];
	workspaceRoots?: string[];
	projectAliases?: Record<string, string>;
	projectDirs?: Record<string, string>;
	dreamModelAllowlist?: string[];
	synonyms?: Record<string, string[]>;
	ruleFiles?: unknown;
	recall?: { customSources?: unknown; dispatchedMarkers?: unknown };
}

export function loadClueConfig(explicitHome?: string): ClueConfig {
	const home = resolveClueHome(explicitHome);
	const configFile = join(home, "clue.config.json");
	let raw: RawClueConfig | null = null;
	if (existsSync(configFile)) {
		try {
			raw = JSON.parse(readFileSync(configFile, "utf8")) as RawClueConfig;
		} catch {
			// Fall back cleanly to defaults if user config JSON is malformed
		}
	}
	const language: Language = parseLanguageValue(process.env.CLUE_LANG) ?? parseLanguageValue(raw?.language) ?? "zh";
	setLanguage(language);
	let limits: ClueLimits = { ...(language === "en" ? ENGLISH_LIMITS : DEFAULT_LIMITS) };
	let projectWorkflows: readonly ProjectWorkflowRule[] = [];
	let readOnlyGuard = true;
	// Default false to preserve provider KV prefix cache; enable explicitly in clue.config.json if desired.
	let autoRecall = false;
	let worktreeSuffixes: readonly string[] = DEFAULT_WORKTREE_SUFFIXES;
	let workspaceRoots: readonly string[] = DEFAULT_WORKSPACE_ROOTS;
	let projectAliases: Record<string, string> = {};
	let projectDirs: Record<string, string> = {};
	let dreamModelAllowlist: readonly string[] = [];
	let synonyms: Record<string, readonly string[]> = {};
	let ruleFiles: string[] = [];
	let customSources: CustomRecallSource[] = [];
	let dispatchedMarkers: string[] = [];

	if (raw) {
		if (raw.limits && typeof raw.limits === "object") {
			const validated: Partial<ClueLimits> = {};
			for (const key of Object.keys(DEFAULT_LIMITS) as (keyof ClueLimits)[]) {
				const val = raw.limits[key];
				if (typeof val === "number" && Number.isFinite(val) && val > 0) {
					validated[key] = Math.floor(val);
				}
			}
			limits = { ...limits, ...validated };
		}
			if (Array.isArray(raw.projectWorkflows)) {
				projectWorkflows = raw.projectWorkflows
					.filter(w => w && typeof w.detectFile === "string" && w.detectFile.trim())
					.map(w => {
						const rawSlots = Array.isArray(w.briefSkipSlots)
							? w.briefSkipSlots
							: Array.isArray(w.intentSkipSlots)
								? w.intentSkipSlots
								: undefined;
						return {
							name: String(w.name || "workflow").trim(),
							detectFile: w.detectFile.trim(),
							startHint: typeof w.startHint === "string" ? w.startHint.trim() : undefined,
							wrapUpHint: typeof w.wrapUpHint === "string" ? w.wrapUpHint.trim() : undefined,
							briefSkipSlots: rawSlots ? BRIEF_SLOTS.filter(s => rawSlots.includes(s)) : undefined,
						};
					});
			}
			if (typeof raw.readOnlyGuard === "boolean") readOnlyGuard = raw.readOnlyGuard;
			if (typeof raw.autoRecall === "boolean") autoRecall = raw.autoRecall;
			if (Array.isArray(raw.worktreeSuffixes) && raw.worktreeSuffixes.length > 0) {
				worktreeSuffixes = raw.worktreeSuffixes.map(s => String(s).trim().toLowerCase()).filter(Boolean);
			}
			if (Array.isArray(raw.workspaceRoots) && raw.workspaceRoots.length > 0) {
				workspaceRoots = raw.workspaceRoots.map(s => String(s).trim().toLowerCase()).filter(Boolean);
			}
			if (raw.projectAliases && typeof raw.projectAliases === "object" && !Array.isArray(raw.projectAliases)) {
				for (const [k, v] of Object.entries(raw.projectAliases)) {
					const cleanK = k.trim().toLowerCase();
					const cleanV = String(v ?? "").trim().toLowerCase();
					if (cleanK && cleanV) projectAliases[cleanK] = cleanV;
				}
			}
			if (raw.projectDirs && typeof raw.projectDirs === "object" && !Array.isArray(raw.projectDirs)) {
				for (const [k, v] of Object.entries(raw.projectDirs)) {
					const cleanK = k.trim().toLowerCase();
					const rawPath = typeof v === "string" ? v.trim() : "";
					if (!cleanK || !rawPath) continue;
					projectDirs[cleanK] = rawPath.startsWith("~/") || rawPath === "~" ? join(homedir(), rawPath.slice(1)) : resolve(rawPath);
				}
			}
			if (Array.isArray(raw.dreamModelAllowlist)) {
				dreamModelAllowlist = raw.dreamModelAllowlist.map(s => String(s ?? "").trim().toLowerCase()).filter(Boolean);
			}
			if (raw.synonyms && typeof raw.synonyms === "object" && !Array.isArray(raw.synonyms)) {
				for (const [k, vals] of Object.entries(raw.synonyms)) {
					const cleanK = k.trim().toLowerCase();
					if (!cleanK || !Array.isArray(vals)) continue;
					const cleanVals = vals.map(v => String(v ?? "").trim().toLowerCase()).filter(Boolean);
					if (cleanVals.length > 0) synonyms[cleanK] = cleanVals;
				}
			}
			if (raw.ruleFiles) {
				ruleFiles = [raw.ruleFiles].flat().filter((f): f is string => typeof f === "string").map(f => f.trim()).filter(Boolean);
			}
			if (Array.isArray(raw.recall?.dispatchedMarkers)) {
				dispatchedMarkers = raw.recall.dispatchedMarkers
					.filter((m): m is string => typeof m === "string")
					.map(m => m.trim())
					.filter(Boolean);
			}
			if (raw.recall && typeof raw.recall === "object" && !Array.isArray(raw.recall) && Array.isArray(raw.recall.customSources)) {
				for (const item of raw.recall.customSources) {
					if (!item || typeof item !== "object" || Array.isArray(item)) continue;
					const rec = item as Record<string, unknown>;
					const name = typeof rec.name === "string" ? rec.name.trim() : "";
					const format = rec.format === "markdown-turns" || rec.format === "jsonl" ? rec.format : null;
					if (!name || !format || !Array.isArray(rec.paths)) continue;
					const paths = rec.paths
						.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
						.map(p => p.trim());
					if (paths.length === 0) continue;
					const source: CustomRecallSource = { name, format, paths };
					if (typeof rec.roleField === "string" && rec.roleField.trim()) source.roleField = rec.roleField.trim();
					if (typeof rec.contentField === "string" && rec.contentField.trim()) source.contentField = rec.contentField.trim();
					if (typeof rec.timestampField === "string" && rec.timestampField.trim()) source.timestampField = rec.timestampField.trim();
					if (typeof rec.cwdField === "string" && rec.cwdField.trim()) source.cwdField = rec.cwdField.trim();
					if (typeof rec.project === "string" && rec.project.trim()) source.project = rec.project.trim();
					customSources.push(source);
				}
			}
	}

	return {
		home,
		language,
		limits,
		projectWorkflows,
		readOnlyGuard,
		autoRecall,
		worktreeSuffixes,
		workspaceRoots,
		projectAliases,
		projectDirs,
		dreamModelAllowlist,
		synonyms,
		ruleFiles,
		recall: { customSources, dispatchedMarkers },
	};
}

export function getCluePaths(home: string): CluePaths {
	return {
		home,
		memoriesPath: join(home, "memories.jsonl"),
		briefsPath: join(home, "briefs.json"),
		statsPath: join(home, "stats.json"),
		statsLockPath: join(home, ".stats.lock"),
		recallDbPath: join(home, "recall.db"),
		recallLockPath: join(home, ".recall.lock"),
		metaPath: join(home, "clue.meta.json"),
		lockPath: join(home, ".clue.lock"),
		gitignorePath: join(home, ".gitignore"),
		unpackManifestsDir: join(home, ".unpack-manifests"),
		legacy: {
			profilePath: join(home, "PROFILE.md"),
			projectsPath: join(home, "PROJECTS.md"),
			intentsPath: join(home, "INTENTS.json"),
			pitfallsPath: join(home, "pitfalls.jsonl"),
			decisionsPath: join(home, "decisions.jsonl"),
			notesPath: join(home, "notes.jsonl"),
			draftsPath: join(home, "drafts.jsonl"),
			dismissedPath: join(home, "dismissed.json"),
			dbPath: join(home, "pitfalls.db"),
		},
	};
}
