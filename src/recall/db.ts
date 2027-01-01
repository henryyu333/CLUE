import { existsSync } from "node:fs";
import { openSqlite, type Database, type SqlDatabase } from "../core/sqlite.ts";
import { t } from "../core/i18n.ts";
import { tokenizeTextForIndex } from "../core/text.ts";
import { chunkMessageContent } from "./chunker.ts";
import type { CommitRow } from "./commits.ts";
import type { ToolEventRow } from "./tool-records.ts";

/**
 * Current recall.db schema version (`PRAGMA user_version`):
 * - v0/v1/v2 (legacy): `messages_fts` (trigram) + `messages_fts_bi` (Set-deduped bigram)
 * - v3: `message_chunks` + unified `chunks_fts` (`unicode61` + triggers + prefix='2 3')
 * - v4: adds `sessions.title_search_tokens` + `sessions_fts` (1 row per session)
 * - v5 (current): adds `tool_events` + `session_roles`, and rejects session writes from older clue builds
 */
export const RECALL_SCHEMA_VERSION = 5;
export { COMMIT_RULES } from "./commits.ts";

const SOURCE_KEY_PREFIX = `v${RECALL_SCHEMA_VERSION}|`;

/**
 * Tag a source key with the schema that wrote it. Long-lived hosts keep running the clue build they
 * loaded at startup; without the tag an old parser can silently overwrite newer rows, and the new
 * build then skips the file as unchanged. Untagged writes are aborted by a trigger, and every source
 * is parsed again once after a schema upgrade.
 */
export function stampSourceKey(sourceKey: string): string {
	return sourceKey.startsWith(SOURCE_KEY_PREFIX) ? sourceKey : `${SOURCE_KEY_PREFIX}${sourceKey}`;
}

function staleWriterMessage(): string {
	return t(
		"会话索引已由新版 clue 升级，当前工具仍在运行旧版 clue。请重启该工具；重启前可在终端用 clue recall 查询",
		"Session index was upgraded by a newer clue, but this tool still runs an older clue. Restart that tool; until then query sessions in the terminal with clue recall",
	);
}
function newerSchemaMessage(): string {
	return t(
		"会话索引由更新版本的 clue 建立，当前版本只能读取、不能刷新；请升级 clue 或重启当前工具",
		"Session index was created by a newer clue version. This version can only read it and cannot refresh it; upgrade clue or restart the current tool",
	);
}

/** Raised instead of writing to an index whose schema this build does not know. Reading stays possible. */
export class NewerRecallSchemaError extends Error {}

function hasColumn(db: SqlDatabase, table: string, col: string): boolean {
	const cols = db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
	return cols.some(c => c.name === col);
}

function getUserVersion(db: SqlDatabase): number {
	const row = db.query("PRAGMA user_version").get() as { user_version?: number } | null;
	return Number(row?.user_version ?? 0);
}

function configureWritePragmas(db: SqlDatabase): void {
	// CRITICAL: always set busy_timeout BEFORE journal_mode=WAL so concurrent writers wait instead of throwing immediately.
	db.exec("PRAGMA busy_timeout = 5000;");
	try {
		db.exec("PRAGMA journal_mode = WAL;");
	} catch {
		// WSL2 DrvFs (/mnt/c) or restricted filesystems may reject WAL shared memory; degrade gracefully.
		try {
			db.exec("PRAGMA journal_mode = TRUNCATE;");
		} catch {
			// ignore
		}
	}
	db.exec("PRAGMA synchronous = NORMAL;");
	db.exec("PRAGMA foreign_keys = ON;");
}

function runSchemaMigration(db: SqlDatabase): void {
	const migrate = db.transaction(() => {
		// Double-check user_version inside BEGIN IMMEDIATE write lock to prevent duplicate migrations.
		const currentVersion = getUserVersion(db);
		if (currentVersion >= RECALL_SCHEMA_VERSION) return;

		if (currentVersion < 3) {
			db.exec(`
				CREATE TABLE IF NOT EXISTS index_sources (
					source_key TEXT PRIMARY KEY,
					harness TEXT NOT NULL,
					path TEXT NOT NULL,
					mtime_ms INTEGER NOT NULL,
					size_bytes INTEGER NOT NULL,
					indexed_at TEXT NOT NULL
				);
				CREATE TABLE IF NOT EXISTS sessions (
					id TEXT PRIMARY KEY,
					source_key TEXT NOT NULL,
					harness TEXT NOT NULL,
					project TEXT NOT NULL,
					cwd TEXT NOT NULL,
					title TEXT NOT NULL,
					first_user_msg TEXT NOT NULL DEFAULT '',
					last_user_msg TEXT NOT NULL DEFAULT '',
					source_path TEXT NOT NULL,
					started_at TEXT NOT NULL,
					updated_at TEXT NOT NULL,
					is_noise INTEGER NOT NULL DEFAULT 0,
					msg_count INTEGER NOT NULL DEFAULT 0,
					title_search_tokens TEXT NOT NULL DEFAULT ''
				);
				CREATE INDEX IF NOT EXISTS idx_sessions_harness ON sessions(harness);
				CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project);
				CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at DESC);
				CREATE INDEX IF NOT EXISTS idx_sessions_project_updated ON sessions(project, is_noise, updated_at DESC);
				CREATE TABLE IF NOT EXISTS messages (
					id INTEGER PRIMARY KEY AUTOINCREMENT,
					session_id TEXT NOT NULL,
					seq INTEGER NOT NULL,
					role TEXT NOT NULL,
					ts TEXT NOT NULL,
					content TEXT NOT NULL
				);
				CREATE INDEX IF NOT EXISTS idx_messages_session_seq ON messages(session_id, seq);
				CREATE TABLE IF NOT EXISTS message_chunks (
					id INTEGER PRIMARY KEY AUTOINCREMENT,
					message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
					session_id TEXT NOT NULL,
					chunk_idx INTEGER NOT NULL,
					char_offset INTEGER NOT NULL,
					content TEXT NOT NULL,
					search_tokens TEXT NOT NULL DEFAULT ''
				);
				CREATE INDEX IF NOT EXISTS idx_chunks_message ON message_chunks(message_id);
				CREATE INDEX IF NOT EXISTS idx_chunks_session ON message_chunks(session_id);
				CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
					search_tokens,
					content='message_chunks',
					content_rowid='id',
					tokenize="unicode61 remove_diacritics 2 tokenchars '_'",
					prefix='2 3'
				);
				CREATE TRIGGER IF NOT EXISTS chunks_ai AFTER INSERT ON message_chunks BEGIN
					INSERT INTO chunks_fts(rowid, search_tokens) VALUES (new.id, new.search_tokens);
				END;
				CREATE TRIGGER IF NOT EXISTS chunks_ad AFTER DELETE ON message_chunks BEGIN
					INSERT INTO chunks_fts(chunks_fts, rowid, search_tokens) VALUES ('delete', old.id, old.search_tokens);
				END;
				CREATE TRIGGER IF NOT EXISTS chunks_au AFTER UPDATE ON message_chunks BEGIN
					INSERT INTO chunks_fts(chunks_fts, rowid, search_tokens) VALUES ('delete', old.id, old.search_tokens);
					INSERT INTO chunks_fts(rowid, search_tokens) VALUES (new.id, new.search_tokens);
				END;
			`);

			if (!hasColumn(db, "sessions", "first_user_msg")) {
				db.exec("ALTER TABLE sessions ADD COLUMN first_user_msg TEXT NOT NULL DEFAULT '';");
			}
			if (!hasColumn(db, "sessions", "last_user_msg")) {
				db.exec("ALTER TABLE sessions ADD COLUMN last_user_msg TEXT NOT NULL DEFAULT '';");
			}

			// Backfill any pre-existing messages that do not yet have chunks (lossless v2 -> v3 upgrade).
			const missingCount = (
				db
					.query(
						`SELECT COUNT(*) AS n FROM messages m
						 WHERE NOT EXISTS (SELECT 1 FROM message_chunks c WHERE c.message_id = m.id)`,
					)
					.get() as { n: number } | null
			)?.n ?? 0;

			if (missingCount > 0) {
				const insertChunk = db.query(
					`INSERT INTO message_chunks (message_id, session_id, chunk_idx, char_offset, content, search_tokens)
					 VALUES (?, ?, ?, ?, ?, ?)`,
				);
				const page = db.query(
					`SELECT m.id, m.session_id, m.content FROM messages m
					 WHERE m.id > ? AND NOT EXISTS (SELECT 1 FROM message_chunks c WHERE c.message_id = m.id)
					 ORDER BY m.id ASC LIMIT 500`,
				);
				let lastId = 0;
				while (true) {
					const rows = page.all(lastId) as Array<{ id: number; session_id: string; content: string }>;
					if (rows.length === 0) break;
					for (const r of rows) {
						const chunks = chunkMessageContent(r.content);
						for (const ch of chunks) {
							insertChunk.run(r.id, r.session_id, ch.chunkIdx, ch.charOffset, ch.content, ch.searchTokens);
						}
						lastId = r.id;
					}
				}
			}
		}

		// v3 -> v4: lossless session title FTS index (1 row per session, never duplicates across messages).
		if (!hasColumn(db, "sessions", "title_search_tokens")) {
			db.exec("ALTER TABLE sessions ADD COLUMN title_search_tokens TEXT NOT NULL DEFAULT '';");
		}

		const updateTitleTokens = db.query("UPDATE sessions SET title_search_tokens = ? WHERE rowid = ?");
		const titleRows = db
			.query("SELECT rowid, title FROM sessions WHERE title != '' AND title_search_tokens = ''")
			.all() as Array<{ rowid: number; title: string }>;
		for (const row of titleRows) {
			updateTitleTokens.run(tokenizeTextForIndex(row.title).tokenStream, row.rowid);
		}

		db.exec(`
			CREATE VIRTUAL TABLE IF NOT EXISTS sessions_fts USING fts5(
				title_search_tokens,
				content='sessions',
				content_rowid='rowid',
				tokenize="unicode61 remove_diacritics 2 tokenchars '_'",
				prefix='2 3'
			);
			CREATE TRIGGER IF NOT EXISTS sessions_ai AFTER INSERT ON sessions BEGIN
				INSERT INTO sessions_fts(rowid, title_search_tokens) VALUES (new.rowid, new.title_search_tokens);
			END;
			CREATE TRIGGER IF NOT EXISTS sessions_ad AFTER DELETE ON sessions BEGIN
				INSERT INTO sessions_fts(sessions_fts, rowid, title_search_tokens) VALUES ('delete', old.rowid, old.title_search_tokens);
			END;
			CREATE TRIGGER IF NOT EXISTS sessions_au AFTER UPDATE OF title_search_tokens ON sessions BEGIN
				INSERT INTO sessions_fts(sessions_fts, rowid, title_search_tokens) VALUES ('delete', old.rowid, old.title_search_tokens);
				INSERT INTO sessions_fts(rowid, title_search_tokens) VALUES (new.rowid, new.title_search_tokens);
			END;
			INSERT INTO sessions_fts(sessions_fts) VALUES ('rebuild');
		`);

		// v4 -> v5: tool records, worker sessions and the writer guard. Clearing index_sources makes the next
		// index pass parse every log again; sessions whose log is gone keep their stored messages.
		if (!hasColumn(db, "sessions", "tools_indexed")) {
			db.exec("ALTER TABLE sessions ADD COLUMN tools_indexed INTEGER NOT NULL DEFAULT 0;");
		}
		db.exec(`
			CREATE TABLE IF NOT EXISTS tool_events (
				id INTEGER PRIMARY KEY,
				session_id TEXT NOT NULL,
				seq INTEGER NOT NULL,
				ts TEXT NOT NULL,
				tool TEXT NOT NULL,
				command TEXT,
				exit_code INTEGER,
				error TEXT,
				event_id TEXT NOT NULL,
				path TEXT,
				file_name TEXT
			);
			CREATE INDEX IF NOT EXISTS idx_tool_events_session ON tool_events(session_id);
			CREATE INDEX IF NOT EXISTS idx_tool_events_error ON tool_events(session_id) WHERE error IS NOT NULL;
			CREATE INDEX IF NOT EXISTS idx_tool_events_file ON tool_events(file_name) WHERE file_name IS NOT NULL;
			CREATE TABLE IF NOT EXISTS session_roles (session_id TEXT PRIMARY KEY, role TEXT NOT NULL);
			DROP TRIGGER IF EXISTS sessions_writer_insert;
			DROP TRIGGER IF EXISTS sessions_writer_update;
			CREATE TRIGGER sessions_writer_insert BEFORE INSERT ON sessions
			WHEN NEW.source_key NOT GLOB '${SOURCE_KEY_PREFIX}*' BEGIN
				SELECT RAISE(ABORT, '${staleWriterMessage()}');
			END;
			CREATE TRIGGER sessions_writer_update BEFORE UPDATE OF source_key ON sessions
			WHEN NEW.source_key NOT GLOB '${SOURCE_KEY_PREFIX}*' BEGIN
				SELECT RAISE(ABORT, '${staleWriterMessage()}');
			END;
			DELETE FROM index_sources;
		`);

		db.exec(`PRAGMA user_version = ${RECALL_SCHEMA_VERSION};`);
	});
	migrate();
}

/**
 * Remove the v0-v2 full-text tables. Checked on every write open, not only while migrating: a v0-v2 build
 * recreates them empty in an already upgraded index, and their triggers then fail every session rewrite
 * with "database disk image is malformed".
 */
function dropLegacyFts(db: SqlDatabase): void {
	const found = db
		.query("SELECT 1 FROM sqlite_master WHERE name IN ('messages_fts', 'messages_fts_bi', 'messages_ai', 'messages_ad', 'messages_au') LIMIT 1")
		.get();
	if (!found) return;
	db.transaction(() => {
		db.exec(`
			DROP TRIGGER IF EXISTS messages_ai;
			DROP TRIGGER IF EXISTS messages_ad;
			DROP TRIGGER IF EXISTS messages_au;
			DROP TABLE IF EXISTS messages_fts;
			DROP TABLE IF EXISTS messages_fts_bi;
		`);
	})();
}

/**
 * Side table for ranking: which session and message each chunk belongs to. Ranking has to filter every full-text
 * match, and doing that through `message_chunks` and `messages` loads the text of all of them from disk.
 * Triggers keep it current even for hosts still running an older clue, so it needs no schema version bump.
 */
function ensureChunkRefs(db: SqlDatabase): void {
	if (hasTable(db, "chunk_refs")) return;
	db.transaction(() => {
		if (hasTable(db, "chunk_refs")) return;
		db.exec(`
			CREATE TABLE chunk_refs (
				chunk_id INTEGER PRIMARY KEY,
				session_rowid INTEGER NOT NULL,
				message_id INTEGER NOT NULL,
				role TEXT NOT NULL,
				ts TEXT NOT NULL
			);
			INSERT INTO chunk_refs (chunk_id, session_rowid, message_id, role, ts)
				SELECT c.id, s.rowid, m.id, m.role, m.ts
				FROM message_chunks c JOIN messages m ON m.id = c.message_id JOIN sessions s ON s.id = m.session_id;
			CREATE TRIGGER chunk_refs_ai AFTER INSERT ON message_chunks BEGIN
				INSERT INTO chunk_refs (chunk_id, session_rowid, message_id, role, ts)
					SELECT new.id, s.rowid, m.id, m.role, m.ts
					FROM messages m JOIN sessions s ON s.id = m.session_id WHERE m.id = new.message_id;
			END;
			CREATE TRIGGER chunk_refs_ad AFTER DELETE ON message_chunks BEGIN
				DELETE FROM chunk_refs WHERE chunk_id = old.id;
			END;
			CREATE INDEX idx_sessions_filter ON sessions(project, is_noise, harness, updated_at);
		`);
	})();
}

/** What an index refresh needs on top of the v5 schema. Created once; safe for hosts still running an older clue. */
function ensureRefreshTables(db: SqlDatabase): void {
	if (hasTable(db, "transcript_tails")) return;
	db.transaction(() => {
		// `transcript_tails` holds read positions in growing transcripts. It is only a cache: without a row, the
		// transcript is parsed from the start. The index answers per-harness counts, which every refresh reports,
		// without reading the sessions themselves.
		db.exec(`
			CREATE INDEX IF NOT EXISTS idx_sessions_counts ON sessions(harness, is_noise, updated_at, msg_count);
			CREATE TABLE IF NOT EXISTS transcript_tails (
				source_key TEXT PRIMARY KEY,
				session_id TEXT NOT NULL,
				mtime_ms INTEGER NOT NULL,
				size_bytes INTEGER NOT NULL,
				had_error INTEGER NOT NULL,
				tail TEXT NOT NULL
			);
		`);
	})();
}

/**
 * Messages the user took back or rewrote. A side table for the same reason as `chunk_refs`: hosts still running an
 * older clue keep working. `withdrawn_scan` gets a row once transcripts indexed before v0.3.0 have been checked.
 */
function ensureWithdrawnMessages(db: SqlDatabase): void {
	if (hasTable(db, "withdrawn_messages")) return;
	db.exec(`
		CREATE TABLE IF NOT EXISTS withdrawn_scan (finished_at TEXT NOT NULL);
		CREATE TABLE IF NOT EXISTS withdrawn_messages (
			message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE
		);
	`);
}

/** Ids of withdrawn messages, of one session or all. Empty for an index that no v0.3.0 or later has written to. */
export function withdrawnMessageIds(db: SqlDatabase, sessionId?: string): Set<number> {
	if (!hasTable(db, "withdrawn_messages")) return new Set();
	const rows = sessionId === undefined
		? db.query<{ id: number }>("SELECT message_id AS id FROM withdrawn_messages").all()
		: db
				.query<{ id: number }>("SELECT w.message_id AS id FROM messages m JOIN withdrawn_messages w ON w.message_id = m.id WHERE m.session_id = ?")
				.all(sessionId);
	return new Set(rows.map(row => row.id));
}

/**
 * Commit records already extracted from tool calls. Like `withdrawn_messages`, this stays a side table so
 * hosts running an older clue keep writing the main schema. `commit_scan` gets a row once old transcripts
 * have been checked for commits; `rules` defaults to 1 so older hosts can still insert only `finished_at`.
 */
function ensureCommitTables(db: SqlDatabase): void {
	if (!hasTable(db, "commit_records")) {
		db.exec(`
			CREATE TABLE IF NOT EXISTS commit_records (
				id INTEGER PRIMARY KEY,
				session_id TEXT NOT NULL,
				seq INTEGER NOT NULL,
				ts TEXT NOT NULL,
				sha TEXT,
				subject TEXT NOT NULL
			);
			CREATE INDEX IF NOT EXISTS idx_commit_records_session ON commit_records(session_id);
			CREATE INDEX IF NOT EXISTS idx_commit_records_sha ON commit_records(sha) WHERE sha IS NOT NULL;
			CREATE INDEX IF NOT EXISTS idx_commit_records_subject ON commit_records(subject);
		`);
	}
	if (!hasTable(db, "commit_scan")) {
		db.exec("CREATE TABLE IF NOT EXISTS commit_scan (finished_at TEXT NOT NULL, rules INTEGER NOT NULL DEFAULT 1);");
	} else if (!hasColumn(db, "commit_scan", "rules")) {
		db.exec("ALTER TABLE commit_scan ADD COLUMN rules INTEGER NOT NULL DEFAULT 1;");
	}
}

function hasTable(db: SqlDatabase, name: string): boolean {
	return db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== null;
}

/**
 * Open recall.db in read-write mode, applying pragmas and one-time schema migration if needed.
 * Fast-paths when `PRAGMA user_version` is already current (0 DDL statements executed).
 */
export function openRecallDb(dbPath: string): Database {
	const db = openSqlite(dbPath);
	try {
		if (getUserVersion(db) > RECALL_SCHEMA_VERSION) throw new NewerRecallSchemaError(newerSchemaMessage());
		configureWritePragmas(db);
		if (getUserVersion(db) < RECALL_SCHEMA_VERSION) {
			runSchemaMigration(db);
		}
		dropLegacyFts(db);
		ensureChunkRefs(db);
		ensureRefreshTables(db);
		ensureWithdrawnMessages(db);
		ensureCommitTables(db);
		return db;
	} catch (err) {
		db.close();
		throw err;
	}
}

/**
 * Open recall.db strictly read-only when already at the current schema version (0 DDL, 0 write lock).
 * Transparently upgrades legacy v0–v2 databases once so callers never fail on an older recall.db.
 */
export function openRecallDbForRead(dbPath: string): Database | null {
	if (!existsSync(dbPath)) return null;
	const openCurrent = (): Database | null => {
		const ro = openSqlite(dbPath, { readonly: true });
		try {
			ro.exec("PRAGMA busy_timeout = 5000;");
			if (getUserVersion(ro) >= RECALL_SCHEMA_VERSION) return ro;
		} catch (err) {
			ro.close();
			throw err;
		}
		ro.close();
		return null;
	};
	let current: Database | null;
	try {
		current = openCurrent();
	} catch {
		// macOS SQLite cannot open a WAL database read-only when its -shm file is missing, as after restoring
		// recall.db from a backup. One writable open recreates it.
		try {
			const rw = openSqlite(dbPath);
			try {
				getUserVersion(rw);
				current = openCurrent();
			} finally {
				rw.close();
			}
		} catch (err) {
			throw new Error(
				t(
					`无法打开会话索引库：${dbPath}（${err instanceof Error ? err.message : String(err)}）`,
					`Could not open the session index database: ${dbPath} (${err instanceof Error ? err.message : String(err)})`,
				),
			);
		}
	}
	if (current) return current;
	// One-time schema upgrade from legacy DB, then reopen read-only.
	const rw = openRecallDb(dbPath);
	rw.close();
	const ro2 = openSqlite(dbPath, { readonly: true });
	ro2.exec("PRAGMA busy_timeout = 5000;");
	return ro2;
}

/** Read-only handle for ranking. Adds `chunk_refs` once to an index that no newer clue has written to yet. */
export function openRecallDbForSearch(dbPath: string): Database | null {
	const db = openRecallDbForRead(dbPath);
	if (!db || hasTable(db, "chunk_refs")) return db;
	db.close();
	openRecallDb(dbPath).close();
	return openRecallDbForRead(dbPath);
}

/** Insert a message and all of its indexed structural chunks inside the caller's transaction. */
export function insertMessageWithChunks(
	db: SqlDatabase,
	sessionId: string,
	seq: number,
	role: string,
	ts: string,
	content: string,
	withdrawn = false,
): number {
	const insertMsg = db.query("INSERT INTO messages (session_id, seq, role, ts, content) VALUES (?, ?, ?, ?, ?)");
	const insertChunk = db.query(
		`INSERT INTO message_chunks (message_id, session_id, chunk_idx, char_offset, content, search_tokens)
		 VALUES (?, ?, ?, ?, ?, ?)`,
	);
	const res = insertMsg.run(sessionId, seq, role, ts, content);
	const msgId = Number(res.lastInsertRowid);
	if (withdrawn) db.query("INSERT INTO withdrawn_messages (message_id) VALUES (?)").run(msgId);
	const chunks = chunkMessageContent(content);
	for (const ch of chunks) {
		insertChunk.run(msgId, sessionId, ch.chunkIdx, ch.charOffset, ch.content, ch.searchTokens);
	}
	return msgId;
}

/** Replace a session's tool records. `null` means none could be read, which queries report as missing evidence. */
export function replaceToolEvents(db: SqlDatabase, sessionId: string, rows: readonly ToolEventRow[] | null): void {
	db.query("DELETE FROM tool_events WHERE session_id = ?").run(sessionId);
	db.query("UPDATE sessions SET tools_indexed = ? WHERE id = ?").run(rows ? 1 : 0, sessionId);
	if (rows) appendToolEvents(db, sessionId, rows);
}

export function appendToolEvents(db: SqlDatabase, sessionId: string, rows: readonly ToolEventRow[]): void {
	const insert = db.query(
		`INSERT INTO tool_events (session_id, seq, ts, tool, command, exit_code, error, event_id, path, file_name)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	);
	for (const e of rows) {
		const fileName = e.path ? e.path.slice(e.path.lastIndexOf("/") + 1).toLowerCase() : null;
		insert.run(sessionId, e.seq, e.ts, e.tool, e.command, e.exitCode, e.error, e.eventId, e.path, fileName);
	}
}

/** Replace a session's commit records after a full transcript rewrite. */
export function replaceCommitRecords(db: SqlDatabase, sessionId: string, rows: readonly CommitRow[]): void {
	db.query("DELETE FROM commit_records WHERE session_id = ?").run(sessionId);
	appendCommitRecords(db, sessionId, rows);
}

export function appendCommitRecords(db: SqlDatabase, sessionId: string, rows: readonly CommitRow[]): void {
	const insert = db.query("INSERT INTO commit_records (session_id, seq, ts, sha, subject) VALUES (?, ?, ?, ?, ?)");
	for (const row of rows) insert.run(sessionId, row.seq, row.ts, row.sha, row.subject);
}

/** Remember that a session ran as a delegated worker (`CLUE_ROLE=worker`), so recall can label and rank it lower. */
export function noteWorkerSession(dbPath: string, sessionId: string): void {
	if (!sessionId || !existsSync(dbPath)) return;
	try {
		const db = openSqlite(dbPath);
		try {
			// A hook has seconds to answer: never wait long, and never run a migration from here.
			db.exec("PRAGMA busy_timeout = 300;");
			if (getUserVersion(db) !== RECALL_SCHEMA_VERSION) return;
			if (db.query("SELECT 1 FROM session_roles WHERE session_id = ?").get(sessionId)) return;
			db.query("INSERT OR IGNORE INTO session_roles (session_id, role) VALUES (?, 'worker')").run(sessionId);
		} finally {
			db.close();
		}
	} catch {
		// Losing the label only affects ranking; the next prompt in this session records it again.
	}
}
