import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { DEFAULT_WORKSPACE_ROOTS, type BriefSlot, type ClueConfig, type ProjectWorkflowRule } from "./config.ts";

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
): ProjectIdentity {
	const home = resolve(homedir());
	const resolvedCwd = resolve(cwd);
	const rootNames = new Set(workspaceRoots.map(r => r.toLowerCase()));
	if (resolvedCwd === home) return { projectKey: null, remoteKey: null };
	for (const r of rootNames) {
		if (resolvedCwd === join(home, r)) return { projectKey: null, remoteKey: null };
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

	const rawBase = basename(resolvedCwd).trim().toLowerCase();
	if (!rawBase || rootNames.has(rawBase)) return { projectKey: null, remoteKey };
	const dashIdx = rawBase.indexOf("-");
	if (dashIdx > 0) {
		const prefix = rawBase.slice(0, dashIdx);
		const sibling = join(dirname(resolvedCwd), prefix);
		const siblingOrig = join(dirname(resolvedCwd), basename(resolvedCwd).slice(0, dashIdx));
		if (existsSync(sibling) || existsSync(siblingOrig)) {
			return { projectKey: prefix, remoteKey };
		}
	}
	return { projectKey: rawBase, remoteKey };
}

/**
 * Resolve a stable lowercase project key from cwd.
 * Collapses separate clones and git worktrees back to the same repository key.
 */
export function resolveProjectKey(
	cwd: string,
	workspaceRoots: readonly string[] = DEFAULT_WORKSPACE_ROOTS,
	projectAliases: Readonly<Record<string, string>> = {},
): string | null {
	return resolveProjectIdentity(cwd, workspaceRoots, projectAliases).projectKey;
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
