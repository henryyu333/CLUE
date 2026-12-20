import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { openRecallDbForRead } from "./db.ts";
import { parseRelativeDate } from "./search.ts";
import { extractFileEvents } from "./file-events.ts";
import { readSqlEvents } from "./sql-events.ts";
import { openSqlite, type SqlDatabase } from "../core/sqlite.ts";
import { BUILTIN_RECALL_PARSERS, readAgyTranscriptLines, readLinesFlexible, type SourceUnit } from "./parsers.ts";
import type { ObservedSession } from "./observations.ts";
import { formatErrorHistory, queryErrorHistory } from "./recurrence.ts";

interface EvidenceScope {
	project: string | null;
	allProjects?: boolean;
	harness?: string;
	includeNoise?: boolean;
	homeDir?: string;
	since?: string;
	until?: string;
	limit?: number;
}

interface SourceRow {
	id: string;
	project: string;
	harness: string;
	path: string;
	mtime: number;
	size: number;
	first: string;
}

const supported = ["omp", "pi", "claude", "codex", "agy", "opencode", "hermes"];

/** The index selects sessions; only current, locally discovered files can supply command evidence. */
export function* observedSessions(dbPath: string, scope: EvidenceScope, warnings: string[]): Generator<ObservedSession> {
	const db = openRecallDbForRead(dbPath);
	if (!db) {
		warnings.push("尚无会话索引；先运行 clue index。");
		return;
	}
	let rows: SourceRow[];
	try {
		const where: string[] = ["s.harness IN (" + supported.map(() => "?").join(",") + ")"];
		const params = [...supported];
		if (!scope.includeNoise) where.push("s.is_noise = 0");
		if (!scope.allProjects) {
			where.push("s.project IN (?, 'global')");
			params.push(scope.project || "global");
		}
		if (scope.harness) {
			where.push("s.harness = ?");
			params.push(scope.harness);
		}
		rows = db.query<SourceRow>(`SELECT s.id, s.project, s.harness, s.source_path AS path,
			i.mtime_ms AS mtime, i.size_bytes AS size, s.first_user_msg AS first
			FROM sessions s LEFT JOIN index_sources i ON i.source_key = s.source_key
			WHERE ${where.join(" AND ")} ORDER BY s.updated_at DESC, s.id`).all(...params);
	} finally {
		db.close();
	}
	const home = scope.homeDir ?? homedir();
	const since = parseRelativeDate(scope.since);
	const until = parseRelativeDate(scope.until);
	const sources = new Map<string, Map<string, SourceUnit>>();
	let missing = 0;
	let stale = 0;
	let unreadable = 0;
	const connections = new Map<string, SqlDatabase>();
	try {
		for (const row of rows) {
			if (!row.id.startsWith(`${row.harness}:`)) continue;
			let units = sources.get(row.harness);
			if (!units) {
				const parser = BUILTIN_RECALL_PARSERS.find(p => p.name === row.harness)!;
				units = new Map(parser.discover(home).map(u => [u.path, u]));
				sources.set(row.harness, units);
			}
			const source = units.get(row.path);
			if (!source) { missing++; continue; }
			const sql = row.harness === "hermes" || row.harness === "opencode";
			if (!sql && (source.mtimeMs !== row.mtime || source.sizeBytes !== row.size)) { stale++; continue; }
			let events;
			try {
				if (sql) {
					let connection = connections.get(source.path);
					if (!connection) {
						connection = openSqlite(source.path, { readonly: true });
						connections.set(source.path, connection);
						connection.exec("PRAGMA busy_timeout = 3000;");
					}
					events = readSqlEvents(connection, row.harness, row.id);
				} else {
					const lines = row.harness === "agy" ? readAgyTranscriptLines(source.path) : readLinesFlexible(source.path);
					events = extractFileEvents(row.harness, lines);
				}
			} catch {
				unreadable++;
				continue;
			}
			if (since || until) {
				events = events.filter(e => e.ts && (!since || e.ts >= since) && (!until || e.ts <= until));
			}
			if (!events.length) continue;
			const hash = createHash("sha256");
			hash.update(row.first);
			for (const e of events) hash.update(JSON.stringify([e.ts, e.command, e.exitCode, e.error]));
			yield { sessionId: row.id, harness: row.harness, project: row.project, events, fingerprint: hash.digest("hex") };
		}
	} finally {
		for (const connection of connections.values()) connection.close();
	}
	if (missing) warnings.push(`${missing} 场原始工具记录不可用。`);
	if (stale) warnings.push(`${stale} 场来源有变化，需运行 clue index 刷新后核对。`);
	if (unreadable) warnings.push(`${unreadable} 场工具记录读取失败。`);
}

export function errorHistoryReport(dbPath: string, query: string, scope: EvidenceScope, json: boolean): string {
	if (!query.trim()) throw new Error("请提供待核对的报错文本。");
	const warnings: string[] = [];
	const matched = queryErrorHistory(observedSessions(dbPath, scope, warnings), query.trim());
	const hits = scope.limit === undefined ? matched : matched.slice(0, Math.max(1, Math.floor(scope.limit)));
	if (json) return JSON.stringify({ hits, warnings }, null, 2);
	return [formatErrorHistory(hits), ...warnings].join("\n");
}
