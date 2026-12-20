import { existsSync } from "node:fs";
import { openSqlite, type Database, type SqlDatabase } from "../core/sqlite.ts";
import { tokenizeTextForIndex } from "../core/text.ts";
import { chunkMessageContent } from "./chunker.ts";

/**
 * Current recall.db schema version (`PRAGMA user_version`):
 * - v0/v1/v2 (legacy): `messages_fts` (trigram) + `messages_fts_bi` (Set-deduped bigram)
 * - v3: `message_chunks` + unified `chunks_fts` (`unicode61` + triggers + prefix='2 3')
 * - v4 (current): adds `sessions.title_search_tokens` + `sessions_fts` (1 row per session)
 */
export const RECALL_SCHEMA_VERSION = 4;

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

function runSchemaMigrationV4(db: SqlDatabase): void {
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

			// Clean up obsolete legacy FTS triggers/tables from v0-v2 so deletes never touch dead tables.
			db.exec(`
				DROP TRIGGER IF EXISTS messages_ai;
				DROP TRIGGER IF EXISTS messages_ad;
				DROP TRIGGER IF EXISTS messages_au;
				DROP TABLE IF EXISTS messages_fts;
				DROP TABLE IF EXISTS messages_fts_bi;
			`);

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

		db.exec(`PRAGMA user_version = ${RECALL_SCHEMA_VERSION};`);
	});
	migrate();
}

/**
 * Open recall.db in read-write mode, applying pragmas and one-time schema migration if needed.
 * Fast-paths when `PRAGMA user_version` is already current (0 DDL statements executed).
 */
export function openRecallDb(dbPath: string): Database {
	const db = openSqlite(dbPath);
	try {
		configureWritePragmas(db);
		if (getUserVersion(db) < RECALL_SCHEMA_VERSION) {
			runSchemaMigrationV4(db);
		}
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
	const ro = openSqlite(dbPath, { readonly: true });
	try {
		ro.exec("PRAGMA busy_timeout = 5000;");
		if (getUserVersion(ro) >= RECALL_SCHEMA_VERSION) {
			return ro;
		}
	} catch {
		ro.close();
		throw new Error(`无法以只读方式打开会话索引库：${dbPath}`);
	}
	ro.close();
	// One-time schema upgrade from legacy DB, then reopen read-only.
	const rw = openRecallDb(dbPath);
	rw.close();
	const ro2 = openSqlite(dbPath, { readonly: true });
	ro2.exec("PRAGMA busy_timeout = 5000;");
	return ro2;
}

/** Insert a message and all of its indexed structural chunks inside the caller's transaction. */
export function insertMessageWithChunks(
	db: SqlDatabase,
	sessionId: string,
	seq: number,
	role: string,
	ts: string,
	content: string,
): number {
	const insertMsg = db.query("INSERT INTO messages (session_id, seq, role, ts, content) VALUES (?, ?, ?, ?, ?)");
	const insertChunk = db.query(
		`INSERT INTO message_chunks (message_id, session_id, chunk_idx, char_offset, content, search_tokens)
		 VALUES (?, ?, ?, ?, ?, ?)`,
	);
	const res = insertMsg.run(sessionId, seq, role, ts, content);
	const msgId = Number(res.lastInsertRowid);
	const chunks = chunkMessageContent(content);
	for (const ch of chunks) {
		insertChunk.run(msgId, sessionId, ch.chunkIdx, ch.charOffset, ch.content, ch.searchTokens);
	}
	return msgId;
}
