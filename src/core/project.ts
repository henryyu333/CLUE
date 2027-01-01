import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
	DEFAULT_WORKSPACE_ROOTS,
	DEFAULT_WORKTREE_SUFFIXES,
	type BriefSlot,
	type ClueConfig,
	type ProjectWorkflowRule,
} from "./config.ts";

const HARNESS_INTERNAL_SUBDIRS = [
	".gemini",
	".claude",
	".codex",
	".hermes",
	".omp",
	".pi",
	".cursor",
	".qwen",
	".workbuddy-ai",
	".codebuddy",
	".kimi-code",
	".kimi",
	".minimax",
	join(".codeium", "windsurf"),
	join(".config", "opencode"),
	join(".config", "zed"),
	join(".config", "goose"),
	".agents",
	join(".local", "share", "clue"),
] as const;

export function isWindowsDrivePath(p: string): boolean {
	return /^[a-zA-Z]:[/\\]/.test(p);
}

export function normalizePathForCompare(p: string, caseInsensitive = process.platform === "win32"): string {
	const slash = p.replaceAll("\\", "/").replace(/\/+$/, "");
	const clean = /^[a-zA-Z]:$/.test(slash) ? `${slash}/` : slash || "/";
	const fold = caseInsensitive || /^[a-zA-Z]:\//.test(clean);
	return fold ? clean.toLowerCase() : clean;
}

export function isSameOrSubPath(candidate: string, base: string, caseInsensitive = process.platform === "win32"): boolean {
	const c = normalizePathForCompare(candidate, caseInsensitive);
	const b = normalizePathForCompare(base, caseInsensitive);
	if (c === b) return true;
	const prefix = b.endsWith("/") ? b : `${b}/`;
	return c.startsWith(prefix);
}

function resolveMaybeWindows(p: string): string {
	if (isWindowsDrivePath(p) && process.platform !== "win32") {
		return p.replaceAll("\\", "/").replace(/\/+$/, "") || p;
	}
	return resolve(p);
}

function joinMaybeWindows(base: string, rel: string): string {
	if (isWindowsDrivePath(base) && process.platform !== "win32") {
		const cleanBase = base.replaceAll("\\", "/").replace(/\/+$/, "");
		const cleanRel = rel.replaceAll("\\", "/").replace(/^\/+/, "");
		return `${cleanBase}/${cleanRel}`;
	}
	return join(base, rel);
}

/**
 * Returns true when `cwd` sits inside an AI harness's internal config/plugin directory
 * (e.g. `~/.gemini/config/plugins/clue`) rather than a user project workspace.
 */
export function isHarnessInternalDir(cwd: string, homeDir = homedir()): boolean {
	const home = resolveMaybeWindows(homeDir);
	const resolvedCwd = resolveMaybeWindows(cwd);
	for (const rel of HARNESS_INTERNAL_SUBDIRS) {
		const base = joinMaybeWindows(home, rel);
		if (isSameOrSubPath(resolvedCwd, base)) {
			return true;
		}
	}
	return false;
}

export function stripWorktreeSuffix(name: string, worktreeSuffixes: readonly string[] = DEFAULT_WORKTREE_SUFFIXES): string {
	const lower = name.trim().toLowerCase();
	if (!lower || worktreeSuffixes.length === 0) return lower;
	const escaped = worktreeSuffixes.map(s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
	const re = new RegExp(`^([a-z0-9_][a-z0-9_-]*)-(?:${escaped})[0-9]*$`);
	const m = lower.match(re);
	return m ? m[1]! : lower;
}

/**
 * For non-git directories nested under a non-workspace folder inside `$HOME` (e.g. `~/AIProjects/test`
 * vs `~/workspace/TEST`), qualify with the parent folder name so unrelated same-name folders stay separate.
 */
export function disambiguateNonGitProjectKey(
	resolvedCwd: string,
	rawKey: string,
	home: string,
	rootNames: ReadonlySet<string>,
): string {
	const normCwd = normalizePathForCompare(resolvedCwd);
	const normHome = normalizePathForCompare(home);
	const parent = isWindowsDrivePath(resolvedCwd) && process.platform !== "win32"
		? resolvedCwd.replaceAll("\\", "/").replace(/\/+$/, "").replace(/\/[^/]+$/, "")
		: dirname(resolvedCwd);
	const normParent = normalizePathForCompare(parent);
	if (normParent === normHome || normParent === normCwd) return rawKey;
	if (!isSameOrSubPath(parent, home)) return rawKey;
	const parentBase = basename(parent.replaceAll("\\", "/")).trim().toLowerCase();
	if (!parentBase || rootNames.has(parentBase) || parentBase.startsWith(".")) return rawKey;
	return `${parentBase}/${rawKey}`;
}

export interface GitRemoteIdentity {
	/** Normalized host/owner/repo key (e.g. "github.com/alice/clue"). */
	remoteKey: string;
	/** Lowercase repository name (e.g. "clue"), used as the compact project key. */
	repoName: string;
}

/**
 * Parse a git remote URL (https, ssh, git@host:owner/repo.git) into a normalized identity.
 */
export function parseGitRemoteUrl(rawUrl: string): GitRemoteIdentity | null {
	const trimmed = rawUrl.trim().replace(/\/+$/, "");
	if (!trimmed) return null;
	let host = "";
	let pathPart = "";

	const scpMatch = trimmed.match(/^(?:[^@]+@)?([^:/]+):(.+)$/);
	if (scpMatch && !trimmed.includes("://")) {
		host = scpMatch[1]!.toLowerCase();
		pathPart = scpMatch[2]!;
	} else {
		try {
			const parsed = new URL(trimmed);
			host = parsed.hostname.toLowerCase();
			pathPart = parsed.pathname.replace(/^\/+/, "");
		} catch {
			return null;
		}
	}

	const cleanPath = pathPart.replace(/\.git$/i, "").replace(/^\/+|\/+$/g, "");
	if (!host || !cleanPath) return null;
	const segments = cleanPath.split("/").filter(Boolean);
	const repoName = segments[segments.length - 1]?.trim().toLowerCase() ?? "";
	if (!repoName) return null;
	return {
		remoteKey: `${host}/${segments.map(s => s.toLowerCase()).join("/")}`,
		repoName,
	};
}

export interface ProjectIdentity {
	projectKey: string | null;
	remoteKey: string | null;
}

/**
 * Resolve both the compact project key and optional git remote identity from cwd.
 * Uses the `origin` remote repository name when available so separate clones and worktrees
 * of the same repo share memory; falls back to primary git worktree root name, then directory name.
 */
export function resolveProjectIdentity(
	cwd: string,
	workspaceRoots: readonly string[] = DEFAULT_WORKSPACE_ROOTS,
	projectAliases: Readonly<Record<string, string>> = {},
	worktreeSuffixes: readonly string[] = DEFAULT_WORKTREE_SUFFIXES,
	homeDir = homedir(),
): ProjectIdentity {
	const home = resolveMaybeWindows(homeDir);
	const resolvedCwd = resolveMaybeWindows(cwd);
	const rootNames = new Set(workspaceRoots.map(r => r.toLowerCase()));
	const normCwd = normalizePathForCompare(resolvedCwd);
	if (normCwd === normalizePathForCompare(home)) return { projectKey: null, remoteKey: null };
	for (const r of rootNames) {
		if (normCwd === normalizePathForCompare(joinMaybeWindows(home, r))) return { projectKey: null, remoteKey: null };
	}
	if (isHarnessInternalDir(resolvedCwd, home) && !existsSync(join(resolvedCwd, ".git"))) {
		return { projectKey: null, remoteKey: null };
	}

	let remoteKey: string | null = null;
	try {
		const remoteUrl = execFileSync("git", ["-C", resolvedCwd, "remote", "get-url", "origin"], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		const parsed = parseGitRemoteUrl(remoteUrl);
		if (parsed) {
			remoteKey = parsed.remoteKey;
			const aliased = projectAliases[remoteKey];
			if (aliased) return { projectKey: aliased, remoteKey };
			if (!rootNames.has(parsed.repoName)) {
				return { projectKey: parsed.repoName, remoteKey };
			}
		}
	} catch {
		// No git repo or no `origin` remote
	}

	try {
		const commonDir = execFileSync("git", ["-C", resolvedCwd, "rev-parse", "--path-format=absolute", "--git-common-dir"], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		if (commonDir) {
			const primaryRoot = basename(commonDir) === ".git" ? dirname(commonDir) : dirname(dirname(commonDir));
			const name = basename(primaryRoot).trim().toLowerCase();
			if (name && !rootNames.has(name)) return { projectKey: name, remoteKey };
		}
	} catch {
		// Fall back to directory name normalization outside git
	}

	const origBase = basename(resolvedCwd).trim();
	const rawBase = origBase.toLowerCase();
	if (!rawBase || rootNames.has(rawBase)) return { projectKey: null, remoteKey };

	const stripped = stripWorktreeSuffix(rawBase, worktreeSuffixes);
	if (stripped !== rawBase && !rootNames.has(stripped)) {
		return { projectKey: disambiguateNonGitProjectKey(resolvedCwd, stripped, home, rootNames), remoteKey };
	}

	// Walk hyphens right-to-left so `demo-app-feature` matches sibling `demo-app` before `demo`.
	let dashIdx = rawBase.lastIndexOf("-");
	while (dashIdx > 0) {
		const prefix = rawBase.slice(0, dashIdx);
		const sibling = join(dirname(resolvedCwd), prefix);
		const siblingOrig = join(dirname(resolvedCwd), origBase.slice(0, dashIdx));
		if (existsSync(sibling) || existsSync(siblingOrig)) {
			return { projectKey: disambiguateNonGitProjectKey(resolvedCwd, prefix, home, rootNames), remoteKey };
		}
		dashIdx = rawBase.lastIndexOf("-", dashIdx - 1);
	}
	return { projectKey: disambiguateNonGitProjectKey(resolvedCwd, rawBase, home, rootNames), remoteKey };
}

/**
 * Resolve a stable lowercase project key from cwd.
 * Collapses separate clones and git worktrees back to the same repository key.
 */
export function resolveProjectKey(
	cwd: string,
	workspaceRoots: readonly string[] = DEFAULT_WORKSPACE_ROOTS,
	projectAliases: Readonly<Record<string, string>> = {},
	worktreeSuffixes: readonly string[] = DEFAULT_WORKTREE_SUFFIXES,
	homeDir = homedir(),
): string | null {
	return resolveProjectIdentity(cwd, workspaceRoots, projectAliases, worktreeSuffixes, homeDir).projectKey;
}

/**
 * Find the primary repository of a removed hyphenated worktree directory using only the filesystem.
 * Walks up through missing directories, trying hyphen-truncated sibling names (longest first) that hold `.git`.
 */
export function findRemovedWorktreeRepo(
	dir: string,
	workspaceRoots: readonly string[] = DEFAULT_WORKSPACE_ROOTS,
	homeDir = homedir(),
): string | null {
	const resolved = resolveMaybeWindows(dir);
	if (existsSync(resolved)) return null;
	const home = resolveMaybeWindows(homeDir);
	const normHome = normalizePathForCompare(home);
	const rootNames = new Set(workspaceRoots.map(r => r.toLowerCase()));
	let current = resolved;
	for (;;) {
		if (existsSync(current)) return null;
		const parent = dirname(current);
		if (parent === current) return null;
		const name = basename(current);
		let dash = name.lastIndexOf("-");
		while (dash > 0 && dash < name.length - 1) {
			const prefixOrig = name.slice(0, dash);
			const tried = new Set<string>([prefixOrig, prefixOrig.toLowerCase()]);
			for (const candidateName of tried) {
				const candidate = join(parent, candidateName);
				if (!existsSync(join(candidate, ".git"))) continue;
				if (normalizePathForCompare(candidate) === normHome) continue;
				if (rootNames.has(basename(candidate).toLowerCase())) continue;
				return candidate;
			}
			dash = name.lastIndexOf("-", dash - 1);
		}
		current = parent;
	}
}

/**
 * Detect a relative marker file (e.g. "docs/STATUS.md") in cwd or its primary git worktree root.
 * Returns { file, dir } if found, otherwise null.
 */
export function detectProjectFile(cwd: string, relativeFile: string): { file: string; dir: string } | null {
	const rel = relativeFile.trim().replace(/^\/+/, "");
	if (!rel) return null;
	const resolvedCwd = resolve(cwd);
	const direct = join(resolvedCwd, rel);
	if (existsSync(direct)) {
		return { file: direct, dir: dirname(direct) };
	}
	try {
		const commonDir = execFileSync("git", ["-C", resolvedCwd, "rev-parse", "--path-format=absolute", "--git-common-dir"], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		if (commonDir && basename(commonDir) === ".git") {
			const primaryFile = join(dirname(commonDir), rel);
			if (existsSync(primaryFile)) {
				return { file: primaryFile, dir: dirname(primaryFile) };
			}
		}
	} catch {
		// ignore
	}
	return null;
}

export interface MatchedWorkflow {
	wf: ProjectWorkflowRule;
	hit: { file: string; dir: string };
}

export function matchProjectWorkflows(config: ClueConfig, cwd: string): MatchedWorkflow[] {
	const out: MatchedWorkflow[] = [];
	for (const wf of config.projectWorkflows) {
		const hit = detectProjectFile(cwd, wf.detectFile);
		if (hit) out.push({ wf, hit });
	}
	return out;
}

/** Brief slots owned by a matching project workflow (e.g. a handoff file keeps the current checkpoint). */
export function skippedBriefSlots(config: ClueConfig, cwd: string): BriefSlot[] {
	return [...new Set(matchProjectWorkflows(config, cwd).flatMap(m => m.wf.briefSkipSlots ?? []))];
}
