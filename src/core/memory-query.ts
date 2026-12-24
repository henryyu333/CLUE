import type { ClueConfig, CluePaths } from "./config.ts";
import { formatCoreLine, visibleHash, type BootRecord } from "./boot-record.ts";
import { readFileAtGitRef } from "./git.ts";
import { formatGroupedIndexLine, formatMemoryIndexLine, type SessionMemoryTrace } from "./memory-format.ts";
import { redactSecrets } from "./security.ts";
import {
	attachStats,
	coreLineCost,
	normalizeMemory,
	readMemories,
	recencyKey,
	type Memory,
	type MemoryKind,
	type MemoryWithStats,
} from "./memory-store.ts";
import { readHitStats, readSessionBoot, readSessionUsage, recordLookupUsage, resolveTraceSession } from "./stats.ts";
import {
	charCount,
	normalizeScope,
	normalizeSearchText,
	parseSearchQuery,
	fingerprintSimilarity,
	fingerprintText,
	tokenizeTextForIndex,
	type QueryTermUnit,
	type TextFingerprint,
} from "./text.ts";

export interface BootMemoryPartition {
	/** Pinned core memories shown inline with full body at boot. */
	core: MemoryWithStats[];
	/** Active memories for current project + global shown as crisp 1-line titles in boot TOC. */
	index: MemoryWithStats[];
	/** Number of pinned memories that did not fit into `bootCoreChars` and were demoted to index. */
	pinnedOverflow: number;
	/** Total chars used by all pinned memories in scope vs `bootCoreChars`. */
	pinnedCharsUsed: number;
	/** Active memories in scope beyond the index budget; they stay searchable on demand. */
	overflowCount: number;
	/** IDs already visible in boot (core + index), so flashback skips them cleanly. */
	visibleIds: Set<number>;
}

/**
 * Kind-differentiated ACT-R base-level activation:
 * Preferences decay very slowly (durable habits), decisions moderately, pitfalls faster unless reinforced.
 */
const KIND_DECAY_RATE: Record<MemoryKind, number> = {
	preference: 0.12,
	decision: 0.3,
	pitfall: 0.45,
};

export function computeMemoryActivation(m: MemoryWithStats, nowMs = Date.now()): number {
	const lastTouchIso = m.last_hit_at && m.last_hit_at > m.updated_at ? m.last_hit_at : m.updated_at || m.created_at;
	const touchMs = Date.parse(lastTouchIso);
	const ageDays = Number.isFinite(touchMs) ? Math.max(0.5, (nowMs - touchMs) / 86_400_000) : 30;
	const d = KIND_DECAY_RATE[m.kind] ?? 0.3;
	const uses = Math.max(1, m.hit_count + 1);
	return Math.log1p(uses * Math.pow(ageDays, -d));
}

export function listActiveMemories(
	paths: CluePaths,
	opts: { scope?: string | null; kind?: MemoryKind | "all"; includeArchived?: boolean } = {},
): MemoryWithStats[] {
	const scope = opts.scope ? normalizeScope(opts.scope) : null;
	const wantKind = opts.kind && opts.kind !== "all" ? opts.kind : null;
	const rows = attachStats(readMemories(paths), readHitStats(paths)).filter(r => {
		if (!opts.includeArchived && r.status !== "active") return false;
		if (wantKind && r.kind !== wantKind) return false;
		if (scope && r.scope !== scope && r.scope !== "global") return false;
		return true;
	});
	rows.sort((a, b) => {
		if (scope && scope !== "global") {
			const pa = a.scope === scope ? 0 : 1;
			const pb = b.scope === scope ? 0 : 1;
			if (pa !== pb) return pa - pb;
		}
		if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
		return recencyKey(b).localeCompare(recencyKey(a));
	});
	return rows;
}

/** Preferences may use this share of the index before pitfalls and decisions get their turn. */
const PREFERENCE_SHARE = 0.6;

/**
 * Pick the titles shown at boot within an item and a character budget. Preferences go first: a model can
 * search for a pitfall once it hits one, but it cannot look up a preference it does not know exists.
 */
function selectIndex(ranked: readonly MemoryWithStats[], maxItems: number, maxChars: number): MemoryWithStats[] {
	const picked = new Set<MemoryWithStats>();
	let chars = 0;
	const take = (rows: readonly MemoryWithStats[], items: number, budget: number) => {
		for (const m of rows) {
			if (picked.has(m)) continue;
			const cost = charCount(formatGroupedIndexLine(m)) + 1;
			if (picked.size >= items || chars + cost > budget) return;
			picked.add(m);
			chars += cost;
		}
	};
	const preferences = ranked.filter(m => m.kind === "preference");
	take(preferences, Math.ceil(maxItems * PREFERENCE_SHARE), maxChars * PREFERENCE_SHARE);
	take(ranked.filter(m => m.kind !== "preference"), maxItems, maxChars);
	take(preferences, maxItems, maxChars);
	return [...picked].sort((a, b) => Number(b.kind === "preference") - Number(a.kind === "preference"));
}

/**
 * Partition active memories in `[project + global]` into:
 * 1. Compact pinned core (within `bootCoreChars`) — immediate taste & constraints.
 * 2. Title index within `bootIndexItems` and `bootIndexChars`, preferences first.
 */
export function partitionBootMemories(
	config: ClueConfig,
	paths: CluePaths,
	projectKey: string | null,
): BootMemoryPartition {
	const inScope = listActiveMemories(paths, { scope: projectKey ?? "global" });
	const core: MemoryWithStats[] = [];
	const rest: MemoryWithStats[] = [];

	// Pinned items sorted: current project first, then preferences, then newest.
	const pinnedItems = inScope
		.filter(m => m.pinned)
		.sort((a, b) => {
			if (projectKey) {
				const pa = a.scope === projectKey ? 0 : 1;
				const pb = b.scope === projectKey ? 0 : 1;
				if (pa !== pb) return pa - pb;
			}
			const ka = a.kind === "preference" ? 0 : 1;
			const kb = b.kind === "preference" ? 0 : 1;
			if (ka !== kb) return ka - kb;
			return recencyKey(b).localeCompare(recencyKey(a));
		});

	let coreUsed = 0;
	let pinnedCharsUsed = 0;
	let pinnedOverflow = 0;
	for (const m of pinnedItems) {
		const cost = coreLineCost(m);
		pinnedCharsUsed += cost;
		if (coreUsed + cost <= config.limits.bootCoreChars || (core.length === 0 && cost <= config.limits.bootCoreChars + 120)) {
			core.push(m);
			coreUsed += cost;
		} else {
			pinnedOverflow++;
			rest.push(m);
		}
	}

	for (const m of inScope) {
		if (!m.pinned) rest.push(m);
	}

	// Keep current-project items first, then pinned overflow, then pitfall/decision/preference, then proven high-utility entries (hit_count) ahead of never-used items, then recency.
	const kindWeight: Record<MemoryKind, number> = { pitfall: 0, decision: 1, preference: 2 };
	const utilityTier = (m: MemoryWithStats) => (m.hit_count >= 3 ? 2 : m.hit_count >= 1 ? 1 : 0);
	rest.sort((a, b) => {
		if (projectKey) {
			const pa = a.scope === projectKey ? 0 : 1;
			const pb = b.scope === projectKey ? 0 : 1;
			if (pa !== pb) return pa - pb;
		}
		if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
		if (kindWeight[a.kind] !== kindWeight[b.kind]) return kindWeight[a.kind] - kindWeight[b.kind];
		if (utilityTier(a) !== utilityTier(b)) return utilityTier(b) - utilityTier(a);
		return recencyKey(b).localeCompare(recencyKey(a));
	});

	const index = selectIndex(rest, Math.max(5, config.limits.bootIndexItems), config.limits.bootIndexChars);
	const overflowCount = Math.max(0, rest.length - index.length);
	const visibleIds = new Set<number>([...core.map(m => m.id), ...index.map(m => m.id)]);
	return { core, index, pinnedOverflow, pinnedCharsUsed, overflowCount, visibleIds };
}

export function getMemoriesByIds(
	paths: CluePaths,
	ids: readonly number[],
	recordUsage = true,
	session?: string,
): MemoryWithStats[] {
	const wanted = new Set(ids.filter(n => Number.isInteger(n) && n > 0));
	if (wanted.size === 0) return [];
	const all = attachStats(readMemories(paths), readHitStats(paths));
	const byId = new Map(all.map(m => [m.id, m]));
	const hits: MemoryWithStats[] = [];
	for (const id of ids) {
		const row = byId.get(id);
		if (row && !hits.some(h => h.id === row.id)) hits.push(row);
	}
	if (recordUsage && hits.length > 0) {
		recordLookupUsage(paths, { session, expanded: hits });
	}
	return hits;
}

// ---------------------------------------------------------------------------
// Pure-TS In-Memory BM25F + Soft-AND + Exact/Phrase Boost + Bilingual Synonyms

interface FieldTokens {
	tf: Map<string, number>;
	len: number;
	exact: Set<string>;
	normText: string;
}

interface IndexedMemoryDoc {
	row: MemoryWithStats;
	title: FieldTokens;
	tags: FieldTokens;
	paths: FieldTokens;
	boundary: FieldTokens;
	body: FieldTokens;
	fullNormText: string;
}

const BM25_K1 = 1.2;
const BM25_DELTA = 0.35; // BM25+ lower bound so longer detailed pitfalls aren't over-penalized
const FIELD_SPEC = [
	{ key: "title" as const, weight: 4.5, b: 0.6 },
	{ key: "tags" as const, weight: 3.8, b: 0.4 },
	{ key: "paths" as const, weight: 3.2, b: 0.3 },
	{ key: "boundary" as const, weight: 2.2, b: 0.5 },
	{ key: "body" as const, weight: 1.2, b: 0.65 },
];

function indexField(text: string): FieldTokens {
	const normText = normalizeSearchText(text);
	const tok = tokenizeTextForIndex(text);
	const tf = new Map<string, number>();
	for (const t of tok.allTokens) tf.set(t, (tf.get(t) ?? 0) + 1);
	return {
		tf,
		len: tok.allTokens.length,
		exact: new Set(tok.exactTokens),
		normText,
	};
}

function buildBm25Corpus(rows: readonly MemoryWithStats[]): {
	docs: IndexedMemoryDoc[];
	df: Map<string, number>;
	avgLen: Record<"title" | "tags" | "paths" | "boundary" | "body", number>;
} {
	const docs: IndexedMemoryDoc[] = [];
	const df = new Map<string, number>();
	const sums = { title: 0, tags: 0, paths: 0, boundary: 0, body: 0 };

	for (const row of rows) {
		const title = indexField(row.title);
		const tagsText = [...row.tags, ...(row.aliases ?? [])].join(" ");
		const tags = indexField(tagsText);
		const paths = indexField((row.paths ?? []).join(" "));
		const boundary = indexField(row.boundary ?? "");
		const body = indexField(row.body);
		const fullNormText = `${title.normText} ${tags.normText} ${paths.normText} ${boundary.normText} ${body.normText}`;

		sums.title += title.len;
		sums.tags += tags.len;
		sums.paths += paths.len;
		sums.boundary += boundary.len;
		sums.body += body.len;

		const seenInDoc = new Set<string>();
		for (const f of [title, tags, paths, boundary, body]) {
			for (const term of f.tf.keys()) seenInDoc.add(term);
		}
		for (const term of seenInDoc) df.set(term, (df.get(term) ?? 0) + 1);

		docs.push({ row, title, tags, paths, boundary, body, fullNormText });
	}

	const n = Math.max(1, docs.length);
	return {
		docs,
		df,
		avgLen: {
			title: Math.max(1, sums.title / n),
			tags: Math.max(1, sums.tags / n),
			paths: Math.max(1, sums.paths / n),
			boundary: Math.max(1, sums.boundary / n),
			body: Math.max(1, sums.body / n),
		},
	};
}

function scoreTermBm25F(
	doc: IndexedMemoryDoc,
	term: string,
	idf: number,
	avgLen: Record<"title" | "tags" | "paths" | "boundary" | "body", number>,
): number {
	let weightedTf = 0;
	for (const { key, weight, b } of FIELD_SPEC) {
		const field = doc[key];
		const rawTf = field.tf.get(term) ?? 0;
		if (rawTf === 0) continue;
		const norm = 1 - b + (b * field.len) / avgLen[key];
		weightedTf += (weight * rawTf) / Math.max(0.25, norm);
	}
	if (weightedTf === 0) return 0;
	const tfSat = (weightedTf * (BM25_K1 + 1)) / (weightedTf + BM25_K1) + BM25_DELTA;
	return idf * tfSat;
}

function scoreUnitAgainstDoc(
	doc: IndexedMemoryDoc,
	unit: QueryTermUnit,
	corpusSize: number,
	df: Map<string, number>,
	avgLen: Record<"title" | "tags" | "paths" | "boundary" | "body", number>,
): { score: number; matched: boolean } {
	const idfFor = (term: string) => {
		const docFreq = df.get(term) ?? 0;
		return Math.log(1 + (corpusSize - docFreq + 0.5) / (docFreq + 0.5));
	};

	let score = 0;
	let matched = false;

	// 1. Primary tokens (positional CJK bigrams or exact + split code sub-tokens)
	let primaryHits = 0;
	for (const tok of unit.tokens) {
		const s = scoreTermBm25F(doc, tok, idfFor(tok), avgLen);
		if (s > 0) {
			primaryHits++;
			score += s;
		}
	}
	if (primaryHits > 0) {
		matched = true;
		// Normalize multi-bigram CJK words so a 5-char word doesn't artificially drown a 2-char word,
		// while rewarding higher bigram coverage.
		if (unit.isCjk && unit.tokens.length > 1) {
			const coverage = primaryHits / unit.tokens.length;
			score = (score / Math.sqrt(unit.tokens.length)) * (0.65 + 0.35 * coverage);
		}
	}

	// 2. Contiguous exact phrase / identifier boost (huge precision signal for CJK compounds & code symbols)
	const rawLower = unit.raw.toLowerCase();
	if (unit.isCjk && [...rawLower].length >= 2) {
		if (doc.title.normText.includes(rawLower) || doc.tags.normText.includes(rawLower)) {
			score += 2.6;
			matched = true;
		} else if (doc.fullNormText.includes(rawLower)) {
			score += 1.2;
			matched = true;
		}
	} else if (unit.exactToken) {
		const exact = unit.exactToken;
		if (doc.title.exact.has(exact) || doc.tags.exact.has(exact) || doc.paths.exact.has(exact)) {
			score += 2.8;
			matched = true;
		} else if (doc.body.exact.has(exact) || doc.boundary.exact.has(exact)) {
			score += 1.4;
			matched = true;
		} else if (doc.title.normText.includes(exact) || doc.tags.normText.includes(exact)) {
			score += 1.6;
			matched = true;
		} else if (doc.fullNormText.includes(exact)) {
			score += 0.8;
			matched = true;
		}
	}

	// 3. Discounted bilingual synonym expansion (0.38x so direct matches always win)
	if (unit.synonymTokens.length > 0) {
		let bestSyn = 0;
		for (const syn of unit.synonymTokens) {
			const s = scoreTermBm25F(doc, syn, idfFor(syn), avgLen);
			if (s > bestSyn) bestSyn = s;
		}
		if (bestSyn > 0) {
			score += bestSyn * 0.38;
			matched = true;
		}
	}

	return { score, matched };
}

export interface SearchMemoriesOptions {
	query?: string;
	kind?: MemoryKind | "all";
	scope?: string | null;
	/**
	 * Deliberate design: non-empty keyword search soft-boosts current project & global while
	 * still allowing high-relevance cross-project memories to surface for cross-project inspiration.
	 * Pass `strictScope: true` only when a caller explicitly wants hard scope filtering.
	 */
	strictScope?: boolean;
	pathHint?: string | null;
	limit?: number;
	includeArchived?: boolean;
	recordUsage?: boolean;
	session?: string;
	synonyms?: Readonly<Record<string, readonly string[]>>;
}

export function searchMemories(paths: CluePaths, opts: SearchMemoriesOptions = {}): MemoryWithStats[] {
	const query = (opts.query ?? "").trim();
	const scope = opts.scope ? normalizeScope(opts.scope) : null;
	const wantKind = opts.kind && opts.kind !== "all" ? opts.kind : null;
	const pathHint = opts.pathHint?.trim().toLowerCase() || "";
	const limit = Math.max(1, Math.min(20, opts.limit ?? 8));

	const all = attachStats(readMemories(paths), readHitStats(paths)).filter(r => {
		if (!opts.includeArchived && r.status !== "active") return false;
		if (wantKind && r.kind !== wantKind) return false;
		if (opts.strictScope && scope && r.scope !== scope && r.scope !== "global") return false;
		return true;
	});

	const scopeRank = (m: Memory) => (scope && m.scope === scope ? 0 : m.scope === "global" ? 1 : 2);
	const parsed = parseSearchQuery(query, opts.synonyms);
	if (parsed.groups.length === 0) {
		return all
			.filter(m => !scope || m.scope === scope || m.scope === "global")
			.sort((a, b) => scopeRank(a) - scopeRank(b) || Number(b.pinned) - Number(a.pinned) || b.updated_at.localeCompare(a.updated_at))
			.slice(0, limit);
	}

	const { docs, df, avgLen } = buildBm25Corpus(all);
	const nowMs = Date.now();
	const scored: Array<{ row: MemoryWithStats; score: number }> = [];

	for (const doc of docs) {
		if (parsed.excludes.some(ex => doc.fullNormText.includes(ex))) continue;

		// Evaluate each OR-group and take the best matching group score
		let bestGroupScore = 0;
		for (const group of parsed.groups) {
			let groupSum = 0;
			let matchedUnits = 0;
			for (const unit of group.units) {
				const res = scoreUnitAgainstDoc(doc, unit, docs.length, df, avgLen);
				if (res.matched) matchedUnits++;
				groupSum += res.score;
			}
			if (matchedUnits === 0) continue;
			// Soft-AND coordination factor: matching all concepts in a group strongly outscores partial matches
			const coord = group.units.length > 1 ? 0.6 + 0.4 * (matchedUnits / group.units.length) : 1;
			const adjusted = groupSum * coord;
			if (adjusted > bestGroupScore) bestGroupScore = adjusted;
		}

		if (bestGroupScore <= 0) continue;
		let score = bestGroupScore;

		// Path hint boost
		if (pathHint && doc.row.paths && doc.row.paths.some(p => pathHint.includes(p.toLowerCase().replace(/^\*+\/?/, "")))) {
			score += 2.5;
		}

		// Intentional cross-project soft-boost: current project > global > other projects (still discoverable)
		if (scope && doc.row.scope === scope) {
			score = score * 1.2 + 1.2;
		} else if (doc.row.scope === "global") {
			score = score * 1.06 + 0.4;
		}

		if (doc.row.pinned) score += 0.35;
		// Gentle ACT-R activation tie-break (never overrides textual relevance)
		score += 0.08 * computeMemoryActivation(doc.row, nowMs);

		scored.push({ row: doc.row, score });
	}

	scored.sort((a, b) => b.score - a.score || b.row.updated_at.localeCompare(a.row.updated_at));
	const hits = scored.slice(0, limit).map(s => s.row);
	if (opts.recordUsage !== false && hits.length > 0) {
		recordLookupUsage(paths, { session: opts.session, matched: hits });
	}
	return hits;
}

// ---------------------------------------------------------------------------
// Deterministic Implicit-Conflict Detection (Zero-LLM, STALE-inspired)

const OVERRIDE_CUE_RE = /(?:改用|不再|弃用|替换|废弃|改为|改为使用|切换为|instead\s+of|replaced|deprecated|migrated\s+to|no\s+longer)/i;

/** Identifiers named in the same clause as a replacement phrase, e.g. `redis` in "不再依赖 Redis". */
function replacedEntities(m: Pick<Memory, "title" | "body">): Set<string> {
	const clauses = `${m.title}\n${m.body}`.split(/[，。；;！？\n]|, |\. /).filter(c => OVERRIDE_CUE_RE.test(c));
	return new Set(tokenizeTextForIndex(clauses.join("\n")).exactTokens);
}

export interface ConflictCandidate {
	id: number;
	title: string;
	reason: string;
}

type ConflictSubject = Pick<Memory, "scope" | "kind" | "title" | "body" | "tags" | "paths">;

interface ConflictFeatures {
	fingerprint: TextFingerprint;
	/** Identifiers and tags. CJK bigrams are word fragments, so they do not count. */
	entities: Set<string>;
	replaced: Set<string>;
}

function conflictFeatures(m: ConflictSubject): ConflictFeatures {
	const text = `${m.title} ${m.body}`;
	return {
		fingerprint: fingerprintText(text),
		entities: new Set([...tokenizeTextForIndex(text).exactTokens, ...m.tags.map(t => t.toLowerCase())]),
		replaced: replacedEntities(m),
	};
}

/**
 * Detect active entries in the same scope that are NOT near-duplicates (sim < 0.78)
 * yet share concrete paths or >= 2 rare/specific identifiers — surfacing potential
 * implicit contradictions to the active host LLM without any extra LLM calls.
 *
 * Returns a check for one candidate; reuse it to test many candidates against the same rows.
 */
export function createConflictFinder(
	rows: readonly Memory[],
): (candidate: ConflictSubject, excludeId?: number) => ConflictCandidate[] {
	interface Scope {
		entries: Array<{ row: Memory; features: ConflictFeatures }>;
		/** In how many of the entries each entity occurs. */
		docFreq: Map<string, number>;
	}
	const scopes = new Map<string, Scope>();
	const loadScope = (scope: string): Scope => {
		const cached = scopes.get(scope);
		if (cached) return cached;
		const entries = rows.filter(r => r.status === "active" && r.scope === scope).map(row => ({ row, features: conflictFeatures(row) }));
		const docFreq = new Map<string, number>();
		for (const { features } of entries) for (const t of features.entities) docFreq.set(t, (docFreq.get(t) ?? 0) + 1);
		const built = { entries, docFreq };
		scopes.set(scope, built);
		return built;
	};

	return (candidate, excludeId) => {
		const { entries, docFreq } = loadScope(candidate.scope);
		const excluded = entries.find(e => e.row.id === excludeId);
		const cand = excluded?.row === candidate ? excluded.features : conflictFeatures(candidate);
		const candPaths = new Set((candidate.paths ?? []).map(p => p.toLowerCase()));
		const rareCeiling = Math.max(2, Math.ceil((entries.length - (excluded ? 1 : 0)) * 0.05));
		const rareEntities = [...cand.entities].filter(t => {
			const df = (docFreq.get(t) ?? 0) - (excluded?.features.entities.has(t) ? 1 : 0);
			return df > 0 && df <= rareCeiling && [...t].length >= 2;
		});

		const out: Array<ConflictCandidate & { score: number }> = [];
		for (const entry of entries) {
			if (entry === excluded) continue;
			const { row: r, features } = entry;
			let score = 0;
			const reasons: string[] = [];
			const sharedPaths = (r.paths ?? []).filter(p => candPaths.has(p.toLowerCase()));
			if (sharedPaths.length > 0) {
				score += 3 * sharedPaths.length;
				reasons.push(`同路径 ${sharedPaths.slice(0, 2).join(", ")}`);
			}
			// Two entries about the same thing only conflict when one of them says that thing was replaced.
			if (r.kind === candidate.kind) {
				const disputed = rareEntities.filter(
					t => features.entities.has(t) && (cand.replaced.has(t) || features.replaced.has(t)),
				);
				if (disputed.length > 0) {
					score += 2 + disputed.length;
					reasons.push(`含替代信号且共享 ${disputed.slice(0, 3).join("/")}`);
				}
			}
			// Near-duplicates are reported by the duplicate guard instead.
			if (score >= 3 && fingerprintSimilarity(features.fingerprint, cand.fingerprint) < 0.78) {
				out.push({ id: r.id, title: r.title, reason: reasons.join("；"), score });
			}
		}

		out.sort((a, b) => b.score - a.score);
		return out.slice(0, 2).map(({ id, title, reason }) => ({ id, title, reason }));
	};
}

function restoreVisibleLines(paths: CluePaths, boot: BootRecord) {
	if (!boot.coreIds.length && !boot.indexIds.length) return { coreMemories: [], indexMemories: [] };
	if (!boot.revision || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(boot.revision)) return null;
	const raw = readFileAtGitRef(paths.home, boot.revision, "memories.jsonl");
	if (!raw) return null;
	const wanted = new Set([...boot.coreIds, ...boot.indexIds]);
	const byId = new Map<number, Memory>();
	for (const line of raw.split("\n")) {
		if (!line.trim()) continue;
		try {
			const row = JSON.parse(line);
			if (wanted.has(row.id)) byId.set(row.id, normalizeMemory(row));
		} catch {
			return null;
		}
	}
	if (byId.size !== wanted.size) return null;
	const coreMemories = boot.coreIds.map(id => {
		const row = byId.get(id)!;
		const line = boot.channel === "mcp" ? redactSecrets(formatCoreLine(row, true)) : formatCoreLine(row);
		return { id, line };
	});
	const indexMemories = boot.indexIds.map(id => ({ id, line: formatMemoryIndexLine(byId.get(id)!) }));
	// Never represent a different rendering or a concurrent revision as the actual injection.
	if (visibleHash([...coreMemories, ...indexMemories].map(row => row.line)) !== boot.visibleHash) return null;
	return { coreMemories, indexMemories };
}

/**
 * Inspect which memories were injected at boot (core) and which ones were explicitly expanded or
 * matched during this session, so the model can answer "did an old memory bias this?" honestly.
 */
export function buildSessionTrace(
	_config: ClueConfig,
	paths: CluePaths,
	opts: { project: string | null; session?: string },
): SessionMemoryTrace {
	const session = resolveTraceSession(paths, opts.session);
	const record = readSessionBoot(paths, session);
	const boot = record && Array.isArray(record.coreIds) && Array.isArray(record.indexIds)
		&& Number.isSafeInteger(record.chars) && typeof record.visibleHash === "string" ? record : null;
	const visible = boot && restoreVisibleLines(paths, boot);
	const { matchedIds, expandedIds, legacyIds, titles } = session
		? readSessionUsage(paths, session)
		: { matchedIds: [], expandedIds: [], legacyIds: [], titles: undefined };
	const ids = new Set([...expandedIds, ...matchedIds, ...legacyIds]);
	return {
		schemaVersion: 3,
		project: boot ? boot.project : opts.project,
		session, boot, restored: Boolean(visible),
		coreMemories: visible?.coreMemories ?? [],
		indexMemories: visible?.indexMemories ?? [],
		matchedIds, expandedIds, legacyIds,
		readMemories: Array.from(ids, id => ({ id, title: titles?.[id] })),
	};
}
