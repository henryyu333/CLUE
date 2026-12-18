import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BootRecord } from "../src/core/boot-record.ts";
import type { CluePaths } from "../src/core/config.ts";
import {
	ensureClueStorage,
	getMemoriesByIds,
	loadClueConfig,
	readHitStats,
	readSessionBoot,
	readSessionUsage,
	recordLookupUsage,
	recordSessionBoot,
	resolveTraceSession,
	searchMemories,
} from "../src/core/index.ts";

function makeStore() {
	const dir = mkdtempSync(join(tmpdir(), "clue-usage-"));
	const config = { ...loadClueConfig(dir), readOnlyGuard: false };
	const paths = ensureClueStorage(config);
	return { paths, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function seed(paths: CluePaths, items: Array<{ id: number; title: string; body?: string }>): void {
	const lines = items.map(item => JSON.stringify({
		id: item.id,
		scope: "demo",
		kind: "decision",
		title: item.title,
		body: item.body ?? `body for ${item.id}`,
		tags: [`tag${item.id}`],
		pinned: false,
		status: "active",
		source: "",
		created_at: "2026-12-01T00:00:00.000Z",
		updated_at: "2026-12-01T00:00:00.000Z",
	}));
	writeFileSync(paths.memoriesPath, `${lines.join("\n")}\n`, "utf8");
}

function bootAt(at: string, overrides: Partial<BootRecord> = {}): BootRecord {
	return {
		at,
		project: "demo",
		mode: "normal",
		channel: "hook",
		revision: null,
		chars: 12,
		coreIds: [1],
		indexIds: [],
		visibleHash: "hash",
		truncated: false,
		...overrides,
	};
}

describe("v0.1.6 session usage tracking", () => {
	test("separates search matches from explicit expands, dedupes per session, and keeps first titles", () => {
		const { paths, cleanup } = makeStore();
		try {
			seed(paths, [
				{ id: 1, title: "Alpha first unique" },
				{ id: 2, title: "Beta second unique" },
			]);

			// Search returns record matches but never weight hits.
			expect(searchMemories(paths, { query: "alpha", scope: "demo", session: "sess-a" }).map(m => m.id)).toEqual([1]);
			searchMemories(paths, { query: "alpha", scope: "demo", session: "sess-a" });
			expect(readHitStats(paths)["mem:1"]).toBeUndefined();
			expect(readSessionUsage(paths, "sess-a")).toEqual({
				matchedIds: [1],
				expandedIds: [],
				legacyIds: [],
				titles: { "1": "Alpha first unique" },
			});

			// Explicit expansion weighs once per real session across repeated calls.
			getMemoriesByIds(paths, [1], true, "sess-a");
			getMemoriesByIds(paths, [1], true, "sess-a");
			getMemoriesByIds(paths, [1], true, "sess-a");
			expect(readHitStats(paths)["mem:1"]?.count).toBe(1);
			expect(readHitStats(paths)["mem:2"]).toBeUndefined();
			const afterExpand = readSessionUsage(paths, "sess-a");
			expect(afterExpand.matchedIds).toEqual([1]);
			expect(afterExpand.expandedIds).toEqual([1]);

			// Another session weighs once more and tracks its own reads.
			getMemoriesByIds(paths, [1, 2], true, "sess-b");
			expect(readHitStats(paths)["mem:1"]?.count).toBe(2);
			expect(readHitStats(paths)["mem:2"]?.count).toBe(1);
			expect(readSessionUsage(paths, "sess-b")).toEqual({
				matchedIds: [],
				expandedIds: [1, 2],
				legacyIds: [],
				titles: { "1": "Alpha first unique", "2": "Beta second unique" },
			});

			// First captured title sticks for the session; a new session captures the current title.
			seed(paths, [
				{ id: 1, title: "Alpha renamed" },
				{ id: 2, title: "Beta second unique" },
			]);
			getMemoriesByIds(paths, [1], true, "sess-a");
			expect(readHitStats(paths)["mem:1"]?.count).toBe(2);
			expect(readSessionUsage(paths, "sess-a").titles?.["1"]).toBe("Alpha first unique");
			getMemoriesByIds(paths, [1], true, "sess-c");
			expect(readHitStats(paths)["mem:1"]?.count).toBe(3);
			expect(readSessionUsage(paths, "sess-c").titles?.["1"]).toBe("Alpha renamed");

			// Disabling usage leaves telemetry untouched.
			getMemoriesByIds(paths, [2], false, "sess-d");
			searchMemories(paths, { query: "beta", scope: "demo", recordUsage: false, session: "sess-d" });
			expect(readSessionUsage(paths, "sess-d")).toEqual({ matchedIds: [], expandedIds: [], legacyIds: [] });
		} finally {
			cleanup();
		}
	});

	test("keeps >60 IDs per session, bounds sessions, handles unattributed reads, and preserves boot with reads", () => {
		const { paths, cleanup } = makeStore();
		try {
			const items = Array.from({ length: 70 }, (_, i) => ({ id: i + 1, title: `Fixture ${i + 1}` }));
			seed(paths, items);
			const ids = items.map(item => item.id);

			getMemoriesByIds(paths, ids, true, "sess-big");
			getMemoriesByIds(paths, ids, true, "sess-big");
			const big = readSessionUsage(paths, "sess-big");
			expect(big.expandedIds).toEqual(ids);
			expect(Object.keys(big.titles ?? {})).toHaveLength(70);
			expect(big.titles?.["70"]).toBe("Fixture 70");
			expect(readHitStats(paths)["mem:1"]?.count).toBe(1);
			expect(readHitStats(paths)["mem:70"]?.count).toBe(1);

			recordLookupUsage(paths, { session: "sess-matched", matched: items });
			expect(readSessionUsage(paths, "sess-matched").matchedIds).toEqual(ids);

			// No-session lookups land in the unattributed bucket and never weigh hits or real sessions.
			const before = readHitStats(paths)["mem:2"]?.count;
			searchMemories(paths, { query: "Fixture 70", scope: "demo", limit: 5 });
			getMemoriesByIds(paths, [2], true);
			getMemoriesByIds(paths, [2], true);
			const unattributed = readSessionUsage(paths);
			expect(unattributed.matchedIds).toContain(70);
			expect(unattributed.expandedIds).toEqual([2]);
			expect(unattributed.legacyIds).toEqual([]);
			expect(readHitStats(paths)["mem:2"]?.count).toBe(before);
			expect(readSessionUsage(paths, "sess-big").matchedIds).toEqual([]);

			// Boot receipt survives later searches/expands; later boot keeps recorded reads.
			const boot1 = bootAt("2026-12-18T01:00:00.000Z", { coreIds: [1, 2] });
			recordSessionBoot(paths, "boot-sess", boot1);
			searchMemories(paths, { query: "fixture", scope: "demo", session: "boot-sess", limit: 5 });
			getMemoriesByIds(paths, [3], true, "boot-sess");
			expect(readSessionBoot(paths, "boot-sess")).toEqual(boot1);
			expect(readSessionUsage(paths, "boot-sess").expandedIds).toEqual([3]);
			expect(readSessionUsage(paths, "boot-sess").matchedIds.length).toBeGreaterThan(0);
			const boot2 = bootAt("2026-12-18T02:00:00.000Z", { coreIds: [70] });
			recordSessionBoot(paths, "boot-sess", boot2);
			expect(readSessionBoot(paths, "boot-sess")).toEqual(boot2);
			expect(readSessionUsage(paths, "boot-sess").expandedIds).toEqual([3]);

			// Shared session retention is bounded to 24, evicting oldest updatedAt first.
			for (let i = 0; i < 30; i++) {
				recordLookupUsage(paths, {
					session: `retain-${i}`,
					matched: items.slice(0, 1),
					at: `2099-12-18T03:00:${String(i).padStart(2, "0")}.000Z`,
				});
			}
			const stored = JSON.parse(readFileSync(paths.statsPath, "utf8")) as { sessionReads: Record<string, unknown> };
			expect(Object.keys(stored.sessionReads)).toHaveLength(24);
			expect(readSessionUsage(paths, "retain-0")).toEqual({ matchedIds: [], expandedIds: [], legacyIds: [] });
			expect(readSessionUsage(paths, "retain-29").matchedIds).toEqual([1]);
		} finally {
			cleanup();
		}
	});

	test("preserves legacy counts/reads, isolates prototype keys, and resolves qualified trace sessions", () => {
		const { paths, cleanup } = makeStore();
		try {
			seed(paths, [
				{ id: 1, title: "Alpha original" },
				{ id: 2, title: "Beta two" },
			]);
			writeFileSync(paths.statsPath, JSON.stringify({
				hits: { "mem:1": { count: 4, lastAt: "2026-11-01T00:00:00.000Z" } },
				harnessSeen: { test: "2026-11-01T00:00:00.000Z" },
				sessionReads: {
					"legacy-sess": { memoryIds: [1, 2, 1], updatedAt: "2026-11-01T00:00:00.000Z" },
					"omp:unique": { memoryIds: [], updatedAt: "2026-11-01T00:00:00.000Z" },
					"omp:ambig": { memoryIds: [], updatedAt: "2026-11-01T00:00:00.000Z" },
					"pi:ambig": { memoryIds: [], updatedAt: "2026-11-01T00:00:00.000Z" },
				},
			}), "utf8");

			expect(readHitStats(paths)["mem:1"]?.count).toBe(4);
			expect(readSessionUsage(paths, "legacy-sess")).toEqual({
				matchedIds: [],
				expandedIds: [],
				legacyIds: [1, 2],
			});

			getMemoriesByIds(paths, [1], true, "legacy-sess");
			expect(readHitStats(paths)["mem:1"]?.count).toBe(5);
			searchMemories(paths, { query: "alpha", scope: "demo", session: "legacy-sess" });
			expect(readHitStats(paths)["mem:1"]?.count).toBe(5);
			expect(readSessionUsage(paths, "legacy-sess")).toEqual({
				matchedIds: [1],
				expandedIds: [1],
				legacyIds: [1, 2],
				titles: { "1": "Alpha original" },
			});

			// Prototype-like session keys stay isolated and serialize as own keys.
			const boot = bootAt("2026-12-18T00:00:00.000Z");
			recordSessionBoot(paths, "__proto__", boot);
			getMemoriesByIds(paths, [2], true, "__proto__");
			expect(readSessionBoot(paths, "__proto__")).toEqual(boot);
			expect(readSessionUsage(paths, "__proto__")).toEqual({
				matchedIds: [],
				expandedIds: [2],
				legacyIds: [],
				titles: { "2": "Beta two" },
			});
			expect(readSessionUsage(paths, "constructor")).toEqual({ matchedIds: [], expandedIds: [], legacyIds: [] });
			expect(readSessionUsage(paths, "toString")).toEqual({ matchedIds: [], expandedIds: [], legacyIds: [] });
			expect(readSessionBoot(paths, "constructor")).toBeUndefined();
			expect(readHitStats(paths)["mem:2"]?.count).toBe(1);
			const persisted = JSON.parse(readFileSync(paths.statsPath, "utf8")) as { sessionReads: Record<string, unknown> };
			expect(Object.prototype.hasOwnProperty.call(persisted.sessionReads, "__proto__")).toBe(true);

			// Exact raw match, unique qualified match, ambiguity/missing fallback, qualified passthrough.
			recordSessionBoot(paths, "raw-sess", boot);
			recordSessionBoot(paths, "pi:only-one", boot);
			recordSessionBoot(paths, "omp:twins", boot);
			recordSessionBoot(paths, "pi:twins", boot);
			expect(resolveTraceSession(paths, "raw-sess")).toBe("raw-sess");
			expect(resolveTraceSession(paths, "unique")).toBe("omp:unique");
			expect(resolveTraceSession(paths, "only-one")).toBe("pi:only-one");
			expect(resolveTraceSession(paths, "ambig")).toBe("ambig");
			expect(resolveTraceSession(paths, "twins")).toBe("twins");
			expect(resolveTraceSession(paths, "missing")).toBe("missing");
			expect(resolveTraceSession(paths, "pi:only-one")).toBe("pi:only-one");
			expect(resolveTraceSession(paths)).toBe("");

			recordSessionBoot(paths, "pi:boot-only", boot);
			expect(resolveTraceSession(paths, "boot-only")).toBe("pi:boot-only");
			recordSessionBoot(paths, "only-one", boot);
			expect(resolveTraceSession(paths, "only-one")).toBe("only-one");
		} finally {
			cleanup();
		}
	});
});
