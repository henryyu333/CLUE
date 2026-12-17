import { existsSync } from "node:fs";
import { homedir } from "node:os";
import type { CustomRecallSource } from "../core/config.ts";
import { withMemoryLock } from "../core/lock.ts";
import { insertMessageWithChunks, openRecallDb, openRecallDbForRead } from "./db.ts";
import { getRecallParsers } from "./parsers.ts";
import type { ParsedSession, ProjectDerivationOptions, RecallHarness, SourceUnit } from "./parsers.ts";

export interface IndexSummary {
	scannedFiles: number;
	indexedSessions: number;
	skippedUnchanged: number;
	indexedMessages: number;
	byHarness: Record<string, { sessions: number; messages: number }>;
	warnings: string[];
	elapsedMs: number;
}

export function indexRecallSessions(
	dbPath: string,
	options: {
		harness?: RecallHarness;
		rebuild?: boolean;
		homeDir?: string;
		lockPath?: string;
		worktreeSuffixes?: readonly string[];
		workspaceRoots?: readonly string[];
		projectAliases?: Readonly<Record<string, string>>;
		customSources?: readonly CustomRecallSource[];
	} = {},
): IndexSummary {
	const lockPath = options.lockPath ?? `${dbPath}.lock`;
	return withMemoryLock(lockPath, () => {
		const started = Date.now();
		const homeDir = options.homeDir ?? homedir();
		const db = openRecallDb(dbPath);
		if (options.rebuild) {
			// Force a full re-parse while keeping every session row: harnesses delete old transcripts,
			// so this index can be the last surviving copy of a conversation.
			if (options.harness) db.query("DELETE FROM index_sources WHERE harness = ?").run(options.harness);
			else db.exec("DELETE FROM index_sources");
		}
		let scannedFiles = 0;
		let indexedSessions = 0;
		let skippedUnchanged = 0;
		let indexedMessages = 0;
		const warnings: string[] = [];

		try {
			const getSource = db.query("SELECT mtime_ms, size_bytes FROM index_sources WHERE source_key = ?");
			const upsertSource = db.query(
				`INSERT INTO index_sources (source_key, harness, path, mtime_ms, size_bytes, indexed_at)
				 VALUES (?, ?, ?, ?, ?, ?)
				 ON CONFLICT(source_key) DO UPDATE SET mtime_ms=excluded.mtime_ms, size_bytes=excluded.size_bytes, indexed_at=excluded.indexed_at`,
			);
			const deleteOldMsgs = db.query("DELETE FROM messages WHERE session_id = ?");
			const upsertSession = db.query(
				`INSERT INTO sessions (id, source_key, harness, project, cwd, title, first_user_msg, last_user_msg, source_path, started_at, updated_at, is_noise, msg_count)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT(id) DO UPDATE SET
				   project=excluded.project, cwd=excluded.cwd, title=excluded.title,
				   first_user_msg=excluded.first_user_msg, last_user_msg=excluded.last_user_msg,
				   started_at=excluded.started_at, updated_at=excluded.updated_at,
				   is_noise=excluded.is_noise, msg_count=excluded.msg_count,
				   source_key=excluded.source_key, source_path=excluded.source_path`,
			);

			const writeSessionBatch = db.transaction((sessions: ParsedSession[]) => {
				const now = new Date().toISOString();
				for (const s of sessions) {
					// ON DELETE CASCADE + chunks_ad trigger clean up chunks & FTS rows automatically.
					deleteOldMsgs.run(s.id);
					upsertSession.run(
						s.id,
						s.sourceKey,
						s.harness,
						s.project,
						s.cwd,
						s.title,
						s.firstUserMsg,
						s.lastUserMsg,
						s.sourcePath,
						s.startedAt,
						s.updatedAt,
						s.isNoise ? 1 : 0,
						s.messages.length,
					);
					for (const m of s.messages) {
						insertMessageWithChunks(db, s.id, m.seq, m.role, m.ts, m.content);
					}
					upsertSource.run(s.sourceKey, s.harness, s.sourcePath, s.mtimeMs, s.sizeBytes, now);
					indexedSessions++;
					indexedMessages += s.messages.length;
				}
			});

			const parseOpts: ProjectDerivationOptions = {
				worktreeSuffixes: options.worktreeSuffixes,
				workspaceRoots: options.workspaceRoots,
				projectAliases: options.projectAliases,
				projectCache: new Map<string, string>(),
				homeDir,
			};

			const existingUpdatedCache = new Map<string, Map<string, string>>();
			const getExistingUpdatedMap = (harness: RecallHarness): Map<string, string> => {
				const cached = existingUpdatedCache.get(harness);
				if (cached) return cached;
				const map = new Map<string, string>();
				if (!options.rebuild) {
					const rows = db
						.query("SELECT id, updated_at FROM sessions WHERE harness = ?")
						.all(harness) as Array<{ id: string; updated_at: string }>;
					for (const row of rows) map.set(row.id, row.updated_at);
				}
				existingUpdatedCache.set(harness, map);
				return map;
			};

			const parsers = getRecallParsers(options.customSources).filter(
				parser => !options.harness || parser.name === options.harness,
			);
			for (const parser of parsers) {
				let units: SourceUnit[] = [];
				try {
					units = parser.discover(homeDir, parseOpts);
				} catch (err: unknown) {
					warnings.push(`${parser.name}: ${err instanceof Error ? err.message : String(err)}`);
					continue;
				}
				for (const unit of units) {
					if (options.harness && unit.harness !== options.harness) continue;
					scannedFiles++;
					const existing = getSource.get(unit.sourceKey) as { mtime_ms: number; size_bytes: number } | null;
					if (existing && existing.mtime_ms === unit.mtimeMs && existing.size_bytes === unit.sizeBytes) {
						skippedUnchanged++;
						continue;
					}
					let parsed: { sessions: ParsedSession[]; skippedSessions: number };
					try {
						parsed = parser.parseUnit(unit, getExistingUpdatedMap(unit.harness), parseOpts);
					} catch (err: unknown) {
						warnings.push(`${unit.harness}: ${err instanceof Error ? err.message : String(err)}`);
						continue;
					}
					if (parsed.sessions.length > 0) writeSessionBatch(parsed.sessions);
					skippedUnchanged += parsed.skippedSessions;
					upsertSource.run(unit.sourceKey, unit.harness, unit.path, unit.mtimeMs, unit.sizeBytes, new Date().toISOString());
				}
			}

			const statsRows = db
				.query("SELECT harness, COUNT(*) as sessions, COALESCE(SUM(msg_count), 0) as messages FROM sessions GROUP BY harness")
				.all() as Array<{ harness: string; sessions: number; messages: number }>;
			const byHarness: Record<string, { sessions: number; messages: number }> = {};
			for (const r of statsRows) {
				byHarness[r.harness] = { sessions: r.sessions, messages: r.messages };
			}

			return {
				scannedFiles,
				indexedSessions,
				skippedUnchanged,
				indexedMessages,
				byHarness,
				warnings,
				elapsedMs: Date.now() - started,
			};
		} finally {
			db.close();
		}
	});
}

/**
 * Incremental refresh helper. Checks staleness via a fast read-only open before taking any write lock.
 */
export function refreshRecallIfStale(
	dbPath: string,
	options: {
		lockPath: string;
		worktreeSuffixes?: readonly string[];
		workspaceRoots?: readonly string[];
		projectAliases?: Readonly<Record<string, string>>;
		customSources?: readonly CustomRecallSource[];
		maxAgeMs?: number;
	},
): void {
	if (!existsSync(dbPath)) return;
	try {
		const db = openRecallDbForRead(dbPath);
		if (!db) return;
		let last = "";
		try {
			last = (db.query("SELECT MAX(indexed_at) AS t FROM index_sources").get() as { t: string | null } | null)?.t ?? "";
		} finally {
			db.close();
		}
		if (last && Date.now() - Date.parse(last) < (options.maxAgeMs ?? 5 * 60 * 1000)) return;
		indexRecallSessions(dbPath, {
			lockPath: options.lockPath,
			worktreeSuffixes: options.worktreeSuffixes,
			workspaceRoots: options.workspaceRoots,
			projectAliases: options.projectAliases,
			customSources: options.customSources,
		});
	} catch {
		// A busy or locked index just means stale anchors this time.
	}
}
