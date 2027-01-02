import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import type { ClueConfig } from "../core/config.ts";
import { t } from "../core/i18n.ts";
import { classifyPromptIntent } from "../core/intent.ts";
import { isHarnessInternalDir, resolveProjectKey } from "../core/project.ts";
import {
	extractBestSnippet,
	normalizeSearchText,
	parseSearchQuery,
	sliceCodePoints,
	type QueryTermUnit,
} from "../core/text.ts";
import { openRecallDbForRead, openRecallDbForSearch, withdrawnMessageIds } from "./db.ts";
import type { RecallHarness } from "./parsers.ts";
import { loadDispatchCheck, ownSessionsFirst } from "./dispatch.ts";
import { statAgyTranscriptTarget } from "./parsers/agy.ts";
import { cleanMessageText, statSqliteWithWal } from "./parsers/common.ts";
import type { ToolTraceEntry } from "./parsers/types.ts";
import { loadToolTraces } from "./tool-records.ts";

export function identifyPrompt(sessionId: string, text: string) {
	if (!sessionId || !text) return undefined;
	const cleaned = cleanMessageText(text);
	if (!cleaned) return undefined;
	return { sessionId, digest: createHash("sha256").update(cleaned).digest("hex") };
}

export interface RecallOptions {
	query: string;
	currentPrompt?: { sessionId: string; digest: string };
	harness?: RecallHarness;
	project?: string | null;
	/** Explicit opt-in to search across unrelated projects (default false when `project` is set). */
	allProjects?: boolean;
	role?: "user" | "assistant";
	since?: string;
	until?: string;
	limit?: number;
	includeNoise?: boolean;
	synonyms?: Readonly<Record<string, readonly string[]>>;
	/** Session asking the question (`harness:id`); its hits are labelled, not hidden. */
	currentSession?: string;
	/** Text that marks delegated worker sessions (`recall.dispatchedMarkers`). */
	dispatchedMarkers?: readonly string[];
}

export interface RecallHit {
	sessionId: string;
	harness: string;
	project: string;
	title: string;
	seq: number;
	role: string;
	ts: string;
	isNoise: boolean;
	/** Belongs to the conversation asking the question, so it is not independent evidence. */
	isCurrent: boolean;
	/** Task handed to a worker rather than the user's own conversation; ranked lower. */
	isDispatched: boolean;
	/** The user took this message back or rewrote it, so it does not say what they want; ranked lower. */
	isWithdrawn: boolean;
	snippet: string;
}

type SessionLabel = Pick<RecallHit, "sessionId" | "harness" | "project" | "isNoise" | "isCurrent" | "isDispatched">;

export function withdrawnLabel(): string {
	return t("已撤回", "withdrawn");
}

/** One-line session header shared by every recall surface. */
export function sessionLabel(session: SessionLabel, position: string, ts: string): string {
	const { sessionId: id } = session;
	return `[${[
		id.length > 26 ? id.slice(0, 26) : id,
		session.harness,
		`proj=${session.project}`,
		position,
		ts.slice(0, 10),
		...(session.isCurrent ? [t("当前会话", "current session")] : []),
		...(session.isDispatched ? [t("派工任务", "delegated task")] : []),
		...(session.isNoise ? ["low-priority"] : []),
	].join(" | ")}]`;
}

export function formatRecallHit(hit: RecallHit): string {
	return `${sessionLabel(hit, `#${hit.seq} ${hit.role}${hit.isWithdrawn ? ` | ${withdrawnLabel()}` : ""}`, hit.ts)}\n  ${t("标题", "Title")}: ${hit.title}\n  ${t("原话", "Quote")}: ${hit.snippet}`;
}

export interface RecentSessionAnchor {
	id: string;
	harness: string;
	project: string;
	title: string;
	firstUserMsg: string;
	lastUserMsg: string;
	updatedAt: string;
	msgCount: number;
}

export interface ShowOptions {
	idPrefix: string;
	around?: number;
	window?: number;
	offset?: number;
	limit?: number;
	full?: boolean;
	/** Explicit opt-in to read paired tool calls & results on demand from local raw logs (default false). */
	includeTools?: boolean;
	/** Current project key for privacy fencing; pass `allProjects: true` to inspect another project. */
	project?: string | null;
	allProjects?: boolean;
}

/** Candidates read per requested anchor, so delegated sessions cannot push out the user's own. */
const ANCHOR_OVERFETCH = 8;
const SNIPPET_CAP = 360;
const SHOW_MSG_CAP = 2000;
/** Enough for a comparable match in the user's own conversation to win, not enough to bury a clearly better one. */
const DISPATCHED_WEIGHT = 0.7;
/** Low enough for the rewritten message, which usually says much the same, to come first. */
const WITHDRAWN_WEIGHT = 0.5;

export function parseRelativeDate(raw?: string): string | null {
	if (!raw?.trim()) return null;
	const trimmed = raw.trim();
	const m = trimmed.match(/^(\d+)\s*(h|d|w|m)$/i);
	if (!m) {
		if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return `${trimmed}T00:00:00.000Z`;
		return trimmed;
	}
	const n = Number.parseInt(m[1]!, 10);
	const unit = m[2]!.toLowerCase();
	const secMap: Record<string, number> = { h: 3600, d: 86400, w: 604800, m: 2592000 };
	return new Date(Date.now() - n * (secMap[unit] ?? 86400) * 1000).toISOString();
}

function ftsSafeToken(tok: string): string {
	return tok.replace(/[^a-z0-9_\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g, "_").replace(/^_+|_+$/g, "");
}

function unitToFtsStrictExpr(unit: QueryTermUnit): string | null {
	if (unit.isCjk) {
		const toks = unit.tokens.map(ftsSafeToken).filter(Boolean);
		if (toks.length === 0) return null;
		if (toks.length === 1) return `"${toks[0]!}"`;
		// Exact contiguous FTS5 phrase over positional CJK bigrams — zero cross-sentence false positives!
		return `"${toks.join(" ")}"`;
	}
	const safeExact = unit.exactToken ? ftsSafeToken(unit.exactToken) : "";
	const safeSubs = unit.tokens
		.filter(t => t !== unit.exactToken)
		.map(ftsSafeToken)
		.filter(t => t.length >= 2 && t !== safeExact);

	if (safeExact && safeSubs.length > 0 && !unit.isQuoted) {
		const subExpr = safeSubs.map(t => `"${t}"`).join(" AND ");
		return `("${safeExact}" OR (${subExpr}))`;
	}
	if (safeExact) return `"${safeExact}"`;
	if (safeSubs.length > 0) return `(${safeSubs.map(t => `"${t}"`).join(" AND ")})`;
	return null;
}

function unitToFtsRelaxedTerms(unit: QueryTermUnit): string[] {
	const out: string[] = [];
	const strict = unitToFtsStrictExpr(unit);
	if (strict) out.push(strict);

	if (unit.isCjk && unit.tokens.length > 1) {
		// Also include individual bigrams in relaxed pass so slight wording shifts still recall
		for (const bg of unit.tokens) {
			const safe = ftsSafeToken(bg);
			if (safe.length >= 2) out.push(`"${safe}"`);
		}
	} else if (!unit.isCjk) {
		const safeExact = unit.exactToken ? ftsSafeToken(unit.exactToken) : "";
		// Prefix search (`migrat*`) for plain >=3-char alphanumeric ASCII terms (not compound snake/camel identifiers)
		if (safeExact && /^[a-z0-9]{3,}$/.test(safeExact) && unit.tokens.length === 1) {
			out.push(`${safeExact}*`);
		}
	}

	// Include discounted synonym tokens in relaxed candidate generation
	for (const syn of unit.synonymTokens.slice(0, 12)) {
		const safe = ftsSafeToken(syn);
		if (safe.length >= 2) {
			out.push(/^[a-z0-9]{3,}$/.test(safe) ? `${safe}*` : `"${safe}"`);
		}
	}
	return [...new Set(out)];
}

export function getRecallSources(dbPath: string): Array<{
	harness: string;
	sessions: number;
	messages: number;
	latestUpdated: string;
	latestActiveUpdated: string | null;
}> {
	const db = openRecallDbForRead(dbPath);
	if (!db) return [];
	try {
		return db
			.query(
				`SELECT harness, COUNT(*) as sessions, COALESCE(SUM(msg_count), 0) as messages,
				        MAX(updated_at) as latestUpdated,
				        MAX(CASE WHEN is_noise = 0 THEN updated_at END) as latestActiveUpdated
				 FROM sessions GROUP BY harness ORDER BY sessions DESC`,
			)
			.all() as Array<{
			harness: string;
			sessions: number;
			messages: number;
			latestUpdated: string;
			latestActiveUpdated: string | null;
		}>;
	} finally {
		db.close();
	}
}

/** Last activity of a tool's sessions on this machine, leaving out those imported from a migration bundle. */
export function latestLocalActivity(dbPath: string, harness: string): string | null {
	const db = openRecallDbForRead(dbPath);
	if (!db) return null;
	try {
		const row = db
			.query(
				`SELECT updated_at FROM sessions
				 WHERE harness = ? AND is_noise = 0 AND source_path <> 'bundle:imported'
				 ORDER BY updated_at DESC LIMIT 1`,
			)
			.get(harness) as { updated_at: string } | null | undefined;
		return row?.updated_at ?? null;
	} finally {
		db.close();
	}
}

/**
 * Lightweight read-only freshness probe for one indexed session's source file.
 * Missing sources (historical archive snapshots) and any errors conservatively report fresh.
 */
export function isSessionSourceStale(dbPath: string, session: Record<string, unknown>): boolean {
	try {
		const sourcePath = typeof session.source_path === "string" ? session.source_path.trim() : "";
		const sourceKey = typeof session.source_key === "string" ? session.source_key.trim() : "";
		if (!sourcePath || !sourceKey) return false;
		if (!existsSync(sourcePath)) return false;
		let current: { mtimeMs: number; sizeBytes: number };
		if (/\.(?:db|sqlite|vscdb)$/.test(sourcePath.toLowerCase())) {
			current = statSqliteWithWal(sourcePath);
		} else {
			const st = statSync(sourcePath);
			if (st.isDirectory()) {
				const dirStat = statAgyTranscriptTarget(sourcePath);
				if (!dirStat) return false;
				current = { mtimeMs: dirStat.mtimeMs, sizeBytes: dirStat.sizeBytes };
			} else {
				current = { mtimeMs: Math.floor(st.mtimeMs), sizeBytes: st.size };
			}
		}
		const db = openRecallDbForRead(dbPath);
		if (!db) return false;
		try {
			const row = db
				.query(
					"SELECT mtime_ms, size_bytes FROM index_sources WHERE source_key = ? OR path = ? ORDER BY mtime_ms DESC LIMIT 1",
				)
				.get(sourceKey, sourcePath) as { mtime_ms: number; size_bytes: number } | null;
			if (!row) return false;
			return row.mtime_ms !== current.mtimeMs || row.size_bytes !== current.sizeBytes;
		} finally {
			db.close();
		}
	} catch {
		return false;
	}
}

/** Check whether a session ID prefix (from `memory.evidence`) exists in `recall.db`. */
export function hasRecallSession(dbPath: string, idPrefix: string): boolean {
	const clean = idPrefix.trim().split("#")[0]?.trim() ?? "";
	if (clean.length < 4) return false;
	const db = openRecallDbForRead(dbPath);
	if (!db) return false;
	try {
		const row = db
			.query("SELECT 1 AS ok FROM sessions WHERE id = ? OR id LIKE ? OR id LIKE ? LIMIT 1")
			.get(clean, `${clean}%`, `%:${clean}%`);
		return row !== null;
	} catch {
		return false;
	} finally {
		db.close();
	}
}

/**
 * Fast (~2ms) read-only query returning recent non-noise sessions for a project after an optional ISO watermark.
 */
export function getRecentProjectSessionAnchors(
	dbPath: string,
	projectKey: string,
	options: { afterIso?: string | null; limit?: number; dispatchedMarkers?: readonly string[] } = {},
): RecentSessionAnchor[] {
	if (!projectKey) return [];
	const db = openRecallDbForRead(dbPath);
	if (!db) return [];
	try {
		const limit = Math.max(1, Math.min(8, options.limit ?? 2));
		const afterIso = options.afterIso?.trim() || "";
		const rows = (
			afterIso
				? db
						.query(
							`SELECT id, harness, project, title, first_user_msg, last_user_msg, updated_at, msg_count
							 FROM sessions
							 WHERE project = ? AND is_noise = 0 AND msg_count >= 2 AND updated_at > ?
							 ORDER BY updated_at DESC
							 LIMIT ?`,
						)
						.all(projectKey.toLowerCase(), afterIso, limit * ANCHOR_OVERFETCH)
				: db
						.query(
							`SELECT id, harness, project, title, first_user_msg, last_user_msg, updated_at, msg_count
							 FROM sessions
							 WHERE project = ? AND is_noise = 0 AND msg_count >= 2
							 ORDER BY updated_at DESC
							 LIMIT ?`,
						)
						.all(projectKey.toLowerCase(), limit * ANCHOR_OVERFETCH)
		) as Array<{
			id: string;
			harness: string;
			project: string;
			title: string;
			first_user_msg: string;
			last_user_msg: string;
			updated_at: string;
			msg_count: number;
		}>;

		return ownSessionsFirst(rows, loadDispatchCheck(db, options.dispatchedMarkers), limit).map(r => ({
			id: r.id,
			harness: r.harness,
			project: r.project,
			title: r.title,
			firstUserMsg: r.first_user_msg || r.title,
			lastUserMsg: r.last_user_msg || "",
			updatedAt: r.updated_at,
			msgCount: r.msg_count,
		}));
	} catch {
		return [];
	} finally {
		db.close();
	}
}

/** Return recent non-noise sessions across all projects since `afterIso`, used by incremental `clue dream`. */
export function getRecentUnreviewedSessions(
	dbPath: string,
	options: {
		afterIso?: string | null;
		limit?: number;
		dispatchedMarkers?: readonly string[];
		excludeSessionIds?: readonly string[];
	} = {},
): RecentSessionAnchor[] {
	const db = openRecallDbForRead(dbPath);
	if (!db) return [];
	try {
		const limit = Math.max(1, Math.min(16, options.limit ?? 8));
		const afterIso = options.afterIso?.trim() || "";
		const excluded = new Set((options.excludeSessionIds ?? []).map(s => s.trim()).filter(Boolean));
		const rows = (
			afterIso
				? db
						.query(
							`SELECT id, harness, project, title, first_user_msg, last_user_msg, updated_at, msg_count
							 FROM sessions
							 WHERE is_noise = 0 AND msg_count >= 4 AND updated_at > ?
							 ORDER BY updated_at DESC
							 LIMIT ?`,
						)
						.all(afterIso, limit * ANCHOR_OVERFETCH)
				: db
						.query(
							`SELECT id, harness, project, title, first_user_msg, last_user_msg, updated_at, msg_count
							 FROM sessions
							 WHERE is_noise = 0 AND msg_count >= 4
							 ORDER BY updated_at DESC
							 LIMIT ?`,
						)
						.all(limit * ANCHOR_OVERFETCH)
		) as Array<{
			id: string;
			harness: string;
			project: string;
			title: string;
			first_user_msg: string;
			last_user_msg: string;
			updated_at: string;
			msg_count: number;
		}>;

		const filtered = rows.filter(r => {
			if (excluded.has(r.id)) return false;
			const first = r.first_user_msg || r.title || "";
			if (first && classifyPromptIntent(first).isDream) return false;
			return true;
		});

		return ownSessionsFirst(filtered, loadDispatchCheck(db, options.dispatchedMarkers), limit).map(r => ({
			id: r.id,
			harness: r.harness,
			project: r.project,
			title: r.title,
			firstUserMsg: r.first_user_msg || r.title,
			lastUserMsg: r.last_user_msg || "",
			updatedAt: r.updated_at,
			msgCount: r.msg_count,
		}));
	} catch {
		return [];
	} finally {
		db.close();
	}
}

/**
 * Resolve existing on-disk directories for project scopes by scanning recent indexed sessions in `recall.db`.
 * Used during global/all-projects reviews so relative `ruleFiles` and project rule files can be discovered
 * without hardcoding user paths.
 */
export function discoverProjectDirs(
	dbPath: string,
	scopes: Iterable<string>,
	config: Pick<ClueConfig, "workspaceRoots" | "projectAliases" | "worktreeSuffixes">,
	homeDir?: string,
): Map<string, string> {
	const wanted = new Set<string>();
	for (const s of scopes) {
		const clean = s.trim().toLowerCase();
		if (clean && clean !== "global") wanted.add(clean);
	}
	const out = new Map<string, string>();
	if (wanted.size === 0) return out;
	const db = openRecallDbForRead(dbPath);
	if (!db) return out;
	try {
		const placeholders = [...wanted].map(() => "?").join(", ");
		const rows = db
			.query<{ project: string; cwd: string }>(
				`SELECT project, cwd FROM sessions
				 WHERE is_noise = 0 AND cwd != '' AND LOWER(project) IN (${placeholders})
				 ORDER BY updated_at DESC`,
			)
			.all(...wanted);
		const checked = new Set<string>();
		for (const row of rows) {
			const proj = row.project.trim().toLowerCase();
			if (!wanted.has(proj) || out.has(proj)) continue;
			const cwd = row.cwd.trim();
			if (!cwd || checked.has(cwd)) continue;
			checked.add(cwd);
			if (!existsSync(cwd) || isHarnessInternalDir(cwd, homeDir)) continue;
			const resolved = resolveProjectKey(cwd, config.workspaceRoots, config.projectAliases, config.worktreeSuffixes);
			if (resolved === proj) out.set(proj, cwd);
			if (out.size === wanted.size) break;
		}
		return out;
	} catch {
		return out;
	} finally {
		db.close();
	}
}

interface RawChunkCandidate {
	sessionId: string;
	harness: string;
	project: string;
	title: string;
	firstUserMsg: string;
	seq: number;
	role: string;
	ts: string;
	isNoise: number;
	chunkContent: string;
	bm25Score: number;
	/** 0 when the session matched by its title. */
	messageId: number;
}

interface RawTitleCandidate {
	sessionId: string;
	harness: string;
	project: string;
	title: string;
	firstUserMsg: string;
	updatedAt: string;
	isNoise: number;
	bm25Score: number;
}

export function recallSessions(dbPath: string, opts: RecallOptions): RecallHit[] {
	const db = openRecallDbForSearch(dbPath);
	if (!db) return [];
	try {
		const limit = Math.max(1, Math.min(30, opts.limit ?? 8));
		const sinceIso = parseRelativeDate(opts.since);
		const untilIso = parseRelativeDate(opts.until);
		const projKey = opts.project?.trim().toLowerCase() ?? "";
		const whereParts: string[] = [];
		const filterParams: (string | number)[] = [];
		const titleWhereParts: string[] = [];
		const titleFilterParams: (string | number)[] = [];
		let excludedPromptMsgId: number | null = null;
		let excludedPromptSessionId = "";

		// Default privacy fence: when scoped to a project, only recall that project + global
		// unless `allProjects: true` is explicitly passed.
		if (projKey && projKey !== "global" && !opts.allProjects) {
			whereParts.push("s.project IN (?, 'global')");
			filterParams.push(projKey);
			titleWhereParts.push("s.project IN (?, 'global')");
			titleFilterParams.push(projKey);
		}
		if (opts.harness) {
			whereParts.push("s.harness = ?");
			filterParams.push(opts.harness);
			titleWhereParts.push("s.harness = ?");
			titleFilterParams.push(opts.harness);
		}
		if (opts.role) {
			whereParts.push("m.role = ?");
			filterParams.push(opts.role);
		}
		if (sinceIso) {
			whereParts.push("COALESCE(NULLIF(m.ts, ''), s.updated_at) >= ?");
			filterParams.push(sinceIso);
			titleWhereParts.push("s.updated_at >= ?");
			titleFilterParams.push(sinceIso);
		}
		if (untilIso) {
			whereParts.push("COALESCE(NULLIF(m.ts, ''), s.updated_at) <= ?");
			filterParams.push(untilIso);
			titleWhereParts.push("s.updated_at <= ?");
			titleFilterParams.push(untilIso);
		}
		if (!opts.includeNoise) {
			whereParts.push("s.is_noise = 0");
			titleWhereParts.push("s.is_noise = 0");
		}
		// A session id alone isn't enough: its newest indexed turn may still be an earlier question.
		if (opts.currentPrompt && opts.role !== "assistant") {
			const { sessionId, digest } = opts.currentPrompt;
			const latest = db.query(
				"SELECT id, content FROM messages WHERE session_id = ? AND role = 'user' ORDER BY seq DESC LIMIT 1",
			).get(sessionId) as { id: number; content: string } | null;
			if (latest && createHash("sha256").update(latest.content).digest("hex") === digest) {
				excludedPromptMsgId = latest.id;
				excludedPromptSessionId = sessionId;
			}
		}

		const isDispatched = loadDispatchCheck(db, opts.dispatchedMarkers);
		const flags = (sessionId: string, firstUserMsg: string) => ({
			isCurrent: sessionId === opts.currentSession,
			isDispatched: isDispatched(sessionId, firstUserMsg),
		});
		const withdrawn = withdrawnMessageIds(db);
		const parsed = parseSearchQuery(opts.query, opts.synonyms);

		if (parsed.groups.length === 0) {
			if (opts.role) {
				const conds = [...whereParts, ...(excludedPromptMsgId !== null ? ["m.id <> ?"] : [])];
				const whereSql = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
				const rows = db
					.query(
						`SELECT m.session_id as sessionId, s.harness, s.project, s.title, s.first_user_msg as firstUserMsg, m.seq, m.role,
						        COALESCE(NULLIF(m.ts, ''), s.updated_at) as ts, s.is_noise as isNoise, m.content, m.id as messageId
						 FROM messages m
						 JOIN sessions s ON s.id = m.session_id
						 ${whereSql}
						 ORDER BY s.is_noise ASC, s.updated_at DESC, m.seq DESC
						 LIMIT ?`,
					)
					.all(...filterParams, ...(excludedPromptMsgId !== null ? [excludedPromptMsgId] : []), limit * 4) as Array<{
					sessionId: string;
					harness: string;
					project: string;
					title: string;
					firstUserMsg: string;
					ts: string;
					isNoise: number;
					seq: number;
					role: string;
					content: string;
					messageId: number;
				}>;
				const dedup = new Map<string, RecallHit>();
				for (const r of rows) {
					if (dedup.has(r.sessionId)) continue;
					dedup.set(r.sessionId, {
						sessionId: r.sessionId,
						harness: r.harness,
						project: r.project,
						title: r.title,
						seq: r.seq,
						role: r.role,
						ts: r.ts,
						isNoise: r.isNoise === 1,
						...flags(r.sessionId, r.firstUserMsg),
						isWithdrawn: withdrawn.has(r.messageId),
						snippet: extractBestSnippet(r.content, [], SNIPPET_CAP),
					});
					if (dedup.size >= limit) break;
				}
				return [...dedup.values()];
			}

			const sessionWhereParts: string[] = [];
			const sessionParams: (string | number)[] = [];
			if (projKey && projKey !== "global" && !opts.allProjects) {
				sessionWhereParts.push("s.project IN (?, 'global')");
				sessionParams.push(projKey);
			}
			if (opts.harness) {
				sessionWhereParts.push("s.harness = ?");
				sessionParams.push(opts.harness);
			}
			if (sinceIso) {
				sessionWhereParts.push("s.updated_at >= ?");
				sessionParams.push(sinceIso);
			}
			if (untilIso) {
				sessionWhereParts.push("s.updated_at <= ?");
				sessionParams.push(untilIso);
			}
			if (!opts.includeNoise) {
				sessionWhereParts.push("s.is_noise = 0");
			}
			const whereSql = sessionWhereParts.length > 0 ? `WHERE ${sessionWhereParts.join(" AND ")}` : "";
			const rows = db
				.query(
					`SELECT s.id as sessionId, s.harness, s.project, s.title, s.first_user_msg as firstUserMsg, s.updated_at as ts, s.is_noise as isNoise,
					        1 as seq, 'user' as role, s.title as content
					 FROM sessions s
					 ${whereSql}
					 ORDER BY s.is_noise ASC, s.updated_at DESC
					 LIMIT ?`,
				)
				.all(...sessionParams, limit) as Array<{
				sessionId: string;
				harness: string;
				project: string;
				title: string;
				firstUserMsg: string;
				ts: string;
				isNoise: number;
				seq: number;
				role: string;
				content: string;
			}>;
			return rows.map(r => ({
				sessionId: r.sessionId,
				harness: r.harness,
				project: r.project,
				title: r.title,
				seq: r.seq,
				role: r.role,
				ts: r.ts,
				isNoise: r.isNoise === 1,
				...flags(r.sessionId, r.firstUserMsg),
				isWithdrawn: false,
				snippet: extractBestSnippet(r.content, [], SNIPPET_CAP),
			}));
		}

		// Rank on ids only, then load text for the rows that made the cut. A common word matches tens of
		// thousands of chunks, and reading each one's text just to filter it is what made a cold search slow.
		const SESSION_FILTER_CTE =
			"s AS MATERIALIZED (SELECT rowid AS session_rowid, project, is_noise, harness, updated_at FROM sessions INDEXED BY idx_sessions_filter)";
		const runChunkFts = (expr: string, rowLimit: number): RawChunkCandidate[] => {
			if (!expr.trim()) return [];
			const conds = ["chunks_fts MATCH ?", ...whereParts, ...(excludedPromptMsgId !== null ? ["m.message_id <> ?"] : [])];
			const sql = `
				WITH ${SESSION_FILTER_CTE},
				top AS MATERIALIZED (
					SELECT m.chunk_id, m.session_rowid, m.message_id, bm25(chunks_fts) AS score, s.is_noise, s.updated_at
					FROM chunks_fts f
					CROSS JOIN chunk_refs m ON m.chunk_id = f.rowid
					CROSS JOIN s ON s.session_rowid = m.session_rowid
					WHERE ${conds.join(" AND ")}
					ORDER BY s.is_noise ASC, bm25(chunks_fts) ASC, s.updated_at DESC
					LIMIT ?
				)
				SELECT m.session_id as sessionId, s.harness, s.project, s.title, s.first_user_msg as firstUserMsg, m.seq, m.role,
				       COALESCE(NULLIF(m.ts, ''), s.updated_at) as ts, s.is_noise as isNoise,
				       c.content as chunkContent, top.score as bm25Score, top.message_id as messageId
				FROM top
				CROSS JOIN message_chunks c ON c.id = top.chunk_id
				CROSS JOIN messages m ON m.id = top.message_id
				CROSS JOIN sessions s ON s.rowid = top.session_rowid
				ORDER BY top.is_noise ASC, top.score ASC, top.updated_at DESC
			`;
			const params = [expr, ...filterParams, ...(excludedPromptMsgId !== null ? [excludedPromptMsgId] : []), rowLimit];
			return db.query(sql).all(...params) as RawChunkCandidate[];
		};

		const runTitleFts = (expr: string, rowLimit: number): RawTitleCandidate[] => {
			if (!expr.trim()) return [];
			const conds = ["sessions_fts MATCH ?", ...titleWhereParts];
			const sql = `
				WITH ${SESSION_FILTER_CTE},
				top AS MATERIALIZED (
					SELECT s.session_rowid, bm25(sessions_fts) AS score, s.is_noise, s.updated_at
					FROM sessions_fts f CROSS JOIN s ON s.session_rowid = f.rowid
					WHERE ${conds.join(" AND ")}
					ORDER BY s.is_noise ASC, bm25(sessions_fts) ASC, s.updated_at DESC
					LIMIT ?
				)
				SELECT s.id as sessionId, s.harness, s.project, s.title,
				       s.first_user_msg as firstUserMsg, s.updated_at as updatedAt,
				       s.is_noise as isNoise, top.score as bm25Score
				FROM top CROSS JOIN sessions s ON s.rowid = top.session_rowid
				ORDER BY top.is_noise ASC, top.score ASC, top.updated_at DESC
			`;
			return db.query(sql).all(expr, ...titleFilterParams, rowLimit) as RawTitleCandidate[];
		};

		// Pass A: Strict FTS5 query (exact CJK bigram phrases + AND within each OR group)
		const strictGroupExprs: string[] = [];
		for (const g of parsed.groups) {
			const unitExprs = g.units.map(unitToFtsStrictExpr).filter((x): x is string => Boolean(x));
			if (unitExprs.length > 0) {
				strictGroupExprs.push(unitExprs.length === 1 ? unitExprs[0]! : `(${unitExprs.join(" AND ")})`);
			}
		}
		const strictExpr = strictGroupExprs.join(" OR ");
		const strictRows = strictExpr ? runChunkFts(strictExpr, Math.max(40, limit * 10)) : [];
		const strictTitleRows = strictExpr ? runTitleFts(strictExpr, Math.max(20, limit * 4)) : [];

		// Pass B: Relaxed Soft-AND + Prefix + Synonym expansion when Pass A doesn't saturate candidates
		const strictSessionCount = new Set([
			...strictRows.map(r => r.sessionId),
			...strictTitleRows.map(r => r.sessionId),
		]).size;
		let relaxedRows: RawChunkCandidate[] = [];
		let relaxedTitleRows: RawTitleCandidate[] = [];
		if (strictSessionCount < limit * 2) {
			const allRelaxed: string[] = [];
			for (const g of parsed.groups) {
				for (const u of g.units) {
					allRelaxed.push(...unitToFtsRelaxedTerms(u));
				}
			}
			const dedupRelaxed = [...new Set(allRelaxed)].slice(0, 32);
			if (dedupRelaxed.length > 0) {
				const relaxedExpr = dedupRelaxed.join(" OR ");
				if (relaxedExpr !== strictExpr) {
					relaxedRows = runChunkFts(relaxedExpr, Math.max(60, limit * 14));
					relaxedTitleRows = runTitleFts(relaxedExpr, Math.max(20, limit * 4));
				}
			}
		}

		// Fuse Pass A & Pass B with MaxP per session + Soft-AND quorum + RRF + Role/Project/Recency weighting
		const nowMs = Date.now();
		const rrfK = 60;
		interface ScoredSession {
			bestRow: RawChunkCandidate;
			bestChunkScore: number;
			rrfScore: number;
			matchedChunks: number;
		}
		const bySession = new Map<string, ScoredSession>();

		const scoreCandidateChunk = (row: RawChunkCandidate, passRank: number, passWeight: number): number => {
			const normChunk = normalizeSearchText(row.chunkContent);
			if (parsed.excludes.some(ex => normChunk.includes(ex))) return -1;

			// Base RRF rank signal from FTS5 BM25 ordering
			const rrf = passWeight / (rrfK + passRank + 1);

			// Soft-AND group coverage + exact phrase/identifier match signal on the winning chunk
			let bestCoverage = 0;
			let exactBonus = 0;
			for (const g of parsed.groups) {
				let hits = 0;
				let exactHits = 0;
				for (const u of g.units) {
					if (normChunk.includes(u.raw)) {
						hits++;
						exactHits++;
					} else if (u.tokens.some(t => normChunk.includes(t))) {
						hits += 0.7;
					} else if (u.synonymTokens.some(t => normChunk.includes(t))) {
						hits += 0.35;
					}
				}
				const cov = g.units.length > 0 ? hits / g.units.length : 0;
				if (cov > bestCoverage) {
					bestCoverage = cov;
					exactBonus = exactHits / Math.max(1, g.units.length);
				}
			}

			// BM25 is negative (more negative = stronger match)
			const bm25Mag = Math.min(25, Math.max(0.1, -row.bm25Score));
			let score = rrf * 100 + Math.log1p(bm25Mag) * 1.1 + bestCoverage * 2.4 + exactBonus * 1.8;

			// Gentle role preference: user verbatim statements slightly outrank verbose assistant dumps
			if (!opts.role && row.role === "user") score *= 1.12;

			// Project preference (soft multiplier so an exact global match can still beat a weak project noise hit)
			if (projKey && row.project === projKey) score *= 1.22;

			// Mild recency factor (90-day half-life, never overwhelms strong lexical match)
			const tsMs = Date.parse(row.ts);
			if (Number.isFinite(tsMs)) {
				const ageDays = Math.max(0, (nowMs - tsMs) / 86_400_000);
				score *= 0.92 + 0.08 * (1 / (1 + ageDays / 90));
			}

			if (row.isNoise === 1) score *= 0.5;
			if (isDispatched(row.sessionId, row.firstUserMsg)) score *= DISPATCHED_WEIGHT;
			if (withdrawn.has(row.messageId)) score *= WITHDRAWN_WEIGHT;
			return score;
		};

		const ingestPass = (rows: readonly RawChunkCandidate[], passWeight: number) => {
			for (let i = 0; i < rows.length; i++) {
				const row = rows[i]!;
				const chunkScore = scoreCandidateChunk(row, i, passWeight);
				if (chunkScore < 0) continue;
				const existing = bySession.get(row.sessionId);
				if (!existing) {
					bySession.set(row.sessionId, {
						bestRow: row,
						bestChunkScore: chunkScore,
						rrfScore: chunkScore,
						matchedChunks: 1,
					});
				} else {
					existing.matchedChunks++;
					if (chunkScore > existing.bestChunkScore) {
						existing.bestRow = row;
						existing.bestChunkScore = chunkScore;
					}
					// MaxP + tiny diminishing multi-chunk evidence bonus
					existing.rrfScore = existing.bestChunkScore + Math.min(0.6, Math.log1p(existing.matchedChunks - 1) * 0.25);
				}
			}
		};

		ingestPass(strictRows, 1.5);
		ingestPass(relaxedRows, 0.85);

		// Fuse session-title FTS hits (1 row per session; never multiplies across messages).
		const repMsgCache = new Map<string, { seq: number; role: string; ts: string; content: string } | null>();
		const getRepresentativeMsg = (sessionId: string): { seq: number; role: string; ts: string; content: string } | null => {
			if (repMsgCache.has(sessionId)) return repMsgCache.get(sessionId) ?? null;
			const conds = ["session_id = ?"];
			const params: (string | number)[] = [sessionId];
			if (withdrawn.size > 0) conds.push("id NOT IN (SELECT message_id FROM withdrawn_messages)");
			if (opts.role) {
				conds.push("role = ?");
				params.push(opts.role);
			}
			if (excludedPromptMsgId !== null && sessionId === excludedPromptSessionId) {
				conds.push("id <> ?");
				params.push(excludedPromptMsgId);
			}
			if (sinceIso) {
				conds.push("COALESCE(NULLIF(ts, ''), ?) >= ?");
				params.push(sinceIso, sinceIso);
			}
			if (untilIso) {
				conds.push("COALESCE(NULLIF(ts, ''), ?) <= ?");
				params.push(untilIso, untilIso);
			}
			const row = db
				.query(
					`SELECT seq, role, ts, content FROM messages
					 WHERE ${conds.join(" AND ")}
					 ORDER BY CASE WHEN role = 'user' THEN 0 ELSE 1 END, seq ASC
					 LIMIT 1`,
				)
				.get(...params) as { seq: number; role: string; ts: string; content: string } | null;
			repMsgCache.set(sessionId, row);
			return row;
		};

		const titleBoostedSessions = new Set<string>();
		const ingestTitlePass = (rows: readonly RawTitleCandidate[], passWeight: number) => {
			for (let i = 0; i < rows.length; i++) {
				const row = rows[i]!;
				if (titleBoostedSessions.has(row.sessionId)) continue;
				const titleChunkText = row.firstUserMsg
					? t(`[标题命中] ${row.title} | ${row.firstUserMsg}`, `[title match] ${row.title} | ${row.firstUserMsg}`)
					: t(`[标题命中] ${row.title}`, `[title match] ${row.title}`);
				const synthetic: RawChunkCandidate = {
					sessionId: row.sessionId,
					harness: row.harness,
					project: row.project,
					title: row.title,
					firstUserMsg: row.firstUserMsg,
					seq: 1,
					role: opts.role ?? "user",
					ts: row.updatedAt,
					isNoise: row.isNoise,
					chunkContent: row.title,
					bm25Score: row.bm25Score,
					messageId: 0,
				};
				const titleScore = scoreCandidateChunk(synthetic, i, passWeight);
				if (titleScore < 0) continue;

				const existing = bySession.get(row.sessionId);
				if (existing) {
					// Already matched on message content: give a modest title boost without duplicating the session.
					existing.rrfScore += Math.min(1.0, titleScore * 0.14);
					titleBoostedSessions.add(row.sessionId);
					continue;
				}

				const rep = getRepresentativeMsg(row.sessionId);
				if (!rep && (opts.role || (excludedPromptMsgId !== null && row.sessionId === excludedPromptSessionId))) {
					continue;
				}
				const candidate: RawChunkCandidate = {
					...synthetic,
					seq: rep?.seq ?? 1,
					role: rep?.role ?? (opts.role ?? "user"),
					ts: rep?.ts || row.updatedAt,
					chunkContent: titleChunkText,
				};
				bySession.set(row.sessionId, {
					bestRow: candidate,
					bestChunkScore: titleScore * 0.92,
					rrfScore: titleScore * 0.92,
					matchedChunks: 1,
				});
				titleBoostedSessions.add(row.sessionId);
			}
		};

		ingestTitlePass(strictTitleRows, 1.35);
		ingestTitlePass(relaxedTitleRows, 0.75);

		const ranked = [...bySession.values()].sort(
			(a, b) => b.rrfScore - a.rrfScore || b.bestRow.ts.localeCompare(a.bestRow.ts),
		);

		return ranked.slice(0, limit).map(({ bestRow }) => ({
			sessionId: bestRow.sessionId,
			harness: bestRow.harness,
			project: bestRow.project,
			title: bestRow.title,
			seq: bestRow.seq,
			role: bestRow.role,
			ts: bestRow.ts,
			isNoise: bestRow.isNoise === 1,
			...flags(bestRow.sessionId, bestRow.firstUserMsg),
			isWithdrawn: withdrawn.has(bestRow.messageId),
			snippet: extractBestSnippet(bestRow.chunkContent, parsed.highlightTerms, SNIPPET_CAP),
		}));
	} finally {
		db.close();
	}
}

function formatToolTraceBlock(trace: ToolTraceEntry, index: number): string {
	const header = `[TOOL #${index} ${trace.toolName} | ${trace.status}${trace.ts ? ` @ ${trace.ts.slice(0, 19)}` : ""}]`;
	const lines = [header];
	if (trace.argsText) lines.push(`args: ${trace.argsText}`);
	if (trace.errorText) lines.push(`error: ${trace.errorText}`);
	if (trace.outputText) lines.push(`output: ${trace.outputText}`);
	return lines.join("\n");
}

export interface ShowResult {
	ok: boolean;
	message: string;
	code?: "other_project";
	session?: Record<string, unknown>;
	messages?: Array<{ seq: number; role: string; ts: string; content: string; withdrawn?: true }>;
	tools?: ToolTraceEntry[];
}

export function showSessionWindow(dbPath: string, opts: ShowOptions): ShowResult {
	const db = openRecallDbForRead(dbPath);
	if (!db) {
		return {
			ok: false,
			message: t("尚未建立会话索引，请先运行 `clue index`。", "No session index yet; run `clue index` first."),
		};
	}
	try {
		const prefix = opts.idPrefix.trim();
		const matches = db
			.query("SELECT * FROM sessions WHERE id = ? OR id LIKE ? OR id LIKE ? ORDER BY updated_at DESC LIMIT 5")
			.all(prefix, `${prefix}%`, `%:${prefix}%`) as Array<{
			id: string;
			harness: string;
			project: string;
			cwd: string;
			title: string;
			source_path: string;
			started_at: string;
			updated_at: string;
			msg_count: number;
		}>;

		if (matches.length === 0) {
			return {
				ok: false,
				message: t(`未找到匹配 "${prefix}" 的历史会话。`, `No session matches "${prefix}".`),
			};
		}
		if (matches.length > 1 && matches[0]!.id !== prefix) {
			return {
				ok: false,
				message: t(
					`前缀 "${prefix}" 匹配到多个会话，请提供更长前缀：\n${matches.map(m => `- ${m.id} (${m.updated_at.slice(0, 10)}) ${m.title}`).join("\n")}`,
					`"${prefix}" matches multiple sessions; provide a longer prefix:\n${matches.map(m => `- ${m.id} (${m.updated_at.slice(0, 10)}) ${m.title}`).join("\n")}`,
				),
			};
		}

		const s = matches[0]!;
		const projKey = opts.project?.trim().toLowerCase() ?? "";
		if (projKey && projKey !== "global" && !opts.allProjects) {
			const sessProj = (s.project || "global").trim().toLowerCase();
			if (sessProj !== projKey && sessProj !== "global") {
				return {
					ok: false,
					code: "other_project",
					message: t(
						`会话 ${s.id} 属于其他项目（${s.project}），当前项目为 ${projKey}；如确需跨项目查看原话，请显式传 allProjects: true（CLI 传 --all-projects）。`,
						`Session ${s.id} belongs to another project (${s.project}); the current project is ${projKey}. To view it across projects, pass allProjects: true explicitly (CLI: --all-projects).`,
					),
				};
			}
		}
		interface MessageRow { id: number; seq: number; role: string; ts: string; content: string }
		let rows: MessageRow[];
		if (typeof opts.around === "number" && Number.isFinite(opts.around)) {
			const win = Math.max(1, Math.min(20, opts.window ?? 4));
			const lo = Math.max(1, opts.around - win);
			const hi = opts.around + win;
			rows = db
				.query("SELECT id, seq, role, ts, content FROM messages WHERE session_id = ? AND seq BETWEEN ? AND ? ORDER BY seq ASC")
				.all(s.id, lo, hi) as MessageRow[];
		} else {
			const offset = Math.max(0, opts.offset ?? 0);
			const limit = Math.max(1, Math.min(50, opts.limit ?? 12));
			rows = db
				.query("SELECT id, seq, role, ts, content FROM messages WHERE session_id = ? ORDER BY seq ASC LIMIT ? OFFSET ?")
				.all(s.id, limit, offset) as MessageRow[];
		}

		const withdrawn = withdrawnMessageIds(db, s.id);
		const capped = rows.map(({ id, ...message }) => {
			const r = withdrawn.has(id) ? { ...message, withdrawn: true as const } : message;
			if (opts.full || r.content.length <= SHOW_MSG_CAP) return r;
			const cpLen = [...r.content].length;
			if (cpLen <= SHOW_MSG_CAP) return r;
			return {
				...r,
				content: `${sliceCodePoints(r.content, 0, SHOW_MSG_CAP)}…[truncated; pass --full for complete text]`,
			};
		});

		let toolsNote = "";
		let visibleTools: ToolTraceEntry[] | undefined;
		const toolsByAfterSeq = new Map<number, ToolTraceEntry[]>();

		if (opts.includeTools) {
			const loaded = loadToolTraces(s, { full: opts.full });
			if (!loaded.ok) {
				toolsNote = t(
					`Tools: 不可用（${loaded.reason ?? "读取失败"}），以下展示对话正文`,
					`Tools: unavailable (${loaded.reason ?? "failed to read"}); showing conversation messages only`,
				);
			} else {
				const shownSeqs = new Set(capped.map(m => m.seq));
				const includePreFirst = capped.length > 0 && capped[0]!.seq === 1;
				visibleTools = loaded.traces.filter(t => shownSeqs.has(t.afterSeq) || (includePreFirst && t.afterSeq === 0));
				for (const t of visibleTools) {
					const bucket = toolsByAfterSeq.get(t.afterSeq);
					if (bucket) bucket.push(t);
					else toolsByAfterSeq.set(t.afterSeq, [t]);
				}
				toolsNote = `Tools: ${visibleTools.length}/${loaded.traces.length} calls (on-demand from raw log)`;
			}
		}

		const headerLines = [
			`=== Session ${s.id} ===`,
			`Harness: ${s.harness} | Project: ${s.project} | Messages: ${s.msg_count} | Updated: ${s.updated_at}`,
			`Title: ${s.title}`,
			...(toolsNote ? [toolsNote] : []),
			"",
		];
		const header = headerLines.join("\n");

		let toolCounter = 0;
		const blocks: string[] = [];
		const preTools = toolsByAfterSeq.get(0);
		if (preTools && preTools.length > 0) {
			for (const t of preTools) blocks.push(formatToolTraceBlock(t, ++toolCounter));
		}
		for (const m of capped) {
			blocks.push(`[#${m.seq} ${m.role.toUpperCase()}${"withdrawn" in m ? ` · ${withdrawnLabel()}` : ""}${m.ts ? ` @ ${m.ts.slice(0, 19)}` : ""}]\n${m.content}`);
			const afterTools = toolsByAfterSeq.get(m.seq);
			if (afterTools && afterTools.length > 0) {
				for (const t of afterTools) blocks.push(formatToolTraceBlock(t, ++toolCounter));
			}
		}
		const body = blocks.join("\n\n---\n\n");

		return {
			ok: true,
			message: `${header}${body}`,
			session: s,
			messages: capped,
			...(visibleTools ? { tools: visibleTools } : {}),
		};
	} finally {
		db.close();
	}
}
