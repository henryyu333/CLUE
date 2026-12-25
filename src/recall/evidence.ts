import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { isWindowsDrivePath } from "../core/project.ts";
import type { SqlDatabase } from "../core/sqlite.ts";
import { openRecallDbForRead, withdrawnMessageIds } from "./db.ts";
import { loadDispatchCheck } from "./dispatch.ts";
import type { ObservedSession, ToolObservation } from "./observations.ts";
import { makeAnchorExcerpt } from "./parsers/common.ts";
import { formatErrorHistory, queryErrorHistory } from "./recurrence.ts";
import { parseRelativeDate, sessionLabel, WITHDRAWN_LABEL } from "./search.ts";
import { TOOL_HARNESSES, toPosixPath } from "./tool-records.ts";

export interface EvidenceScope {
	project: string | null;
	allProjects?: boolean;
	harness?: string;
	includeNoise?: boolean;
	since?: string;
	until?: string;
	limit?: number;
}

interface SessionFilter {
	where: string;
	params: (string | number)[];
}

function sessionFilter(scope: EvidenceScope): SessionFilter {
	const where = [`s.harness IN (${TOOL_HARNESSES.map(() => "?").join(",")})`];
	const params: (string | number)[] = [...TOOL_HARNESSES];
	if (!scope.includeNoise) where.push("s.is_noise = 0");
	if (!scope.allProjects) {
		where.push("s.project IN (?, 'global')");
		params.push(scope.project || "global");
	}
	if (scope.harness) {
		where.push("s.harness = ?");
		params.push(scope.harness);
	}
	return { where: where.join(" AND "), params };
}

function openEvidence(dbPath: string, scope: EvidenceScope, warnings: string[]): SqlDatabase | null {
	const db = openRecallDbForRead(dbPath);
	if (!db) {
		warnings.push("尚无会话索引；先运行 clue index。");
		return null;
	}
	const { where, params } = sessionFilter(scope);
	const missing = db
		.query<{ n: number }>(`SELECT COUNT(*) AS n FROM sessions s WHERE ${where} AND s.tools_indexed = 0`)
		.get(...params)!.n;
	if (missing) warnings.push(`${missing} 场会话没有可用的工具记录（原始日志已删除、来自迁移包，或读取失败）。`);
	return db;
}

function inWindow(ts: string, since: string | null, until: string | null): boolean {
	if (!since && !until) return true;
	return Boolean(ts) && (!since || ts >= since) && (!until || ts <= until);
}

/** Sessions in scope that recorded at least one error, with every shell command they ran, in log order. */
export function* observedSessions(dbPath: string, scope: EvidenceScope, warnings: string[]): Generator<ObservedSession> {
	const db = openEvidence(dbPath, scope, warnings);
	if (!db) return;
	try {
		const { where, params } = sessionFilter(scope);
		const since = parseRelativeDate(scope.since);
		const until = parseRelativeDate(scope.until);
		const rows = db
			.query<{ id: string; project: string; harness: string; first: string }>(
				`SELECT s.id, s.project, s.harness, s.first_user_msg AS first FROM sessions s
				 WHERE ${where} AND s.id IN (SELECT session_id FROM tool_events WHERE error IS NOT NULL)
				 ORDER BY s.updated_at DESC, s.id`,
			)
			.all(...params);
		const eventsOf = db.query<ToolObservation>(
			`SELECT seq, ts, command, exit_code AS exitCode, error, event_id AS eventId
			 FROM tool_events WHERE session_id = ? AND command IS NOT NULL ORDER BY id`,
		);
		for (const row of rows) {
			const events = eventsOf.all(row.id).filter(e => inWindow(e.ts, since, until));
			if (!events.length) continue;
			const hash = createHash("sha256");
			hash.update(row.first);
			for (const e of events) hash.update(JSON.stringify([e.ts, e.command, e.exitCode, e.error]));
			yield { sessionId: row.id, harness: row.harness, project: row.project, events, fingerprint: hash.digest("hex") };
		}
	} finally {
		db.close();
	}
}

export function errorHistoryReport(dbPath: string, query: string, scope: EvidenceScope, json: boolean): string {
	if (!query.trim()) throw new Error("请提供待核对的报错文本。");
	const warnings: string[] = [];
	const matched = queryErrorHistory(observedSessions(dbPath, scope, warnings), query.trim());
	const hits = scope.limit === undefined ? matched : matched.slice(0, Math.max(1, Math.floor(scope.limit)));
	if (json) return JSON.stringify({ hits, warnings }, null, 2);
	return [formatErrorHistory(hits), ...warnings].join("\n");
}

/* -------------------------------- file history ------------------------------- */

export interface FileHistoryHit {
	sessionId: string;
	harness: string;
	project: string;
	title: string;
	isNoise: boolean;
	isDispatched: boolean;
	paths: string[];
	edits: number;
	firstSeq: number;
	lastSeq: number;
	lastAt: string;
	/** User messages the edits followed, oldest first. */
	requests: Array<{ seq: number; text: string; withdrawn?: true }>;
}

function findRepoRoot(start: string): string | null {
	for (let dir = start; ; ) {
		if (existsSync(join(dir, ".git"))) return dir;
		const parent = dirname(dir);
		if (parent === dir) return null;
		dir = parent;
	}
}

/**
 * Turn the requested file into a lowercase path suffix. Inside a repository the suffix is relative to
 * its root, so edits made in another worktree of the same project still match.
 */
function fileSuffix(file: string, cwd: string): string {
	const input = toPosixPath(file.trim()).replace(/^(?:\.\/)+/, "");
	const absolute = isAbsolute(input) || isWindowsDrivePath(input);
	const full = absolute ? input : toPosixPath(resolve(cwd, input));
	if (!absolute && !existsSync(full)) return input.toLowerCase();
	const root = findRepoRoot(dirname(full));
	const base = root ? `${toPosixPath(root).replace(/\/+$/, "")}/` : "";
	return (base && full.startsWith(base) ? full.slice(base.length) : full).toLowerCase();
}

/** Sessions that modified a file, newest first. `total` counts every match, including those beyond the limit. */
export function queryFileHistory(
	dbPath: string,
	file: string,
	cwd: string,
	scope: EvidenceScope & { dispatchedMarkers?: readonly string[] },
	warnings: string[],
): { total: number; hits: FileHistoryHit[] } {
	const suffix = fileSuffix(file, cwd);
	if (!suffix || suffix.endsWith("/")) throw new Error("请提供具体的文件路径。");
	// Delegated sub-sessions often make the actual edits, so they count here even though recall hides them.
	const fullScope = { ...scope, includeNoise: true };
	const db = openEvidence(dbPath, fullScope, warnings);
	if (!db) return { total: 0, hits: [] };
	try {
		const { where, params } = sessionFilter(fullScope);
		const since = parseRelativeDate(scope.since);
		const until = parseRelativeDate(scope.until);
		const rows = db
			.query<{ sessionId: string; harness: string; project: string; title: string; isNoise: number; first: string; seq: number; ts: string; path: string }>(
				`SELECT s.id AS sessionId, s.harness, s.project, s.title, s.is_noise AS isNoise, s.first_user_msg AS first,
				        e.seq, COALESCE(NULLIF(e.ts, ''), s.updated_at) AS ts, e.path
				 FROM tool_events e JOIN sessions s ON s.id = e.session_id
				 WHERE e.file_name = ? AND ${where} ORDER BY e.id`,
			)
			.all(suffix.slice(suffix.lastIndexOf("/") + 1), ...params)
			.filter(row => {
				const path = row.path.toLowerCase();
				return (path === suffix || path.endsWith(`/${suffix}`)) && inWindow(row.ts, since, until);
			});
		const isDispatched = loadDispatchCheck(db, scope.dispatchedMarkers);
		const bySession = new Map<string, { hit: FileHistoryHit; seqs: Set<number> }>();
		for (const row of rows) {
			let entry = bySession.get(row.sessionId);
			if (!entry) {
				const { sessionId, harness, project, title } = row;
				entry = {
					hit: {
						sessionId, harness, project, title, isNoise: row.isNoise === 1, isDispatched: isDispatched(sessionId, row.first),
						paths: [], edits: 0, firstSeq: row.seq, lastSeq: row.seq, lastAt: row.ts, requests: [],
					},
					seqs: new Set(),
				};
				bySession.set(row.sessionId, entry);
			}
			const { hit, seqs } = entry;
			hit.edits++;
			hit.firstSeq = Math.min(hit.firstSeq, row.seq);
			hit.lastSeq = Math.max(hit.lastSeq, row.seq);
			if (row.ts > hit.lastAt) hit.lastAt = row.ts;
			if (!hit.paths.includes(row.path)) hit.paths.push(row.path);
			seqs.add(row.seq);
		}
		const limit = Math.max(1, Math.min(30, Math.floor(scope.limit ?? 8)));
		const picked = [...bySession.values()].sort((a, b) => b.hit.lastAt.localeCompare(a.hit.lastAt)).slice(0, limit);
		const requestFor = db.query<{ id: number; seq: number; content: string }>(
			"SELECT id, seq, content FROM messages WHERE session_id = ? AND role = 'user' AND seq <= ? ORDER BY seq DESC LIMIT 1",
		);
		for (const { hit, seqs } of picked) {
			const withdrawn = withdrawnMessageIds(db, hit.sessionId);
			const seen = new Map<number, FileHistoryHit["requests"][number]>();
			for (const seq of [...seqs].sort((a, b) => a - b)) {
				const request = requestFor.get(hit.sessionId, seq);
				if (!request) continue;
				seen.set(request.seq, {
					seq: request.seq, text: makeAnchorExcerpt(request.content), ...(withdrawn.has(request.id) ? { withdrawn: true } : {}),
				});
			}
			hit.requests = [...seen.values()];
		}
		return { total: bySession.size, hits: picked.map(entry => entry.hit) };
	} finally {
		db.close();
	}
}

const REQUESTS_SHOWN = 3;

export function fileHistoryReport(
	dbPath: string,
	file: string,
	cwd: string,
	scope: EvidenceScope & { dispatchedMarkers?: readonly string[]; currentSession?: string },
	json: boolean,
): string {
	if (!file.trim()) throw new Error("请提供要查询的文件路径。");
	const warnings: string[] = [];
	const { total, hits } = queryFileHistory(dbPath, file.trim(), cwd, scope, warnings);
	if (json) return JSON.stringify({ file: file.trim(), total, hits, warnings }, null, 2);
	if (hits.length === 0) {
		const hint = scope.project && !scope.allProjects ? "默认只查本项目与全局会话，跨项目需显式放开。" : "";
		return [`没有会话记录修改过 ${file.trim()}（不含在命令或脚本里改动的情况）。${hint}`, ...warnings].join("\n");
	}
	const shown = hits.length < total ? `，以下是最近 ${hits.length} 场` : "";
	const lines = [`${total} 场会话修改过 ${file.trim()}${shown}，按最近修改排列（不含在命令或脚本里改动的情况）：`];
	for (const hit of hits) {
		const range = hit.firstSeq === hit.lastSeq ? `#${hit.firstSeq}` : `#${hit.firstSeq}–#${hit.lastSeq}`;
		lines.push(
			"",
			sessionLabel({ ...hit, isCurrent: hit.sessionId === scope.currentSession }, `修改 ${hit.edits} 次 ${range}`, hit.lastAt),
			`  标题: ${hit.title}`,
			`  文件: ${hit.paths.join("、")}`,
		);
		for (const request of hit.requests.slice(-REQUESTS_SHOWN)) lines.push(`  起因: #${request.seq} ${request.withdrawn ? `（${WITHDRAWN_LABEL}）` : ""}${request.text}`);
		if (hit.requests.length > REQUESTS_SHOWN) lines.push(`  另有 ${hit.requests.length - REQUESTS_SHOWN} 条更早的相关提问`);
	}
	return [...lines, ...(warnings.length ? ["", ...warnings] : [])].join("\n");
}
