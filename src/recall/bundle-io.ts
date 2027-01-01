import { existsSync } from "node:fs";
import { withMemoryLock } from "../core/lock.ts";
import { redactSecrets } from "../core/security.ts";
import { tokenizeTextForIndex } from "../core/text.ts";
import {
	insertMessageWithChunks,
	openRecallDb,
	openRecallDbForRead,
	replaceCommitRecords,
	replaceToolEvents,
	stampSourceKey,
	withdrawnMessageIds,
} from "./db.ts";
import type { CommitRow } from "./commits.ts";
import type { SqlDatabase } from "../core/sqlite.ts";
import type { ToolEventRow } from "./tool-records.ts";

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
	/** Only in full bundles. Absent: unknown, treated as "no usable tool records". */
	tools?: ToolEventRow[];
	commits?: CommitRow[];
	/** Delegated or automated session that recall hides by default. */
	isNoise?: true;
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

interface ExportedSessionRow {
	id: string;
	harness: string;
	project: string;
	title: string;
	first_user_msg: string;
	last_user_msg: string;
	started_at: string;
	updated_at: string;
	is_noise: number;
	tools_indexed: number;
}

function readToolRows(db: SqlDatabase, sessionId: string): ToolEventRow[] {
	return db
		.query<ToolEventRow>(
			`SELECT seq, ts, tool, command, exit_code AS exitCode, error, event_id AS eventId, path
			 FROM tool_events WHERE session_id = ? ORDER BY id ASC`,
		)
		.all(sessionId);
}

function readCommitRows(db: SqlDatabase, sessionId: string): CommitRow[] {
	return db
		.query<CommitRow>("SELECT seq, ts, sha, subject FROM commit_records WHERE session_id = ? ORDER BY id ASC")
		.all(sessionId);
}

function cleanExternalTools(raw: unknown): ToolEventRow[] | null {
	if (!Array.isArray(raw)) return null;
	const rows: ToolEventRow[] = [];
	for (const item of raw) {
		if (!item || typeof item !== "object" || Array.isArray(item)) continue;
		const row = item as Record<string, unknown>;
		if (typeof row.seq !== "number" || !Number.isFinite(row.seq)) continue;
		if (typeof row.ts !== "string" || typeof row.tool !== "string" || typeof row.eventId !== "string") continue;
		const command = row.command ?? null;
		const exitCode = row.exitCode ?? null;
		const error = row.error ?? null;
		const path = row.path ?? null;
		if (command !== null && typeof command !== "string") continue;
		if (exitCode !== null && (typeof exitCode !== "number" || !Number.isFinite(exitCode))) continue;
		if (error !== null && typeof error !== "string") continue;
		if (path !== null && typeof path !== "string") continue;
		rows.push({
			seq: row.seq,
			ts: row.ts,
			tool: row.tool,
			command: command === null ? null : redactSecrets(command),
			exitCode,
			error: error === null ? null : redactSecrets(error),
			eventId: row.eventId,
			path: path === null ? null : redactSecrets(path),
		});
	}
	return rows;
}

function cleanExternalCommits(raw: unknown): CommitRow[] | null {
	if (!Array.isArray(raw)) return null;
	const rows: CommitRow[] = [];
	for (const item of raw) {
		if (!item || typeof item !== "object" || Array.isArray(item)) continue;
		const row = item as Record<string, unknown>;
		if (typeof row.seq !== "number" || !Number.isFinite(row.seq)) continue;
		if (typeof row.ts !== "string" || typeof row.subject !== "string") continue;
		const sha = row.sha ?? null;
		if (sha !== null && typeof sha !== "string") continue;
		rows.push({ seq: row.seq, ts: row.ts, sha, subject: redactSecrets(row.subject) });
	}
	return rows;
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
 * (or all non-noise sessions plus noise sessions with records when `includeAll` is true)
 * for portable machine migration bundles.
 */
export function exportBundledSessions(
	dbPath: string,
	opts: { idPrefixes?: readonly string[]; includeAll?: boolean } = {},
): BundledRecallSession[] {
	const db = openRecallDbForRead(dbPath);
	if (!db) return [];
	try {
		const picked = new Map<string, ExportedSessionRow>();
		const referencedIds = new Set<string>();
		const matchPrefixStmt = db.query(
			`SELECT id, harness, project, title, first_user_msg, last_user_msg, started_at, updated_at, is_noise, tools_indexed
			 FROM sessions WHERE id = ? OR id LIKE ? OR id LIKE ? ORDER BY updated_at DESC LIMIT 1`,
		);
		const addReferencedSessions = (): void => {
			for (const rawPrefix of opts.idPrefixes ?? []) {
				const prefix = rawPrefix.trim();
				if (prefix.length < 4) continue;
				const match = matchPrefixStmt.get(prefix, `${prefix}%`, `%:${prefix}%`) as ExportedSessionRow | null;
				if (!match) continue;
				referencedIds.add(match.id);
				if (!picked.has(match.id)) picked.set(match.id, match);
			}
		};
		let hasToolsTable = false;
		let hasCommitTable = false;

		if (opts.includeAll) {
			const rows = db
				.query(
					`SELECT id, harness, project, title, first_user_msg, last_user_msg, started_at, updated_at, is_noise, tools_indexed
					 FROM sessions WHERE is_noise = 0 ORDER BY updated_at DESC`,
				)
				.all() as ExportedSessionRow[];
			for (const r of rows) picked.set(r.id, r);
			hasToolsTable = db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tool_events'").get() !== null;
			hasCommitTable = db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'commit_records'").get() !== null;
			const recordClauses: string[] = [];
			if (hasToolsTable) recordClauses.push("EXISTS (SELECT 1 FROM tool_events t WHERE t.session_id = s.id AND t.path IS NOT NULL AND t.path != '')");
			if (hasCommitTable) recordClauses.push("EXISTS (SELECT 1 FROM commit_records c WHERE c.session_id = s.id)");
			if (recordClauses.length > 0) {
				const noiseRows = db
					.query(
						`SELECT s.id, s.harness, s.project, s.title, s.first_user_msg, s.last_user_msg, s.started_at, s.updated_at, s.is_noise, s.tools_indexed
						 FROM sessions s WHERE s.is_noise = 1 AND (${recordClauses.join(" OR ")}) ORDER BY s.updated_at DESC`,
					)
					.all() as ExportedSessionRow[];
				for (const r of noiseRows) picked.set(r.id, r);
			}
		}
		addReferencedSessions();

		if (picked.size === 0) return [];
		const out: BundledRecallSession[] = [];
		for (const s of picked.values()) {
			const rawMsgs = readMessages(db, s.id);
			if (rawMsgs.length === 0) continue;
			const item: BundledRecallSession = {
				id: s.id,
				harness: s.harness,
				project: s.project,
				title: redactSecrets(s.title),
				firstUserMsg: redactSecrets(s.first_user_msg || s.title),
				lastUserMsg: redactSecrets(s.last_user_msg || ""),
				startedAt: s.started_at,
				updatedAt: s.updated_at,
				messages: rawMsgs.map(m => ({ ...m, content: redactSecrets(m.content) })),
			};
			if (opts.includeAll) {
				if (s.is_noise === 1 && !referencedIds.has(s.id)) item.isNoise = true;
				if (s.tools_indexed === 1 && hasToolsTable) {
					item.tools = readToolRows(db, s.id).map(row => ({
						...row,
						command: row.command === null ? null : redactSecrets(row.command),
						error: row.error === null ? null : redactSecrets(row.error),
						path: row.path === null ? null : redactSecrets(row.path),
					}));
				}
				if (hasCommitTable) {
					const commits = readCommitRows(db, s.id).map(row => ({ ...row, subject: redactSecrets(row.subject) }));
					if (commits.length > 0) item.commits = commits;
				}
			}
			out.push(item);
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
				`SELECT id, harness, project, title, first_user_msg, last_user_msg, started_at, updated_at, msg_count, tools_indexed, is_noise
				 FROM sessions WHERE id = ?`,
			);
			const deleteOldMsgs = db.query("DELETE FROM messages WHERE session_id = ?");
			const upsertSession = db.query(
				`INSERT INTO sessions (id, source_key, harness, project, cwd, title, first_user_msg, last_user_msg, source_path, started_at, updated_at, is_noise, msg_count, title_search_tokens)
				 VALUES (?, ?, ?, ?, '', ?, ?, ?, 'bundle:imported', ?, ?, ?, ?, ?)
				 ON CONFLICT(id) DO UPDATE SET
				   project=excluded.project, title=excluded.title,
				   first_user_msg=excluded.first_user_msg, last_user_msg=excluded.last_user_msg,
				   started_at=excluded.started_at, updated_at=excluded.updated_at,
				   is_noise=excluded.is_noise,
				   msg_count=excluded.msg_count,
				   title_search_tokens=excluded.title_search_tokens`,
			);

			let imported = 0;
			let skipped = 0;
			let messages = 0;
			const addedSessionIds: string[] = [];
			const replacedSessions: BundledRecallSession[] = [];

			const run = db.transaction(() => {
				for (const rawSession of sessions) {
					if (!rawSession || typeof rawSession !== "object") {
						skipped++;
						continue;
					}
					const s = rawSession as BundledRecallSession;
					if (typeof s.id !== "string" || !s.id || !Array.isArray(s.messages) || s.messages.length === 0) {
						skipped++;
						continue;
					}
					const cleanedMsgs = s.messages
						.filter(m => m !== null && typeof m === "object")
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
					const toolRows = cleanExternalTools(s.tools);
					const commitRows = cleanExternalCommits(s.commits) ?? [];
					const isNoise = s.isNoise === true ? 1 : 0;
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
						tools_indexed: number;
						is_noise: number;
					} | null;
					if (prev) {
						if (prev.msg_count > cleanedMsgs.length) {
							skipped++;
							continue;
						}
						if (prev.msg_count === cleanedMsgs.length && !(toolRows !== null && prev.tools_indexed === 0)) {
							skipped++;
							continue;
						}
						const snapshot: BundledRecallSession = {
							id: prev.id,
							harness: prev.harness,
							project: prev.project,
							title: prev.title,
							firstUserMsg: prev.first_user_msg,
							lastUserMsg: prev.last_user_msg,
							startedAt: prev.started_at,
							updatedAt: prev.updated_at,
							messages: readMessages(db, s.id),
						};
						if (prev.tools_indexed === 1) snapshot.tools = readToolRows(db, s.id);
						const prevCommits = readCommitRows(db, s.id);
						if (prevCommits.length > 0) snapshot.commits = prevCommits;
						if (prev.is_noise === 1) snapshot.isNoise = true;
						replacedSessions.push(snapshot);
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
						isNoise,
						cleanedMsgs.length,
						tokenizeTextForIndex(safeTitle).tokenStream,
					);
					replaceToolEvents(db, s.id, toolRows);
					replaceCommitRecords(db, s.id, commitRows);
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
			const deleteCommits = db.query("DELETE FROM commit_records WHERE session_id = ?");
			const deleteSession = db.query("DELETE FROM sessions WHERE id = ?");
			const upsertSession = db.query(
				`INSERT INTO sessions (id, source_key, harness, project, cwd, title, first_user_msg, last_user_msg, source_path, started_at, updated_at, is_noise, msg_count, title_search_tokens)
				 VALUES (?, ?, ?, ?, '', ?, ?, ?, 'bundle:restored', ?, ?, ?, ?, ?)
				 ON CONFLICT(id) DO UPDATE SET
				   project=excluded.project, title=excluded.title,
				   first_user_msg=excluded.first_user_msg, last_user_msg=excluded.last_user_msg,
				   started_at=excluded.started_at, updated_at=excluded.updated_at,
				   is_noise=excluded.is_noise,
				   msg_count=excluded.msg_count,
				   title_search_tokens=excluded.title_search_tokens`,
			);
			let removed = 0;
			let restored = 0;
			const run = db.transaction(() => {
				for (const sid of rollback.addedSessionIds) {
					deleteMsgs.run(sid);
					replaceToolEvents(db, sid, null);
					deleteCommits.run(sid);
					const res = deleteSession.run(sid);
					if (res.changes > 0) removed++;
				}
				for (const s of rollback.replacedSessions) {
					if (!s || typeof s !== "object") continue;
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
						s.isNoise === true ? 1 : 0,
						s.messages.length,
						tokenizeTextForIndex(s.title).tokenStream,
					);
					replaceToolEvents(db, s.id, cleanExternalTools(s.tools));
					replaceCommitRecords(db, s.id, cleanExternalCommits(s.commits) ?? []);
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
