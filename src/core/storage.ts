import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { GITIGNORE_LINES, getCluePaths, isWorkerRole, type ClueConfig, type CluePaths } from "./config.ts";
import { commitMemoryGitStrict, ensureMemoryGit, TRUTH_FILENAMES } from "./git.ts";
import { t } from "./i18n.ts";
import { atomicWriteFileSync, withMemoryLock } from "./lock.ts";
import { migrateToUnifiedStore } from "./migrate.ts";

export function getReadOnlyGuardedFiles(paths: CluePaths): string[] {
	return TRUTH_FILENAMES.map(f => join(paths.home, f));
}

function ensureGitignoreLocked(path: string): void {
	const current = existsSync(path) ? readFileSync(path, "utf8") : "";
	const have = new Set(current.split(/\r?\n/).map(l => l.trim()));
	const missing = GITIGNORE_LINES.filter(l => !have.has(l));
	if (missing.length === 0) return;
	const prefix = current && !current.endsWith("\n") ? `${current}\n` : current;
	atomicWriteFileSync(path, `${prefix}${missing.join("\n")}\n`);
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

function needsGitignoreUpdate(path: string): boolean {
	if (!existsSync(path)) return true;
	const current = readFileSync(path, "utf8");
	const have = new Set(current.split(/\r?\n/).map(l => l.trim()));
	return GITIGNORE_LINES.some(l => !have.has(l));
}

export function ensureClueStorage(config: ClueConfig): CluePaths {
	const paths = getCluePaths(config.home);
	// A worker must not initialize truth files or auto-migrate an older store, even on reads.
	if (isWorkerRole()) {
		if (!existsSync(paths.memoriesPath) || !existsSync(paths.briefsPath)) {
			throw new Error(
				t(
					"只读执行窗格不能初始化或迁移记忆库，请先在主会话完成初始化。",
					"Read-only workers cannot initialize or migrate the memory store; finish initialization in the main session first.",
				),
			);
		}
		return paths;
	}
	mkdirSync(config.home, { recursive: true });

	if (!existsSync(paths.memoriesPath) && hasLegacyStore(paths)) {
		withMemoryLock(paths.lockPath, () => {
			ensureGitignoreLocked(paths.gitignorePath);
		});
		migrateToUnifiedStore(paths, config.readOnlyGuard);
	}

	const ready =
		existsSync(paths.memoriesPath) &&
		existsSync(paths.briefsPath) &&
		existsSync(join(paths.home, ".git", "HEAD")) &&
		!needsGitignoreUpdate(paths.gitignorePath);
	if (ready) return paths;

	return withMemoryLock(paths.lockPath, () => {
		ensureGitignoreLocked(paths.gitignorePath);
		if (!existsSync(paths.memoriesPath)) {
			atomicWriteFileSync(paths.memoriesPath, "", { readOnly: config.readOnlyGuard });
		}
		if (!existsSync(paths.briefsPath)) {
			atomicWriteFileSync(paths.briefsPath, "{}\n", { readOnly: config.readOnlyGuard });
		}
		if (!existsSync(join(paths.home, ".git", "HEAD"))) {
			ensureMemoryGit(paths.home);
			const baseline = commitMemoryGitStrict(
				paths.home,
				"chore: initialize memory store",
				[],
				{},
				[".gitignore", ...TRUTH_FILENAMES],
			);
			if (!baseline.ok) {
				throw new Error(
					t(
						`无法初始化记忆库 Git 仓库（${paths.home}）：${baseline.error ?? t("未知错误", "unknown error")}`,
						`Could not initialize the memory store Git repository (${paths.home}): ${baseline.error ?? t("未知错误", "unknown error")}`,
					),
				);
			}
		}
		return paths;
	});
}
