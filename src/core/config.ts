import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { commitMemoryGitStrict, ensureMemoryGit, TRUTH_FILENAMES } from "./git.ts";
import { withMemoryLock } from "./lock.ts";
import { migrateToUnifiedStore } from "./migrate.ts";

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

export interface ClueConfig {
	home: string;
	limits: ClueLimits;
	projectWorkflows: readonly ProjectWorkflowRule[];
	readOnlyGuard: boolean;
	autoRecall: boolean;
	worktreeSuffixes: readonly string[];
	workspaceRoots: readonly string[];
	/** Optional remoteKey -> projectKey overrides to disambiguate colliding repository names across orgs. */
	projectAliases: Readonly<Record<string, string>>;
	/** Optional substring allowlist of flagship model names permitted to trigger/run memory dream consolidation. */
	dreamModelAllowlist: readonly string[];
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
	bootIndexItems: 40,
	dreamMaxDays: 14,
	dreamMaxWrites: 15,
	coldDays: 60,
};

export const DEFAULT_WORKTREE_SUFFIXES = ["fix", "wt", "worktree", "dev", "tmp"] as const;
export const DEFAULT_WORKSPACE_ROOTS = ["workspace", "projects", "code", "dev", "src"] as const;

const BRIEF_SLOTS: readonly BriefSlot[] = ["goal", "checkpoint"];

/** Files that are local caches, rendered cards, or scratch state and must never be committed. */
const GITIGNORE_LINES = [
	"*.db-wal",
	"*.db-shm",
	"recall.db",
	"recall.db-*",
	"pitfalls.db",
	"stats.json",
	"clue.config.json",
	"clue.meta.json",
	"drafts.jsonl",
	"drafts.v08.bak.jsonl",
	"dismissed.json",
	".clue.lock/",
	".recall.lock/",
	".stats.lock/",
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
	const session = (
		env.CLUE_SESSION ??
		env.ANTIGRAVITY_CONVERSATION_ID ??
		env.PI_SESSION_ID ??
		env.CLAUDE_SESSION_ID ??
		env.CODEX_THREAD_ID ??
		""
	).trim();
	return { harness: harness || "cli", session };
}

export function loadClueConfig(explicitHome?: string): ClueConfig {
	const home = resolveClueHome(explicitHome);
	const configFile = join(home, "clue.config.json");
	let limits: ClueLimits = { ...DEFAULT_LIMITS };
	let projectWorkflows: readonly ProjectWorkflowRule[] = [];
	let readOnlyGuard = true;
	// Default false to preserve provider KV prefix cache; enable explicitly in clue.config.json if desired.
	let autoRecall = false;
	let worktreeSuffixes: readonly string[] = DEFAULT_WORKTREE_SUFFIXES;
	let workspaceRoots: readonly string[] = DEFAULT_WORKSPACE_ROOTS;
	let projectAliases: Record<string, string> = {};
	let dreamModelAllowlist: readonly string[] = [];

	if (existsSync(configFile)) {
		try {
			const raw = JSON.parse(readFileSync(configFile, "utf8")) as Partial<{
				limits: Partial<ClueLimits>;
				projectWorkflows: Array<ProjectWorkflowRule & { intentSkipSlots?: string[]; briefSkipSlots?: string[] }>;
				readOnlyGuard: boolean;
				autoRecall: boolean;
				worktreeSuffixes: string[];
				workspaceRoots: string[];
				projectAliases: Record<string, string>;
				dreamModelAllowlist: string[];
			}>;
			if (raw.limits) {
				limits = { ...limits, ...raw.limits };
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
			if (Array.isArray(raw.dreamModelAllowlist)) {
				dreamModelAllowlist = raw.dreamModelAllowlist.map(s => String(s ?? "").trim().toLowerCase()).filter(Boolean);
			}
		} catch {
			// Fall back cleanly to defaults if user config JSON is malformed
		}
	}

	return {
		home,
		limits,
		projectWorkflows,
		readOnlyGuard,
		autoRecall,
		worktreeSuffixes,
		workspaceRoots,
		projectAliases,
		dreamModelAllowlist,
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

export function getReadOnlyGuardedFiles(paths: CluePaths): string[] {
	return TRUTH_FILENAMES.map(f => join(paths.home, f));
}

function ensureGitignore(path: string): void {
	const current = existsSync(path) ? readFileSync(path, "utf8") : "";
	const have = new Set(current.split(/\r?\n/).map(l => l.trim()));
	const missing = GITIGNORE_LINES.filter(l => !have.has(l));
	if (missing.length === 0) return;
	const prefix = current && !current.endsWith("\n") ? `${current}\n` : current;
	writeFileSync(path, `${prefix}${missing.join("\n")}\n`, "utf8");
}

function hasLegacyStore(paths: CluePaths): boolean {
	const l = paths.legacy;
	return (
		existsSync(l.dbPath) ||
		existsSync(l.profilePath) ||
		existsSync(l.projectsPath) ||
		existsSync(l.intentsPath) ||
		existsSync(l.pitfallsPath) ||
		existsSync(l.decisionsPath) ||
		existsSync(l.notesPath)
	);
}

export function ensureClueStorage(config: ClueConfig): CluePaths {
	const paths = getCluePaths(config.home);
	mkdirSync(config.home, { recursive: true });
	ensureGitignore(paths.gitignorePath);

	if (!existsSync(paths.memoriesPath) && hasLegacyStore(paths)) {
		migrateToUnifiedStore(paths, config.readOnlyGuard);
	}
	if (existsSync(paths.memoriesPath) && existsSync(paths.briefsPath) && existsSync(join(paths.home, ".git", "HEAD"))) return paths;

	return withMemoryLock(paths.lockPath, () => {
		if (!existsSync(paths.memoriesPath)) {
			writeFileSync(paths.memoriesPath, "", "utf8");
		}
		if (!existsSync(paths.briefsPath)) {
			writeFileSync(paths.briefsPath, "{}\n", "utf8");
		}
		if (!existsSync(join(paths.home, ".git", "HEAD"))) {
			ensureMemoryGit(paths.home);
			const baseline = commitMemoryGitStrict(paths.home, "chore: initialize memory store", [], {}, [".gitignore", ...TRUTH_FILENAMES]);
			if (!baseline.ok) {
				throw new Error(`无法初始化记忆库 Git 仓库（${paths.home}）：${baseline.error ?? "未知错误"}`);
			}
		}
		return paths;
	});
}
