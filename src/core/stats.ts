import { existsSync, readFileSync } from "node:fs";
import type { CluePaths } from "./config.ts";
import { atomicWriteFileSync, withMemoryLock } from "./lock.ts";

/**
 * Local telemetry kept OUT of git (`stats.json`): explicit lookup hits per ledger row and
 * the last time each harness actually invoked clue. Losing this file only loses telemetry.
 */
export interface HitStat {
	count: number;
	lastAt: string;
}

export interface SessionReadRecord {
	memoryIds: number[];
	updatedAt: string;
}

interface StatsFile {
	hits: Record<string, HitStat>;
	harnessSeen: Record<string, string>;
	sessionReads?: Record<string, SessionReadRecord>;
}

const MAX_TRACKED_SESSIONS = 24;

function readStats(paths: CluePaths): StatsFile {
	if (!existsSync(paths.statsPath)) return { hits: {}, harnessSeen: {}, sessionReads: {} };
	try {
		const raw = JSON.parse(readFileSync(paths.statsPath, "utf8")) as Partial<StatsFile>;
		return { hits: raw.hits ?? {}, harnessSeen: raw.harnessSeen ?? {}, sessionReads: raw.sessionReads ?? {} };
	} catch {
		return { hits: {}, harnessSeen: {}, sessionReads: {} };
	}
}

function updateStats(paths: CluePaths, mutate: (s: StatsFile) => void): void {
	try {
		// Short lock timeout prevents lost updates across concurrent panes while never blocking reads.
		withMemoryLock(
			paths.statsLockPath,
			() => {
				const s = readStats(paths);
				mutate(s);
				atomicWriteFileSync(paths.statsPath, `${JSON.stringify(s)}\n`);
			},
			1000,
		);
	} catch {
		// Telemetry must never break a read path.
	}
}

export function readHitStats(paths: CluePaths): Record<string, HitStat> {
	return readStats(paths).hits;
}

/** Record explicit lookups (search results actually shown to a model). Keys look like `mem:3`. */
export function recordHits(paths: CluePaths, keys: readonly string[], at = new Date().toISOString()): void {
	if (keys.length === 0) return;
	updateStats(paths, s => {
		for (const k of keys) {
			const prev = s.hits[k];
			s.hits[k] = { count: (prev?.count ?? 0) + 1, lastAt: at };
		}
	});
}

export function mergeLegacyHits(paths: CluePaths, legacy: Record<string, HitStat>): void {
	updateStats(paths, s => {
		for (const [k, v] of Object.entries(legacy)) {
			if (!v.count) continue;
			const prev = s.hits[k];
			s.hits[k] = {
				count: (prev?.count ?? 0) + v.count,
				lastAt: [prev?.lastAt ?? "", v.lastAt].sort().pop() ?? "",
			};
		}
	});
}

export function noteHarnessSeen(paths: CluePaths, harness: string, at = new Date().toISOString()): void {
	if (!harness) return;
	const prev = readStats(paths).harnessSeen[harness];
	// Throttle writes: one update per 10 minutes is plenty for liveness checks.
	if (prev && Date.parse(at) - Date.parse(prev) < 10 * 60 * 1000) return;
	updateStats(paths, s => {
		const cur = s.harnessSeen[harness];
		if (!cur || at > cur) s.harnessSeen[harness] = at;
	});
}

export function readHarnessSeen(paths: CluePaths): Record<string, string> {
	return readStats(paths).harnessSeen;
}

/**
 * Quietly record which memory IDs were explicitly expanded or matched in a session so
 * `memory_trace` / `clue trace` can answer "which old memory influenced you?" on demand.
 */
export function recordSessionReads(
	paths: CluePaths,
	session: string | undefined,
	memoryIds: readonly number[],
	at = new Date().toISOString(),
): void {
	const sid = session?.trim() ?? "";
	const cleanIds = memoryIds.filter(n => Number.isInteger(n) && n > 0);
	if (!sid || cleanIds.length === 0) return;
	updateStats(paths, s => {
		const map = s.sessionReads ?? {};
		const prev = map[sid];
		const merged = [...new Set([...(prev?.memoryIds ?? []), ...cleanIds])].slice(-60);
		map[sid] = { memoryIds: merged, updatedAt: at };
		const keys = Object.keys(map);
		if (keys.length > MAX_TRACKED_SESSIONS) {
			keys.sort((a, b) => (map[b]?.updatedAt ?? "").localeCompare(map[a]?.updatedAt ?? ""));
			for (const stale of keys.slice(MAX_TRACKED_SESSIONS)) delete map[stale];
		}
		s.sessionReads = map;
	});
}

export function readSessionReadIds(paths: CluePaths, session?: string): number[] {
	const sid = session?.trim() ?? "";
	if (!sid) return [];
	return readStats(paths).sessionReads?.[sid]?.memoryIds ?? [];
}
