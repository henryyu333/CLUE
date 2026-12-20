import { existsSync } from "node:fs";
import { homedir } from "node:os";
import type { CustomRecallSource } from "../core/config.ts";
import { withMemoryLock } from "../core/lock.ts";
import { tokenizeTextForIndex } from "../core/text.ts";
import { chunkMessageContent } from "./chunker.ts";
import { insertMessageWithChunks, openRecallDb, openRecallDbForRead } from "./db.ts";
import { getRecallParsers } from "./parsers.ts";
import { cleanMessageText, extractAgyUserText, makeAnchorExcerpt } from "./parsers/common.ts";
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

const STALE_AGY_ENVELOPE_RE = /<\/USER_REQUEST>\s*<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>/i;

function sanitizeArchivedAgySessions(
	db: ReturnType<typeof openRecallDb>,
	reindexedSessionIds: ReadonlySet<string>,
): void {
	const pollutedRows = db
		.query(
			`SELECT m.id, m.session_id, m.content
			 FROM messages m
			 JOIN sessions s ON s.id = m.session_id
			 WHERE s.harness = 'agy' AND m.role = 'user'
			   AND (m.content LIKE '%</USER_REQUEST>%' OR m.content LIKE '%<ADDITIONAL_METADATA>%' OR m.content LIKE '%<USER_SETTINGS_CHANGE>%')`,
		)
		.all() as Array<{ id: number; session_id: string; content: string }>;

	const targets = pollutedRows.filter(
		row => !reindexedSessionIds.has(row.session_id) && STALE_AGY_ENVELOPE_RE.test(row.content),
	);
	if (targets.length === 0) return;

	const updateMsg = db.query("UPDATE messages SET content = ? WHERE id = ?");
	const deleteChunks = db.query("DELETE FROM message_chunks WHERE message_id = ?");
	const insertChunk = db.query(
		`INSERT INTO message_chunks (message_id, session_id, chunk_idx, char_offset, content, search_tokens)
		 VALUES (?, ?, ?, ?, ?, ?)`,
	);
	const getSession = db.query("SELECT title FROM sessions WHERE id = ?");
	const getUserMsgs = db.query("SELECT content FROM messages WHERE session_id = ? AND role = 'user' ORDER BY seq ASC");
	const updateSession = db.query(
		"UPDATE sessions SET title = ?, first_user_msg = ?, last_user_msg = ?, title_search_tokens = ? WHERE id = ?",
	);

	const touchedSessions = new Set<string>();
	const run = db.transaction(() => {
		for (const row of targets) {
			const candidate = row.content.includes("<USER_REQUEST>")
				? extractAgyUserText(row.content)
				: extractAgyUserText(`<USER_REQUEST>\n${row.content}`);
			const cleaned = cleanMessageText(candidate);
			if (!cleaned || cleaned === row.content) continue;
			updateMsg.run(cleaned, row.id);
			deleteChunks.run(row.id);
			for (const ch of chunkMessageContent(cleaned)) {
				insertChunk.run(row.id, row.session_id, ch.chunkIdx, ch.charOffset, ch.content, ch.searchTokens);
			}
			touchedSessions.add(row.session_id);
		}
		for (const sessionId of touchedSessions) {
			const sess = getSession.get(sessionId) as { title: string } | null;
			const userMsgs = (getUserMsgs.all(sessionId) as Array<{ content: string }>).map(r => r.content);
			if (!sess || userMsgs.length === 0) continue;
			const first = makeAnchorExcerpt(userMsgs[0]!);
			const last = makeAnchorExcerpt(userMsgs[userMsgs.length - 1]!);
			const titlePolluted = /<\/?USER_REQUEST|<ADDITIONAL_METADATA|<USER_SETTINGS_CHANGE/i.test(sess.title);
			const nextTitle = titlePolluted ? userMsgs[0]!.replace(/\s+/g, " ").slice(0, 90) : sess.title;
			updateSession.run(nextTitle, first, last, tokenizeTextForIndex(nextTitle).tokenStream, sessionId);
		}
	});
	run();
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
				`INSERT INTO sessions (id, source_key, harness, project, cwd, title, first_user_msg, last_user_msg, source_path, started_at, updated_at, is_noise, msg_count, title_search_tokens)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT(id) DO UPDATE SET
				   project=excluded.project, cwd=excluded.cwd, title=excluded.title,
				   first_user_msg=excluded.first_user_msg, last_user_msg=excluded.last_user_msg,
				   started_at=excluded.started_at, updated_at=excluded.updated_at,
				   is_noise=excluded.is_noise, msg_count=excluded.msg_count,
				   source_key=excluded.source_key, source_path=excluded.source_path,
				   title_search_tokens=excluded.title_search_tokens`,
			);

			const reindexedSessionIds = new Set<string>();
			const writeSessionBatch = db.transaction((sessions: ParsedSession[]) => {
				const now = new Date().toISOString();
				for (const s of sessions) {
					reindexedSessionIds.add(s.id);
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
						tokenizeTextForIndex(s.title).tokenStream,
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

			if (options.rebuild && (!options.harness || options.harness === "agy")) {
				sanitizeArchivedAgySessions(db, reindexedSessionIds);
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
