import { existsSync, readFileSync } from "node:fs";
import type { BootRecord } from "./boot-record.ts";
import type { CluePaths } from "./config.ts";
import { atomicWriteFileSync, withMemoryLock } from "./lock.ts";

/** Local telemetry kept OUT of git (`stats.json`); losing this file only loses telemetry. */
export interface HitStat { count: number; lastAt: string; }

interface UsageRecord {
	matchedIds?: number[];
	expandedIds?: number[];
	updatedAt?: string;
	titles?: Record<string, string>;
}

export interface SessionReadRecord extends UsageRecord {
	/** Legacy v0.1.5 combined search+expand IDs; new lookups never append here. */
	memoryIds: number[];
	updatedAt: string;
	boot?: BootRecord;
}

interface StatsFile {
	hits: Record<string, HitStat>;
	harnessSeen: Record<string, string>;
	sessionReads: Record<string, SessionReadRecord>;
	unattributedReads?: UsageRecord;
}

export interface SessionUsage {
	matchedIds: number[];
	expandedIds: number[];
	legacyIds: number[];
	titles?: Record<string, string>;
}
export type LookupItem = { id: number; title?: string };
export interface RecordLookupUsageOptions {
	session?: string;
	matched?: readonly LookupItem[];
	expanded?: readonly LookupItem[];
	at?: string;
}

type Dict<T> = Record<string, T>;
const MAX_TRACKED_SESSIONS = 24;

function own<T>(obj: unknown, key: string): T | undefined {
	return obj && typeof obj === "object" && Object.prototype.hasOwnProperty.call(obj, key)
		? (obj as Dict<T>)[key]
		: undefined;
}

function asMap<T>(value: unknown): Dict<T> {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Dict<T>) : {};
}

function setOwn<T>(obj: Dict<T>, key: string, value: NoInfer<T>): void {
	Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
}

function mergeIds(...lists: unknown[]): number[] {
	const out: number[] = [];
	const seen = new Set<number>();
	for (const list of lists) {
		if (!Array.isArray(list)) continue;
		for (const raw of list) {
			const id = typeof raw === "number" ? raw : Number.NaN;
			if (!Number.isInteger(id) || id <= 0 || seen.has(id)) continue;
			seen.add(id);
			out.push(id);
		}
	}
	return out;
}

function titlesOf(value: unknown): Dict<string> | undefined {
	const out: Dict<string> = {};
	if (value && typeof value === "object" && !Array.isArray(value)) {
		for (const [k, v] of Object.entries(value)) {
			if (typeof v === "string" && v.length > 0) setOwn(out, k, v);
		}
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

function emptyStats(): StatsFile {
	return { hits: {}, harnessSeen: {}, sessionReads: {} };
}

function readStats(paths: CluePaths): StatsFile {
	if (!existsSync(paths.statsPath)) return emptyStats();
	try {
		const raw = JSON.parse(readFileSync(paths.statsPath, "utf8")) as Partial<StatsFile> | null;
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return emptyStats();
		return {
			hits: asMap<HitStat>(raw.hits),
			harnessSeen: asMap<string>(raw.harnessSeen),
			sessionReads: asMap<SessionReadRecord>(raw.sessionReads),
			unattributedReads: raw.unattributedReads && typeof raw.unattributedReads === "object" && !Array.isArray(raw.unattributedReads)
				? raw.unattributedReads
				: undefined,
		};
	} catch {
		return emptyStats();
	}
}

function updateStats(paths: CluePaths, mutate: (s: StatsFile) => void): void {
	try {
		// Short lock timeout prevents lost updates across concurrent panes while never blocking reads.
		withMemoryLock(paths.statsLockPath, () => {
			const s = readStats(paths);
			mutate(s);
			atomicWriteFileSync(paths.statsPath, `${JSON.stringify(s)}\n`);
		}, 1000);
	} catch {
		// Telemetry must never break a read path.
	}
}

function evictSessions(map: Dict<SessionReadRecord>, keepSid: string): void {
	const keys = Object.keys(map);
	if (keys.length <= MAX_TRACKED_SESSIONS) return;
	const stamp = (key: string) => {
		const at = own<SessionReadRecord>(map, key)?.updatedAt;
		return typeof at === "string" ? at : "";
	};
	keys.sort((a, b) => stamp(a).localeCompare(stamp(b)) || a.localeCompare(b));
	let excess = keys.length - MAX_TRACKED_SESSIONS;
	for (const key of keys) {
		if (excess <= 0) break;
		if (key === keepSid) continue;
		delete map[key];
		excess--;
	}
}

function sessionSlot(s: StatsFile, sid: string): Partial<SessionReadRecord> {
	const raw = own<SessionReadRecord>(s.sessionReads, sid);
	return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
}

export function readHitStats(paths: CluePaths): Record<string, HitStat> {
	return readStats(paths).hits;
}

export function mergeLegacyHits(paths: CluePaths, legacy: Record<string, HitStat>): void {
	updateStats(paths, s => {
		for (const [k, v] of Object.entries(legacy)) {
			if (!v.count) continue;
			const prev = own<HitStat>(s.hits, k);
			setOwn(s.hits, k, { count: (prev?.count ?? 0) + v.count, lastAt: [prev?.lastAt ?? "", v.lastAt].sort().pop() ?? "" });
		}
	});
}

export function noteHarnessSeen(paths: CluePaths, harness: string, at = new Date().toISOString()): void {
	if (!harness) return;
	const prev = own<string>(readStats(paths).harnessSeen, harness);
	// Throttle writes: one update per 10 minutes is plenty for liveness checks.
	if (prev && Date.parse(at) - Date.parse(prev) < 10 * 60 * 1000) return;
	updateStats(paths, s => {
		const cur = own<string>(s.harnessSeen, harness);
		if (!cur || at > cur) setOwn(s.harnessSeen, harness, at);
	});
}

export function readHarnessSeen(paths: CluePaths): Record<string, string> {
	return readStats(paths).harnessSeen;
}

/**
 * Record one lookup in a single stats transaction:
 * matches (search) never weigh hits; explicit expands weigh at most once per real session;
 * missing sessions go to an unattributed bucket and never weigh hits. First title per ID sticks.
 */
export function recordLookupUsage(paths: CluePaths, opts: RecordLookupUsageOptions = {}): void {
	const sid = opts.session?.trim() ?? "";
	const at = opts.at?.trim() || new Date().toISOString();
	if (!opts.matched?.length && !opts.expanded?.length) return;
	updateStats(paths, s => {
		const prev = sid ? sessionSlot(s, sid) : s.unattributedReads ?? {};
		const matched = new Set(mergeIds(prev.matchedIds));
		const expanded = new Set(mergeIds(prev.expandedIds));
		const titles = titlesOf(prev.titles) ?? {};
		const freshExpanded: number[] = [];
		for (const [items, seen] of [[opts.matched, matched], [opts.expanded, expanded]] as const) {
			if (!items) continue;
			for (const { id, title } of items) {
				if (!Number.isSafeInteger(id) || id < 1) continue;
				if (title && !titles[id]) titles[id] = title;
				if (sid && seen === expanded && !seen.has(id)) freshExpanded.push(id);
				seen.add(id);
			}
		}
		const usage = { matchedIds: [...matched], expandedIds: [...expanded], updatedAt: at, titles };
		if (!sid) {
			s.unattributedReads = usage;
			return;
		}
		const slot = sessionSlot(s, sid);
		setOwn(s.sessionReads, sid, { ...slot, ...usage, memoryIds: mergeIds(slot.memoryIds) });
		for (const id of freshExpanded) {
			const key = `mem:${id}`;
			const prevHit = own<HitStat>(s.hits, key);
			const count = typeof prevHit?.count === "number" && Number.isFinite(prevHit.count) ? prevHit.count : 0;
			setOwn(s.hits, key, { count: count + 1, lastAt: at });
		}
		evictSessions(s.sessionReads, sid);
	});
}

/** Persist the actual boot receipt without disturbing reads/usage in the same session. */
export function recordSessionBoot(paths: CluePaths, session: string, boot: BootRecord): void {
	const sid = typeof session === "string" ? session.trim() : "";
	if (!sid) return;
	const at = boot.at || new Date().toISOString();
	updateStats(paths, s => {
		const prev = sessionSlot(s, sid);
		setOwn(s.sessionReads, sid, { ...prev, memoryIds: mergeIds(prev.memoryIds), updatedAt: at, boot });
		evictSessions(s.sessionReads, sid);
	});
}

export function readSessionBoot(paths: CluePaths, session?: string): BootRecord | undefined {
	const sid = session?.trim() ?? "";
	if (!sid) return undefined;
	const boot = sessionSlot(readStats(paths), sid).boot;
	return boot && typeof boot === "object" && !Array.isArray(boot) ? boot : undefined;
}

function usageFrom(raw: UsageRecord & { memoryIds?: number[] } | undefined, withLegacy: boolean): SessionUsage {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { matchedIds: [], expandedIds: [], legacyIds: [] };
	const matchedIds = mergeIds(raw.matchedIds);
	const expandedIds = mergeIds(raw.expandedIds);
	const legacyIds = withLegacy ? mergeIds(raw.memoryIds) : [];
	const titles = titlesOf(raw.titles);
	return titles ? { matchedIds, expandedIds, legacyIds, titles } : { matchedIds, expandedIds, legacyIds };
}

export function readSessionUsage(paths: CluePaths, session?: string): SessionUsage {
	const sid = session?.trim() ?? "";
	const stats = readStats(paths);
	return sid ? usageFrom(sessionSlot(stats, sid), true) : usageFrom(stats.unattributedReads, false);
}

/**
 * Resolve explicit unqualified CLI trace session to a stored `harness:raw` key:
 * exact raw match wins, then a unique qualified key ending `:${session}`, else return input.
 * Qualified keys (containing `:`) return unchanged without reading stats.
 */
export function resolveTraceSession(paths: CluePaths, session?: string): string {
	const sid = session?.trim() ?? "";
	if (!sid) return "";
	if (sid.includes(":")) return sid;
	const keys = Object.keys(readStats(paths).sessionReads);
	if (keys.includes(sid)) return sid;
	const matches = keys.filter(key => key.endsWith(`:${sid}`));
	return matches.length === 1 ? matches[0]! : sid;
}
