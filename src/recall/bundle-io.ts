import { existsSync } from "node:fs";
import { withMemoryLock } from "../core/lock.ts";
import { redactSecrets } from "../core/security.ts";
import { tokenizeTextForIndex } from "../core/text.ts";
import {
	insertMessageWithChunks,
	openRecallDb,
	openRecallDbForRead,
	replaceToolEvents,
	stampSourceKey,
	withdrawnMessageIds,
} from "./db.ts";
import type { SqlDatabase } from "../core/sqlite.ts";

export interface BundledRecallMessage {
	seq: number;
	role: string;
	ts: string;
	content: string;
	/** The user took this message back. Absent in bundles made before v0.3.0. */
	withdrawn?: boolean;
}

export interface BundledRecallSession {
	id: string;
	harness: string;
	project: string;
	title: string;
	firstUserMsg: string;
	lastUserMsg: string;
	startedAt: string;
	updatedAt: string;
	messages: BundledRecallMessage[];
}

export interface ImportBundledSessionsResult {
	imported: number;
	skipped: number;
	messages: number;
	/** Session IDs newly created by this import (did not exist prior to unpack). */
	addedSessionIds: string[];
	/** Full pre-import snapshots of existing sessions that were overwritten with longer transcripts. */
	replacedSessions: BundledRecallSession[];
}

function readMessages(db: SqlDatabase, sessionId: string): BundledRecallMessage[] {
	const withdrawn = withdrawnMessageIds(db, sessionId);
	return db
		.query<BundledRecallMessage & { id: number }>("SELECT id, seq, role, ts, content FROM messages WHERE session_id = ? ORDER BY seq ASC")
		.all(sessionId)
		.map(({ id, ...m }) => (withdrawn.has(id) ? { ...m, withdrawn: true } : m));
}

/**
 * Extract full redacted transcripts from `recall.db` for explicit session ID prefixes
 * (or all non-noise sessions when `includeAll` is true) for portable machine migration bundles.
 */
export function exportBundledSessions(
	dbPath: string,
	opts: { idPrefixes?: readonly string[]; includeAll?: boolean } = {},
): BundledRecallSession[] {
	const db = openRecallDbForRead(dbPath);
	if (!db) return [];
	try {
		const picked = new Map<
			string,
			{
				id: string;
				harness: string;
				project: string;
				title: string;
				first_user_msg: string;
				last_user_msg: string;
				started_at: string;
				updated_at: string;
			}
		>();

		if (opts.includeAll) {
			const rows = db
				.query(
					`SELECT id, harness, project, title, first_user_msg, last_user_msg, started_at, updated_at
					 FROM sessions WHERE is_noise = 0 ORDER BY updated_at DESC`,
				)
				.all() as Array<{
				id: string;
				harness: string;
				project: string;
				title: string;
				first_user_msg: string;
				last_user_msg: string;
				started_at: string;
				updated_at: string;
			}>;
			for (const r of rows) picked.set(r.id, r);
		} else {
			const stmt = db.query(
				`SELECT id, harness, project, title, first_user_msg, last_user_msg, started_at, updated_at
				 FROM sessions WHERE id = ? OR id LIKE ? OR id LIKE ? ORDER BY updated_at DESC LIMIT 1`,
			);
			for (const rawPrefix of opts.idPrefixes ?? []) {
				const prefix = rawPrefix.trim();
				if (prefix.length < 4) continue;
				const match = stmt.get(prefix, `${prefix}%`, `%:${prefix}%`) as {
					id: string;
					harness: string;
					project: string;
					title: string;
					first_user_msg: string;
					last_user_msg: string;
					started_at: string;
					updated_at: string;
				} | null;
				if (match) picked.set(match.id, match);
			}
		}

		if (picked.size === 0) return [];
		const out: BundledRecallSession[] = [];
		for (const s of picked.values()) {
			const rawMsgs = readMessages(db, s.id);
			if (rawMsgs.length === 0) continue;
			out.push({
				id: s.id,
				harness: s.harness,
				project: s.project,
				title: redactSecrets(s.title),
				firstUserMsg: redactSecrets(s.first_user_msg || s.title),
				lastUserMsg: redactSecrets(s.last_user_msg || ""),
				startedAt: s.started_at,
				updatedAt: s.updated_at,
				messages: rawMsgs.map(m => ({ ...m, content: redactSecrets(m.content) })),
			});
		}
		return out;
	} finally {
		db.close();
	}
}

/**
 * Import portable recall sessions into `recall.db` with full structural chunking + unified FTS5 indexing.
 * Never overwrites an existing session that already has at least as many messages.
 * Returns exact added/replaced provenance so full-bundle `clue undo` can roll back cleanly.
 */
export function importBundledSessions(
	dbPath: string,
	sessions: readonly BundledRecallSession[],
	opts: { lockPath?: string } = {},
): ImportBundledSessionsResult {
	if (sessions.length === 0) {
		return { imported: 0, skipped: 0, messages: 0, addedSessionIds: [], replacedSessions: [] };
	}
	const lockPath = opts.lockPath ?? `${dbPath}.lock`;
	return withMemoryLock(lockPath, () => {
		const db = openRecallDb(dbPath);
		try {
			const existingSessionStmt = db.query(
				`SELECT id, harness, project, title, first_user_msg, last_user_msg, started_at, updated_at, msg_count
				 FROM sessions WHERE id = ?`,
			);
			const deleteOldMsgs = db.query("DELETE FROM messages WHERE session_id = ?");
			const upsertSession = db.query(
				`INSERT INTO sessions (id, source_key, harness, project, cwd, title, first_user_msg, last_user_msg, source_path, started_at, updated_at, is_noise, msg_count, title_search_tokens)
				 VALUES (?, ?, ?, ?, '', ?, ?, ?, 'bundle:imported', ?, ?, 0, ?, ?)
				 ON CONFLICT(id) DO UPDATE SET
				   project=excluded.project, title=excluded.title,
				   first_user_msg=excluded.first_user_msg, last_user_msg=excluded.last_user_msg,
				   started_at=excluded.started_at, updated_at=excluded.updated_at,
				   msg_count=excluded.msg_count,
				   title_search_tokens=excluded.title_search_tokens`,
			);

			let imported = 0;
			let skipped = 0;
			let messages = 0;
			const addedSessionIds: string[] = [];
			const replacedSessions: BundledRecallSession[] = [];

			const run = db.transaction(() => {
				for (const s of sessions) {
					if (!s.id || !Array.isArray(s.messages) || s.messages.length === 0) {
						skipped++;
						continue;
					}
					const cleanedMsgs = s.messages
						.map(m => ({
							seq: m.seq,
							role: m.role || "user",
							ts: m.ts || "",
							content: redactSecrets(String(m.content ?? "")),
							withdrawn: m.withdrawn === true,
						}))
						.filter(m => m.content.length > 0);
					if (cleanedMsgs.length === 0) {
						skipped++;
						continue;
					}
					const prev = existingSessionStmt.get(s.id) as {
						id: string;
						harness: string;
						project: string;
						title: string;
						first_user_msg: string;
						last_user_msg: string;
						started_at: string;
						updated_at: string;
						msg_count: number;
					} | null;
					if (prev && prev.msg_count >= cleanedMsgs.length) {
						skipped++;
						continue;
					}
					if (prev) {
						const prevMsgs = readMessages(db, s.id);
						replacedSessions.push({
							id: prev.id,
							harness: prev.harness,
							project: prev.project,
							title: prev.title,
							firstUserMsg: prev.first_user_msg,
							lastUserMsg: prev.last_user_msg,
							startedAt: prev.started_at,
							updatedAt: prev.updated_at,
							messages: prevMsgs,
						});
					} else {
						addedSessionIds.push(s.id);
					}
					// ON DELETE CASCADE + chunks_ad trigger automatically remove old chunks and FTS rows.
					deleteOldMsgs.run(s.id);
					const safeTitle = redactSecrets(s.title || s.id);
					upsertSession.run(
						s.id,
						stampSourceKey(`bundle:${s.id}`),
						s.harness || "imported",
						(s.project || "global").toLowerCase(),
						safeTitle,
						redactSecrets(s.firstUserMsg || s.title || ""),
						redactSecrets(s.lastUserMsg || ""),
						s.startedAt || new Date().toISOString(),
						s.updatedAt || s.startedAt || new Date().toISOString(),
						cleanedMsgs.length,
						tokenizeTextForIndex(safeTitle).tokenStream,
					);
					replaceToolEvents(db, s.id, null);
					for (const m of cleanedMsgs) {
						insertMessageWithChunks(db, s.id, m.seq, m.role, m.ts, m.content, m.withdrawn);
						messages++;
					}
					imported++;
				}
			});
			run();
			return { imported, skipped, messages, addedSessionIds, replacedSessions };
		} finally {
			db.close();
		}
	});
}

/**
 * Roll back bundled recall sessions imported by a specific `clue unpack` operation:
 * deletes newly added sessions and restores any overwritten sessions from their pre-import snapshots.
 */
export function rollbackBundledSessions(
	dbPath: string,
	rollback: { addedSessionIds: readonly string[]; replacedSessions: readonly BundledRecallSession[] },
	opts: { lockPath?: string } = {},
): { removed: number; restored: number } {
	if (rollback.addedSessionIds.length === 0 && rollback.replacedSessions.length === 0) {
		return { removed: 0, restored: 0 };
	}
	if (!existsSync(dbPath)) return { removed: 0, restored: 0 };
	const lockPath = opts.lockPath ?? `${dbPath}.lock`;
	return withMemoryLock(lockPath, () => {
		const db = openRecallDb(dbPath);
		try {
			const deleteMsgs = db.query("DELETE FROM messages WHERE session_id = ?");
			const deleteSession = db.query("DELETE FROM sessions WHERE id = ?");
			const upsertSession = db.query(
				`INSERT INTO sessions (id, source_key, harness, project, cwd, title, first_user_msg, last_user_msg, source_path, started_at, updated_at, is_noise, msg_count, title_search_tokens)
				 VALUES (?, ?, ?, ?, '', ?, ?, ?, 'bundle:restored', ?, ?, 0, ?, ?)
				 ON CONFLICT(id) DO UPDATE SET
				   project=excluded.project, title=excluded.title,
				   first_user_msg=excluded.first_user_msg, last_user_msg=excluded.last_user_msg,
				   started_at=excluded.started_at, updated_at=excluded.updated_at,
				   msg_count=excluded.msg_count,
				   title_search_tokens=excluded.title_search_tokens`,
			);
			let removed = 0;
			let restored = 0;
			const run = db.transaction(() => {
				for (const sid of rollback.addedSessionIds) {
					deleteMsgs.run(sid);
					replaceToolEvents(db, sid, null);
					const res = deleteSession.run(sid);
					if (res.changes > 0) removed++;
				}
				for (const s of rollback.replacedSessions) {
					deleteMsgs.run(s.id);
					upsertSession.run(
						s.id,
						stampSourceKey(`bundle:${s.id}`),
						s.harness,
						s.project,
						s.title,
						s.firstUserMsg,
						s.lastUserMsg,
						s.startedAt,
						s.updatedAt,
						s.messages.length,
						tokenizeTextForIndex(s.title).tokenStream,
					);
					replaceToolEvents(db, s.id, null);
					for (const m of s.messages) {
						insertMessageWithChunks(db, s.id, m.seq, m.role, m.ts, m.content, m.withdrawn);
					}
					restored++;
				}
			});
			run();
			return { removed, restored };
		} finally {
			db.close();
		}
	});
}
