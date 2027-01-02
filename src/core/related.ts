import type { Memory, MemoryKind } from "./memory-store.ts";
import type { RulePassage } from "./rule-files.ts";
import { fingerprintText, tokenizeTextForIndex } from "./text.ts";

/** Below this, two entries share vocabulary rather than a subject. */
const MIN_SIMILARITY = 0.1;
/** Saving an entry only points at an older one when the match is clear. */
const MIN_SIMILARITY_ON_SAVE = 0.13;
/** Rule sentences are short and share generic verbs, so require a stronger lexical overlap than memory-to-memory pairs. */
export const MIN_RULE_SIMILARITY = 0.18;
/** Higher threshold when giving an on-save reminder against loaded rule files. */
export const MIN_RULE_SIMILARITY_ON_SAVE = 0.24;
const MAX_GROUP_SIZE = 4;
/** In a store of a few entries, being shared by two of them would already make a term look common. */
const MIN_COLLECTION = 20;

export interface RelatedMemory {
	id: number;
	title: string;
	similarity: number;
}

export interface RelatedGroup {
	ids: number[];
	similarity: number;
}

/** Entries the user looked at together and decided to keep as they are. */
export interface LeftAlone {
	ids: number[];
	at: string;
}

export const isIdGroups = (value: unknown): value is number[][] =>
	Array.isArray(value) && value.every(g => Array.isArray(g) && g.length > 1 && g.every(id => Number.isInteger(id) && id > 0));

type Wording = Pick<Memory, "title" | "body" | "tags">;
type Subject = Wording & Pick<Memory, "id" | "scope" | "updated_at"> & { kind?: MemoryKind };
type Vector = Map<string, number>;

function termWeights(m: Wording): Vector {
	const out: Vector = new Map();
	const add = (term: string, weight: number): void => {
		if ((out.get(term) ?? 0) < weight) out.set(term, weight);
	};
	for (const [text, weight] of [[m.title, 2], [m.tags.join(" "), 1], [m.body, 1]] as const) {
		for (const pair of fingerprintText(text).bigrams) if (/^[\u4e00-\u9fff]{2}$/.test(pair)) add(pair, weight);
		// Names of tools, files and commands say more about the subject than ordinary words; bare numbers and dates say nothing.
		for (const token of tokenizeTextForIndex(text).exactTokens) if (/[a-z]/.test(token)) add(token, weight * 1.5);
	}
	return out;
}

/** Unit vectors in which a term counts for more the fewer entries use it. */
function buildVectors(rows: readonly Wording[]): Vector[] {
	const weights = rows.map(termWeights);
	const usedBy = new Map<string, number>();
	for (const w of weights) for (const term of w.keys()) usedBy.set(term, (usedBy.get(term) ?? 0) + 1);
	const collection = Math.max(rows.length, MIN_COLLECTION);
	return weights.map(w => {
		const out: Vector = new Map();
		let square = 0;
		for (const [term, weight] of w) {
			const value = weight * Math.log(1 + collection / usedBy.get(term)!);
			out.set(term, value);
			square += value * value;
		}
		const length = Math.sqrt(square) || 1;
		for (const [term, value] of out) out.set(term, value / length);
		return out;
	});
}

function cosine(a: Vector, b: Vector): number {
	const [small, large] = a.size < b.size ? [a, b] : [b, a];
	let sum = 0;
	for (const [term, value] of small) sum += value * (large.get(term) ?? 0);
	return sum;
}

const sameReach = (a: Subject, b: Subject): boolean => a.scope === b.scope || a.scope === "global" || b.scope === "global";

/** Active entries about the same subject as one that was just written. */
export function findRelated(active: readonly Subject[], target: Subject, limit = 2): RelatedMemory[] {
	const others = active.filter(m => m.id !== target.id && sameReach(m, target));
	const [own, ...vectors] = buildVectors([target, ...others]);
	return others
		.map((m, i) => ({ id: m.id, title: m.title, similarity: cosine(own!, vectors[i]!) }))
		.filter(r => r.similarity >= MIN_SIMILARITY_ON_SAVE)
		.sort((a, b) => b.similarity - a.similarity)
		.slice(0, limit);
}

export interface RelatedRule {
	id: number;
	path: string;
	line: number;
	/** The sentence that matched. */
	text: string;
	similarity: number;
}

const ruleReachable = (entryScope: string, ruleScope?: string): boolean =>
	!ruleScope || ruleScope === "global" || entryScope === "global" || entryScope === ruleScope;

/** For each non-pitfall entry, the sentence in reachable rule files closest to it, if close enough. Leads for a review, not findings. */
export function findRelatedRules(
	entries: readonly Subject[],
	passages: readonly RulePassage[],
	minSimilarity = MIN_RULE_SIMILARITY,
): RelatedRule[] {
	const candidates = entries.filter(m => m.kind !== "pitfall");
	if (candidates.length === 0 || passages.length === 0) return [];
	const vectors = buildVectors([...candidates, ...passages.map(p => ({ title: "", body: p.text, tags: [] }))]);
	const rules = vectors.slice(candidates.length);
	const out: RelatedRule[] = [];
	candidates.forEach((m, i) => {
		let best = -1;
		let similarity = minSimilarity;
		rules.forEach((rule, k) => {
			if (!ruleReachable(m.scope, passages[k]!.scope)) return;
			const s = cosine(vectors[i]!, rule);
			if (s >= similarity) [best, similarity] = [k, s];
		});
		if (best >= 0) out.push({ id: m.id, ...passages[best]!, similarity: Number(similarity.toFixed(2)) });
	});
	return out.sort((a, b) => b.similarity - a.similarity);
}

/**
 * Entries that probably talk about the same subject, closest first. Wording alone cannot tell a duplicate from a
 * contradiction, so the groups are for the model to read and the user to decide on; nothing acts on them.
 */
export function groupRelated(active: readonly Subject[], leftAlone: readonly LeftAlone[] = []): RelatedGroup[] {
	const vectors = buildVectors(active);
	const settled = (a: Subject, b: Subject): boolean =>
		leftAlone.some(l => l.ids.includes(a.id) && l.ids.includes(b.id) && a.updated_at <= l.at && b.updated_at <= l.at);
	const pairs: Array<{ i: number; j: number; similarity: number }> = [];
	for (let i = 0; i < active.length; i++) {
		for (let j = i + 1; j < active.length; j++) {
			if (!sameReach(active[i]!, active[j]!)) continue;
			const similarity = cosine(vectors[i]!, vectors[j]!);
			if (similarity >= MIN_SIMILARITY && !settled(active[i]!, active[j]!)) pairs.push({ i, j, similarity });
		}
	}
	pairs.sort((a, b) => b.similarity - a.similarity);

	const groups: Array<{ members: number[]; similarity: number }> = [];
	const groupOf = new Map<number, { members: number[] }>();
	for (const { i, j, similarity } of pairs) {
		const gi = groupOf.get(i);
		const gj = groupOf.get(j);
		if (!gi && !gj) {
			const group = { members: [i, j], similarity };
			groups.push(group);
			groupOf.set(i, group).set(j, group);
			continue;
		}
		if (gi && gj) continue;
		const group = (gi ?? gj)!;
		const joining = gi ? j : i;
		// Close to every member, not just one, or unrelated entries would chain together.
		const fits = group.members.every(k => cosine(vectors[k]!, vectors[joining]!) >= MIN_SIMILARITY / 2 && sameReach(active[k]!, active[joining]!));
		if (group.members.length < MAX_GROUP_SIZE && fits) {
			group.members.push(joining);
			groupOf.set(joining, group);
		}
	}
	return groups.map(g => ({
		ids: g.members.map(k => active[k]!.id).sort((a, b) => a - b),
		similarity: Number(g.similarity.toFixed(2)),
	}));
}
