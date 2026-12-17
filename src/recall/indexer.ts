import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { withMemoryLock } from "../core/lock.ts";
import { insertMessageWithChunks, openRecallDb, openRecallDbForRead } from "./db.ts";
import {
	discoverFileSources,
	loadHermesSessions,
	loadOpenCodeSessions,
	parseFileSession,
	type ParsedSession,
	type RecallHarness,
} from "./parsers.ts";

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

			const parseOpts = {
				worktreeSuffixes: options.worktreeSuffixes,
				workspaceRoots: options.workspaceRoots,
				projectAliases: options.projectAliases,
				projectCache: new Map<string, string>(),
				homeDir,
			};

			// 1) File-based harnesses: AGY, Claude Code, Codex, OMP, pi
			const discovered = discoverFileSources(homeDir, options.harness);
			const pendingBatch: ParsedSession[] = [];
			const now = new Date().toISOString();

			for (const f of discovered) {
				scannedFiles++;
				const existing = getSource.get(f.sourceKey) as { mtime_ms: number; size_bytes: number } | null;
				if (existing && existing.mtime_ms === f.mtimeMs && existing.size_bytes === f.sizeBytes) {
					skippedUnchanged++;
					continue;
				}
				const parsed = parseFileSession(f, parseOpts);
				if (!parsed) {
					if (f.sizeBytes > 0) {
						upsertSource.run(f.sourceKey, f.harness, f.path, f.mtimeMs, f.sizeBytes, now);
					}
					continue;
				}
				pendingBatch.push(parsed);
				if (pendingBatch.length >= 25) {
					writeSessionBatch(pendingBatch);
					pendingBatch.length = 0;
				}
			}
			if (pendingBatch.length > 0) {
				writeSessionBatch(pendingBatch);
				pendingBatch.length = 0;
			}

			// 2) SQLite-backed harnesses: true per-session incremental sync for OpenCode & Hermes (WAL-aware)
			const getExistingUpdatedMap = (harness: RecallHarness): Map<string, string> => {
				const rows = db
					.query("SELECT id, updated_at FROM sessions WHERE harness = ?")
					.all(harness) as Array<{ id: string; updated_at: string }>;
				const map = new Map<string, string>();
				for (const r of rows) map.set(r.id, r.updated_at);
				return map;
			};

			const syncDbSource = (
				dbKey: string,
				harness: RecallHarness,
				loader: (existing: Map<string, string>) => {
					dbPath: string;
					mtimeMs: number;
					sizeBytes: number;
					sessions: ParsedSession[];
					skippedSessions: number;
				} | null,
			) => {
				if (options.harness && options.harness !== harness) return;
				const existing = getSource.get(dbKey) as { mtime_ms: number; size_bytes: number } | null;
				const existingMap = options.rebuild ? new Map<string, string>() : getExistingUpdatedMap(harness);
				let loaded: ReturnType<typeof loader>;
				try {
					loaded = loader(existingMap);
				} catch (err: unknown) {
					warnings.push(`${harness}: ${err instanceof Error ? err.message : String(err)}`);
					return;
				}
				if (!loaded) return;
				scannedFiles++;
				if (existing && existing.mtime_ms === loaded.mtimeMs && existing.size_bytes === loaded.sizeBytes) {
					skippedUnchanged++;
					return;
				}
				if (loaded.sessions.length > 0) {
					writeSessionBatch(loaded.sessions);
				}
				skippedUnchanged += loaded.skippedSessions;
				upsertSource.run(dbKey, harness, loaded.dbPath, loaded.mtimeMs, loaded.sizeBytes, new Date().toISOString());
			};

			syncDbSource("db:opencode", "opencode", map => loadOpenCodeSessions(homeDir, map, parseOpts));
			syncDbSource("db:hermes", "hermes", map => loadHermesSessions(homeDir, map, parseOpts));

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
		});
	} catch {
		// A busy or locked index just means stale anchors this time.
	}
}
