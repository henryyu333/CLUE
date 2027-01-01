import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import type { ClueConfig, CluePaths, CustomRecallSource } from "../core/config.ts";
import { t } from "../core/i18n.ts";
import { withMemoryLock } from "../core/lock.ts";
import { findRemovedWorktreeRepo } from "../core/project.ts";
import { tokenizeTextForIndex } from "../core/text.ts";
import { zstdDecompressSync } from "../core/zstd.ts";
import { chunkMessageContent } from "./chunker.ts";
import {
	appendCommitRecords,
	appendToolEvents,
	insertMessageWithChunks,
	NewerRecallSchemaError,
	openRecallDb,
	openRecallDbForRead,
	replaceCommitRecords,
	replaceToolEvents,
	stampSourceKey,
} from "./db.ts";
import { COMMIT_RULES, type CommitRow } from "./commits.ts";
import { getRecallParsers } from "./parsers.ts";
import { cleanMessageText, deriveProjectFromPath, extractAgyUserText, makeAnchorExcerpt } from "./parsers/common.ts";
import type { TranscriptTail } from "./parsers/pi-transcript.ts";
import type { HarnessLogParser, ParsedSession, ProjectDerivationOptions, RecallHarness, SourceUnit } from "./parsers.ts";
import { createToolReader, SQL_HARNESSES, TOOL_HARNESSES, type ToolRecordBatch } from "./tool-records.ts";

/** Cheap pre-check before fully parsing an unchanged log during commit backfill. */
function fileContainsCommitWord(path: string): boolean {
	const raw = readFileSync(path);
	const text = (path.endsWith(".zst") ? Buffer.from(zstdDecompressSync(raw)) : raw).toString("latin1");
	return /\bcommit\b/.test(text);
}

/** Whether an old project key could have come from the hyphenated name of a missing directory above `cwd`. */
function oldProjectLooksLikeDirectoryName(cwd: string, project: string): boolean {
	const slash = project.lastIndexOf("/");
	const oldBase = (slash >= 0 ? project.slice(slash + 1) : project).toLowerCase();
	const oldParent = slash >= 0 ? project.slice(0, slash).toLowerCase() : null;
	if (!oldBase) return false;
	let current = resolve(cwd);
	for (;;) {
		if (existsSync(current)) return false;
		const parent = dirname(current);
		if (parent === current) return false;
		const dirName = basename(current).toLowerCase();
		if (dirName.startsWith(`${oldBase}-`) && dirName.length > oldBase.length + 1) {
			if (oldParent === null || oldParent === basename(parent).toLowerCase()) return true;
		}
		current = parent;
	}
}

export interface IndexSummary {
	scannedFiles: number;
	indexedSessions: number;
	skippedUnchanged: number;
	indexedMessages: number;
	byHarness: Record<string, { sessions: number; messages: number }>;
	warnings: string[];
	elapsedMs: number;
}

/**
 * Rewriting sessions leaves dead full-text segments behind. Merging them during a bulk pass lets later writes
 * reuse the space. Never VACUUM this file: it may renumber `sessions` rowids, which `sessions_fts` refers to.
 */
const COMPACT_EVERY_SESSIONS = 1000;

/** Index settings that come from the user's configuration. */
export function recallIndexOptions(config: ClueConfig, paths: CluePaths) {
	return {
		lockPath: paths.recallLockPath,
		worktreeSuffixes: config.worktreeSuffixes,
		workspaceRoots: config.workspaceRoots,
		projectAliases: config.projectAliases,
		customSources: config.recall.customSources,
	};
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
		/** Check transcripts indexed before the side tables for withdrawn messages and commits. Reads each source once. */
		backfill?: boolean;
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
		let db: ReturnType<typeof openRecallDb>;
		try {
			db = openRecallDb(dbPath);
		} catch (error) {
			if (!(error instanceof NewerRecallSchemaError)) throw error;
			return {
				scannedFiles: 0, indexedSessions: 0, skippedUnchanged: 0, indexedMessages: 0,
				byHarness: {}, warnings: [error.message], elapsedMs: Date.now() - started,
			};
		}
		const tools = createToolReader();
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
			const firstAgyPass = db.query("SELECT 1 FROM index_sources WHERE harness = 'agy' LIMIT 1").get() === null;
			interface SourceStat { mtimeMs: number; sizeBytes: number }
			const sources = new Map<string, SourceStat>();
			for (const row of db.query<{ k: string; m: number; s: number }>("SELECT source_key AS k, mtime_ms AS m, size_bytes AS s FROM index_sources").all()) {
				sources.set(row.k, { mtimeMs: row.m, sizeBytes: row.s });
			}
			const upsertSource = db.query(
				`INSERT INTO index_sources (source_key, harness, path, mtime_ms, size_bytes, indexed_at)
				 VALUES (?, ?, ?, ?, ?, ?)
				 ON CONFLICT(source_key) DO UPDATE SET mtime_ms=excluded.mtime_ms, size_bytes=excluded.size_bytes, indexed_at=excluded.indexed_at`,
			);
			const markSource = (key: string, harness: string, path: string, mtimeMs: number, sizeBytes: number) => {
				upsertSource.run(key, harness, path, mtimeMs, sizeBytes, new Date().toISOString());
				sources.set(key, { mtimeMs, sizeBytes });
			};
			const getTail = db.query<{ session_id: string; mtime_ms: number; size_bytes: number; had_error: number; tail: string; msg_count: number }>(
				`SELECT t.session_id, t.mtime_ms, t.size_bytes, t.had_error, t.tail, s.msg_count
				 FROM transcript_tails t JOIN sessions s ON s.id = t.session_id AND s.source_key = t.source_key
				 WHERE t.source_key = ?`,
			);
			const saveTail = db.query(
				`INSERT INTO transcript_tails (source_key, session_id, mtime_ms, size_bytes, had_error, tail) VALUES (?, ?, ?, ?, ?, ?)
				 ON CONFLICT(source_key) DO UPDATE SET session_id=excluded.session_id, mtime_ms=excluded.mtime_ms,
				   size_bytes=excluded.size_bytes, had_error=excluded.had_error, tail=excluded.tail`,
			);
			const deleteTail = db.query("DELETE FROM transcript_tails WHERE source_key = ?");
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
			const writeSession = (s: ParsedSession, msgCount: number) =>
				upsertSession.run(
					s.id,
					stampSourceKey(s.sourceKey),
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
					msgCount,
					tokenizeTextForIndex(s.title).tokenStream,
				);
			/** Shared by full and resumed writes: store the messages, the source state and where to continue. */
			const finishSession = (s: ParsedSession, hadError: boolean | null) => {
				for (const m of s.messages) insertMessageWithChunks(db, s.id, m.seq, m.role, m.ts, m.content, m.withdrawn);
				const sourceKey = stampSourceKey(s.sourceKey);
				markSource(sourceKey, s.harness, s.sourcePath, s.mtimeMs, s.sizeBytes);
				if (s.tail && hadError !== null) {
					saveTail.run(sourceKey, s.id, s.mtimeMs, s.sizeBytes, hadError ? 1 : 0, JSON.stringify(s.tail));
				} else {
					deleteTail.run(sourceKey);
				}
				indexedSessions++;
				indexedMessages += s.messages.length;
			};
			const writeSessionBatch = db.transaction((sessions: ParsedSession[], records: ReadonlyMap<string, ToolRecordBatch | null>) => {
				for (const s of sessions) {
					reindexedSessionIds.add(s.id);
					// ON DELETE CASCADE + chunks_ad trigger clean up chunks & FTS rows automatically.
					deleteOldMsgs.run(s.id);
					writeSession(s, s.messages.length);
					const batch = records.get(s.id) ?? null;
					const rows = batch?.events ?? null;
					replaceToolEvents(db, s.id, rows);
					replaceCommitRecords(db, s.id, batch?.commits ?? []);
					finishSession(s, rows && rows.some(row => row.error));
				}
			});
			const appendToSession = db.transaction((s: ParsedSession, batch: ToolRecordBatch, msgCount: number, hadError: boolean) => {
				writeSession(s, msgCount);
				appendToolEvents(db, s.id, batch.events ?? []);
				appendCommitRecords(db, s.id, batch.commits);
				finishSession(s, hadError);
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
						.query("SELECT id, updated_at FROM sessions WHERE harness = ? AND source_key GLOB ?")
						.all(harness, `${stampSourceKey("")}*`) as Array<{ id: string; updated_at: string }>;
					for (const row of rows) map.set(row.id, row.updated_at);
				}
				existingUpdatedCache.set(harness, map);
				return map;
			};

			/** Index only what a growing transcript gained. False when it has to be parsed from the start. */
			const resumeUnit = (parser: HarnessLogParser, unit: SourceUnit, sourceKey: string, existing: SourceStat): boolean => {
				const row = parser.resumeUnit ? getTail.get(sourceKey) : null;
				// An older clue rewrites sessions without updating this position, so every trace of the last pass must agree.
				if (!row || row.mtime_ms !== existing.mtimeMs || row.size_bytes !== existing.sizeBytes) return false;
				const tail = JSON.parse(row.tail) as TranscriptTail;
				if (tail.state.msgCount !== row.msg_count) return false;
				let session: ParsedSession | null;
				let batch: ToolRecordBatch | null;
				try {
					session = parser.resumeUnit!(unit, tail, parseOpts);
					batch = session && tools.readAppended(session, row.had_error === 1);
				} catch {
					// The full parse that follows reports whatever is wrong with this file.
					return false;
				}
				if (!session || !batch || session.id !== row.session_id) return false;
				appendToSession(session, batch, row.msg_count + session.messages.length, row.had_error === 1);
				return true;
			};

			const needWithdrawnBackfill = options.backfill === true && db.query("SELECT 1 FROM withdrawn_scan").get() === null;
			const needCommitBackfill =
				options.backfill === true && db.query("SELECT 1 FROM commit_scan WHERE rules >= ? LIMIT 1").get(COMMIT_RULES) === null;
			const fullWrittenSources = new Set<string>();
			const failedSources = new Set<string>();
			const discoveredUnits = new Map<HarnessLogParser, SourceUnit[]>();
			const parsers = getRecallParsers(options.customSources).filter(
				parser => !options.harness || parser.name === options.harness,
			);
			for (const parser of parsers) {
				let units: SourceUnit[] = [];
				try {
					units = parser.discover(homeDir, parseOpts);
					discoveredUnits.set(parser, units);
				} catch (err: unknown) {
					warnings.push(`${parser.name}: ${err instanceof Error ? err.message : String(err)}`);
					continue;
				}
				for (const unit of units) {
					if (options.harness && unit.harness !== options.harness) continue;
					scannedFiles++;
					const sourceKey = stampSourceKey(unit.sourceKey);
					const existing = sources.get(sourceKey);
					const unchanged = existing && existing.mtimeMs === unit.mtimeMs && existing.sizeBytes === unit.sizeBytes;
					if (unchanged && !(needWithdrawnBackfill && parser.hasWithdrawn?.(unit))) {
						skippedUnchanged++;
						continue;
					}
					if (existing && !unchanged && resumeUnit(parser, unit, sourceKey, existing)) continue;
					let parsed: { sessions: ParsedSession[]; skippedSessions: number };
					try {
						parsed = parser.parseUnit(unit, getExistingUpdatedMap(unit.harness), parseOpts);
					} catch (err: unknown) {
						failedSources.add(sourceKey);
						warnings.push(`${unit.harness}: ${err instanceof Error ? err.message : String(err)}`);
						continue;
					}
					if (parsed.sessions.length > 0) {
						const records = new Map<string, ToolRecordBatch | null>();
						for (const session of parsed.sessions) {
							try {
								records.set(session.id, tools.read(session));
							} catch (err: unknown) {
								warnings.push(
									t(
										`${session.id}: 工具记录读取失败（${err instanceof Error ? err.message : String(err)}）`,
										`${session.id}: could not read tool records (${err instanceof Error ? err.message : String(err)})`,
									),
								);
							}
						}
						const before = indexedSessions;
						writeSessionBatch(parsed.sessions, records);
						fullWrittenSources.add(sourceKey);
						if (Math.floor(before / COMPACT_EVERY_SESSIONS) !== Math.floor(indexedSessions / COMPACT_EVERY_SESSIONS)) {
							db.exec("INSERT INTO chunks_fts(chunks_fts) VALUES ('optimize')");
						}
					}
					skippedUnchanged += parsed.skippedSessions;
					markSource(sourceKey, unit.harness, unit.path, unit.mtimeMs, unit.sizeBytes);
				}
			}

			if (needCommitBackfill) {
				const existingIds = new Set(db.query<{ id: string }>("SELECT id FROM sessions").all().map(row => row.id));
				for (const parser of parsers) {
					const units = discoveredUnits.get(parser) ?? [];
					if (SQL_HARNESSES.includes(parser.name)) {
						for (const unit of units) {
							if (options.harness && unit.harness !== options.harness) continue;
							const sessions = db
								.query<{ id: string }>("SELECT id FROM sessions WHERE harness = ?")
								.all(unit.harness);
							for (const session of sessions) {
								if (!existingIds.has(session.id)) continue;
								try {
									const rows = tools.readSqlCommits(unit.harness, session.id, unit.path);
									replaceCommitRecords(db, session.id, rows);
								} catch (err: unknown) {
									warnings.push(
										t(
											`${session.id}: 提交记录读取失败（${err instanceof Error ? err.message : String(err)}）`,
											`${session.id}: could not read commit records (${err instanceof Error ? err.message : String(err)})`,
										),
									);
								}
							}
						}
						continue;
					}
					if (!TOOL_HARNESSES.includes(parser.name)) continue;
					for (const unit of units) {
						if (options.harness && unit.harness !== options.harness) continue;
						const sourceKey = stampSourceKey(unit.sourceKey);
						if (fullWrittenSources.has(sourceKey) || failedSources.has(sourceKey)) continue;
						let containsCommit = false;
						try {
							containsCommit = fileContainsCommitWord(unit.path);
						} catch (err: unknown) {
							warnings.push(`${unit.harness}: ${err instanceof Error ? err.message : String(err)}`);
							continue;
						}
						if (!containsCommit) continue;
						let parsed: { sessions: ParsedSession[]; skippedSessions: number };
						try {
							parsed = parser.parseUnit(unit, getExistingUpdatedMap(unit.harness), parseOpts);
						} catch (err: unknown) {
							warnings.push(`${unit.harness}: ${err instanceof Error ? err.message : String(err)}`);
							continue;
						}
						const batches: Array<{ sessionId: string; rows: CommitRow[] }> = [];
						for (const session of parsed.sessions) {
							if (!existingIds.has(session.id)) continue;
							try {
								const batch = tools.read(session);
								if (batch) batches.push({ sessionId: session.id, rows: batch.commits });
							} catch (err: unknown) {
								warnings.push(
									t(
										`${session.id}: 提交记录读取失败（${err instanceof Error ? err.message : String(err)}）`,
										`${session.id}: could not read commit records (${err instanceof Error ? err.message : String(err)})`,
									),
								);
							}
						}
						if (batches.length === 0) continue;
						try {
							db.transaction(() => {
								for (const item of batches) replaceCommitRecords(db, item.sessionId, item.rows);
							})();
						} catch (err: unknown) {
							warnings.push(`${unit.harness}: ${err instanceof Error ? err.message : String(err)}`);
						}
					}
				}
			}

			if (options.backfill) {
				const updateProject = db.query("UPDATE sessions SET project = ? WHERE cwd = ? AND project = ?");
				const repoCache = new Map<string, string | null>();
				db.transaction(() => {
					const rows = (
						options.harness
							? db
									.query<{ cwd: string; project: string }>(
										"SELECT DISTINCT cwd, project FROM sessions WHERE cwd != '' AND harness = ?",
									)
									.all(options.harness)
							: db.query<{ cwd: string; project: string }>("SELECT DISTINCT cwd, project FROM sessions WHERE cwd != ''").all()
					);
					for (const row of rows) {
						const oldProject = row.project;
						if (!oldProject) continue;
						let repo = repoCache.get(row.cwd);
						if (repo === undefined) {
							repo = findRemovedWorktreeRepo(row.cwd, options.workspaceRoots, homeDir);
							repoCache.set(row.cwd, repo);
						}
						if (!repo) continue;
						if (!oldProjectLooksLikeDirectoryName(row.cwd, oldProject)) continue;
						const newProject = deriveProjectFromPath(
							repo,
							options.worktreeSuffixes,
							options.workspaceRoots,
							options.projectAliases,
							parseOpts.projectCache,
							homeDir,
						);
						if (newProject === "global" || newProject === oldProject) continue;
						updateProject.run(newProject, row.cwd, oldProject);
					}
				})();
			}

			if ((options.rebuild || firstAgyPass) && (!options.harness || options.harness === "agy")) {
				sanitizeArchivedAgySessions(db, reindexedSessionIds);
			}

			if (needWithdrawnBackfill && !options.harness) db.query("INSERT INTO withdrawn_scan (finished_at) VALUES (?)").run(new Date().toISOString());
			if (needCommitBackfill && !options.harness) {
				db.query("INSERT INTO commit_scan (finished_at, rules) VALUES (?, ?)").run(new Date().toISOString(), COMMIT_RULES);
			}

			if (indexedSessions >= COMPACT_EVERY_SESSIONS) db.exec("INSERT INTO chunks_fts(chunks_fts) VALUES ('optimize')");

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
			tools.close();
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
