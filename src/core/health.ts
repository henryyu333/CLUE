import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getRecallSources, hasRecallSession } from "../recall/store.ts";
import { readBriefStore } from "./brief.ts";
import { evaluateDreamModelGate, type ClueConfig, type CluePaths } from "./config.ts";
import { countCommitsSince } from "./git.ts";
import { plural, t } from "./i18n.ts";
import { atomicWriteFileSync, withMemoryLock } from "./lock.ts";
import {
	computeMemoryActivation,
	inspectMemoriesFile,
	listActiveMemories,
	summarizeMemoryCounts,
	type Memory,
	type MemoryKind,
	type MemoryWithStats,
} from "./memory.ts";
import type { LeftAlone } from "./related.ts";
import { collectReviewSignals, type ReviewSignal } from "./review-signals.ts";
import { fingerprintSimilarity, fingerprintText, localDay, textSimilarity } from "./text.ts";

export * from "./dream.ts";
export * from "./review-signals.ts";

export interface ClueMeta {
	lastDreamAt?: string | null;
	lastDreamSummary?: string | null;
	/** Local date (YYYY-MM-DD) the tidy reminder was last shown to the user. */
	lastTidyNoticeOn?: string | null;
	/** Related entries the user reviewed and chose to keep apart. */
	leftAlone?: LeftAlone[];
	/** When the user was last told that a tool runs without clue. */
	lastAdapterNoticeAt?: string | null;
	/** SHA-256 digests of rule files at the time of the last completed review, for incremental reviews. */
	lastDreamRuleHashes?: Record<string, string>;
	/** Recent session IDs that ran a memory review, excluded from "unreviewed conversations". */
	dreamSessions?: string[];
}

export interface DuplicateCandidate {
	idA: number;
	titleA: string;
	idB: number;
	titleB: string;
	scope: string;
	similarity: number;
}

export interface ExpiredMemoryItem {
	id: number;
	kind: MemoryKind;
	scope: string;
	title: string;
	expiresAt: string;
}

export interface BrokenLinkItem {
	id: number;
	title: string;
	kind: "missing-path" | "missing-evidence" | "invalid-superseded-by";
	target: string;
	detail: string;
}

export interface ColdMemoryItem {
	id: number;
	kind: MemoryKind;
	scope: string;
	title: string;
	ageDays: number;
	daysSinceHit: number | null;
	activation: number;
}

export interface PromotionCandidate {
	kind: MemoryKind;
	ids: number[];
	scopes: string[];
	title: string;
	similarity: number;
}

export interface MisScopedCandidate {
	id: number;
	kind: MemoryKind;
	title: string;
	currentScope: string;
	suggestedScope: string;
	matchedIn: string;
}

export interface HealthEvaluateOptions {
	cwd?: string;
	projectKey?: string | null;
}

export interface MemoryHealthReport {
	status: "healthy" | "attention";
	reasons: string[];
	hint: string | null;
	metrics: {
		totalActive: number;
		byKind: Record<MemoryKind, number>;
		pinned: number;
		archived: number;
		corruptLines: number[];
		totalHits: number;
		daysSinceDream: number | null;
		writesSinceDream: number;
		duplicateCandidates: DuplicateCandidate[];
		expiredItems: ExpiredMemoryItem[];
		brokenLinks: BrokenLinkItem[];
		coldItems: ColdMemoryItem[];
		promotionCandidates: PromotionCandidate[];
		misScopedCandidates: MisScopedCandidate[];
		/** Advisory review evidence only; never drives dream actions or automatic changes. */
		reviewSignals: ReviewSignal[];
	};
}

export interface BootQuickHealth {
	corruptLines: number[];
	daysSinceDream: number | null;
	writesSinceDream: number;
	hint: string | null;
}

export function readClueMeta(paths: CluePaths): ClueMeta {
	if (!existsSync(paths.metaPath)) return {};
	try {
		return JSON.parse(readFileSync(paths.metaPath, "utf8")) as ClueMeta;
	} catch {
		return {};
	}
}

export interface MarkDreamDoneOptions {
	/** Rule file path -> SHA-256 digest snapshot for incremental future reviews. */
	ruleHashes?: Record<string, string>;
	/** Session key (`harness:id`) that performed this review, excluded from unreviewed sessions. */
	session?: string | null;
}

const MAX_DREAM_SESSIONS = 30;

/** `leave`: groups of related entries the user chose to keep apart, so they are not brought up again until one changes. */
export function markDreamDone(
	paths: CluePaths,
	summary?: string,
	leave: readonly number[][] = [],
	opts: MarkDreamDoneOptions = {},
): ClueMeta {
	const active = new Set(inspectMemoriesFile(paths).rows.filter(r => r.status === "active").map(r => r.id));
	return withMemoryLock(paths.statsLockPath, () => {
		const meta = readClueMeta(paths);
		const at = new Date().toISOString();
		const leftAlone = [...(meta.leftAlone ?? []), ...leave.map(ids => ({ ids, at }))]
			.map(l => ({ ...l, ids: l.ids.filter(id => active.has(id)) }))
			.filter(l => l.ids.length > 1);
		const sessionKey = opts.session?.trim() || "";
		const dreamSessions = sessionKey
			? [...(meta.dreamSessions ?? []).filter(s => s !== sessionKey), sessionKey].slice(-MAX_DREAM_SESSIONS)
			: meta.dreamSessions;
		const lastDreamRuleHashes = opts.ruleHashes ? { ...opts.ruleHashes } : meta.lastDreamRuleHashes;
		const next: ClueMeta = {
			...meta,
			...(leftAlone.length > 0 || meta.leftAlone ? { leftAlone } : {}),
			...(lastDreamRuleHashes ? { lastDreamRuleHashes } : {}),
			...(dreamSessions && dreamSessions.length > 0 ? { dreamSessions } : {}),
			lastDreamAt: at,
			lastDreamSummary: summary?.trim() || meta.lastDreamSummary || null,
		};
		atomicWriteFileSync(paths.metaPath, `${JSON.stringify(next, null, 2)}\n`);
		return next;
	});
}

/**
 * O(N) fast health check used on the SessionStart boot hot path (<5ms).
 * Avoids O(N^2) pairwise comparisons so startup never risks hook timeouts.
 * Silences dream reminders automatically in read-only workers or non-allowlisted models.
 */
export function evaluateBootHealthQuick(
	config: ClueConfig,
	paths: CluePaths,
	opts: { modelName?: string | null } = {},
): BootQuickHealth {
	const { corruptLines } = inspectMemoriesFile(paths);
	const meta = readClueMeta(paths);
	const nowMs = Date.now();
	const daysSinceDream = meta.lastDreamAt ? Math.floor((nowMs - Date.parse(meta.lastDreamAt)) / 86_400_000) : null;
	const writesSinceDream = countCommitsSince(paths.home, meta.lastDreamAt ?? null);

	const gate = evaluateDreamModelGate(config, opts.modelName);
	if (gate === "blocked") {
		return { corruptLines, daysSinceDream, writesSinceDream, hint: null };
	}

	const reasons: string[] = [];
	// Cooldown: do not nag right after a completed review (within 24h) just because of follow-up writes.
	const inCooldown = daysSinceDream !== null && daysSinceDream < 1;
	if (!inCooldown && writesSinceDream >= config.limits.dreamMaxWrites) {
		reasons.push(
			t(
				`距上次整理已累计 ${writesSinceDream} 次写入`,
				`${writesSinceDream} ${plural(writesSinceDream, "write", "writes")} since the last tidy-up`,
			),
		);
	} else if (daysSinceDream !== null && daysSinceDream >= config.limits.dreamMaxDays) {
		reasons.push(
			t(
				`已 ${daysSinceDream} 天未整理`,
				`${daysSinceDream} ${plural(daysSinceDream, "day", "days")} since the last tidy-up`,
			),
		);
	}

	const hint =
		reasons.length > 0
			? tidyHint(reasons)
			: null;
	return { corruptLines, daysSinceDream, writesSinceDream, hint };
}

function tidyHint(reasons: readonly string[]): string {
	return t(
		`💡 记忆整理提醒：${reasons.join("；")}。说「整理记忆」可先看方案，确认后才会改。`,
		`💡 Memory tidy-up reminder: ${reasons.join("; ")}. Say "tidy up my memories" to see a plan first; nothing changes until you confirm.`,
	);
}

/** Record a once-in-a-while notice as shown. False when another session already showed it, or the record cannot be written now. */
export function claimNotice(paths: CluePaths, claim: (meta: ClueMeta) => Partial<ClueMeta> | null): boolean {
	if (!claim(readClueMeta(paths))) return false;
	try {
		return withMemoryLock(paths.statsLockPath, () => {
			const meta = readClueMeta(paths);
			const change = claim(meta);
			if (!change) return false;
			atomicWriteFileSync(paths.metaPath, `${JSON.stringify({ ...meta, ...change }, null, 2)}\n`);
			return true;
		}, 1000);
	} catch {
		// The next session can show it instead; a busy lock must not cost this one its memory injection.
		return false;
	}
}

/** The tidy reminder, at most once per local day across all tools and sessions. A returned reminder counts as shown. */
export function takeTidyReminder(config: ClueConfig, paths: CluePaths, opts: { modelName?: string | null } = {}): string | null {
	const today = localDay(new Date());
	if (readClueMeta(paths).lastTidyNoticeOn === today) return null;
	const { hint } = evaluateBootHealthQuick(config, paths, opts);
	return hint && claimNotice(paths, meta => (meta.lastTidyNoticeOn === today ? null : { lastTidyNoticeOn: today })) ? hint : null;
}

function isConcreteRepoPath(p: string): boolean {
	if (!p || /[*?[\]{}]/.test(p)) return false;
	return p.includes("/") || /\.[a-z0-9]{1,8}$/i.test(p);
}

function detectBrokenLinks(
	all: readonly Memory[],
	active: readonly MemoryWithStats[],
	paths: CluePaths,
	opts: HealthEvaluateOptions,
): BrokenLinkItem[] {
	const out: BrokenLinkItem[] = [];
	const byId = new Map<number, Memory>(all.map(r => [r.id, r]));

	// 1. Invalid or dead `superseded_by` pointers
	for (const m of all) {
		if (!m.superseded_by) continue;
		const target = byId.get(m.superseded_by);
		if (!target) {
			out.push({
				id: m.id,
				title: m.title,
				kind: "invalid-superseded-by",
				target: `#${m.superseded_by}`,
				detail: t(`指向不存在的记忆 #${m.superseded_by}`, `Points to missing memory #${m.superseded_by}`),
			});
		} else if (target.status === "archived" && !target.superseded_by) {
			out.push({
				id: m.id,
				title: m.title,
				kind: "invalid-superseded-by",
				target: `#${m.superseded_by}`,
				detail: t(`取代目标 #${m.superseded_by} 也已归档`, `Supersede target #${m.superseded_by} is also archived`),
			});
		} else if (target.status === "archived" && target.superseded_by) {
			out.push({
				id: m.id,
				title: m.title,
				kind: "invalid-superseded-by",
				target: `#${m.superseded_by}`,
				detail: t(
					`取代目标 #${m.superseded_by} 已归档并指向 #${target.superseded_by}（链条未压平）`,
					`Supersede target #${m.superseded_by} is archived and points to #${target.superseded_by} (chained link)`,
				),
			});
		}
	}

	// 2. Missing `evidence` sessions in recall.db (only when recall.db has indexed sessions)
	const recallPopulated = existsSync(paths.recallDbPath) && getRecallSources(paths.recallDbPath).length > 0;
	if (recallPopulated) {
		for (const m of active) {
			if (!m.evidence) continue;
			const sessionRef = m.evidence.trim().split("#")[0]?.trim() ?? "";
			if (!sessionRef || !/^[a-z]+:[a-z0-9_-]{4,}/i.test(sessionRef)) continue;
			if (!hasRecallSession(paths.recallDbPath, sessionRef)) {
				out.push({
					id: m.id,
					title: m.title,
					kind: "missing-evidence",
					target: m.evidence,
					detail: t("recall.db 中未找到对应原话会话", "Source conversation not found in recall.db"),
				});
			}
		}
	}

	// 3. Deleted / renamed concrete `paths` in current project workspace
	const cwd = opts.cwd?.trim();
	const projectKey = opts.projectKey?.trim().toLowerCase();
	if (cwd && projectKey && existsSync(cwd)) {
		for (const m of active) {
			if (m.scope !== projectKey || !m.paths || m.paths.length === 0) continue;
			for (const p of m.paths) {
				if (!isConcreteRepoPath(p)) continue;
				if (!existsSync(join(cwd, p))) {
					out.push({
						id: m.id,
						title: m.title,
						kind: "missing-path",
						target: p,
						detail: t(`工作区中已不存在路径 ${p}`, `Path ${p} no longer exists in the workspace`),
					});
				}
			}
		}
	}

	return out;
}

export function evaluateMemoryHealth(
	config: ClueConfig,
	paths: CluePaths,
	opts: HealthEvaluateOptions = {},
): MemoryHealthReport {
	const { rows: all, corruptLines } = inspectMemoriesFile(paths);
	const counts = summarizeMemoryCounts(all);
	const active = listActiveMemories(paths);
	const meta = readClueMeta(paths);

	const nowMs = Date.now();
	const daysSinceDream = meta.lastDreamAt ? Math.floor((nowMs - Date.parse(meta.lastDreamAt)) / 86_400_000) : null;
	const writesSinceDream = countCommitsSince(paths.home, meta.lastDreamAt ?? null);
	const totalHits = active.reduce((sum, m) => sum + m.hit_count, 0);

	const duplicateCandidates: DuplicateCandidate[] = [];
	const fingerprints = active.map(m => fingerprintText(`${m.title} ${m.body}`));
	for (let i = 0; i < active.length; i++) {
		const a = active[i]!;
		for (let j = i + 1; j < active.length; j++) {
			const b = active[j]!;
			if (a.scope !== b.scope) continue;
			const sim = fingerprintSimilarity(fingerprints[i]!, fingerprints[j]!);
			if (sim >= 0.52) {
				duplicateCandidates.push({
					idA: a.id,
					titleA: a.title,
					idB: b.id,
					titleB: b.title,
					scope: a.scope,
					similarity: Number(sim.toFixed(2)),
				});
			}
		}
	}

	// Expired volatile / temporary memories
	const expiredItems: ExpiredMemoryItem[] = [];
	for (const m of active) {
		if (!m.expires_at) continue;
		const expMs = Date.parse(m.expires_at);
		if (Number.isFinite(expMs) && expMs <= nowMs) {
			expiredItems.push({
				id: m.id,
				kind: m.kind,
				scope: m.scope,
				title: m.title,
				expiresAt: m.expires_at,
			});
		}
	}

	// Kind-differentiated coldness (preferences decay much more slowly than pitfalls/decisions)
	const coldItems: ColdMemoryItem[] = [];
	const baseColdThreshold = Math.max(1, config.limits.coldDays);
	for (const m of active) {
		if (m.pinned) continue;
		const updatedMs = Date.parse(m.updated_at);
		if (!Number.isFinite(updatedMs)) continue;
		const ageDays = Math.floor((nowMs - updatedMs) / 86_400_000);
		const effectiveThreshold = m.kind === "preference" ? Math.round(baseColdThreshold * 2.5) : baseColdThreshold;
		if (ageDays < effectiveThreshold) continue;
		const hitMs = m.last_hit_at ? Date.parse(m.last_hit_at) : NaN;
		const daysSinceHit = Number.isFinite(hitMs) ? Math.floor((nowMs - hitMs) / 86_400_000) : null;
		if (daysSinceHit === null || daysSinceHit >= effectiveThreshold) {
			coldItems.push({
				id: m.id,
				kind: m.kind,
				scope: m.scope,
				title: m.title,
				ageDays,
				daysSinceHit,
				activation: Number(computeMemoryActivation(m, nowMs).toFixed(3)),
			});
		}
	}
	coldItems.sort((a, b) => a.activation - b.activation || b.ageDays - a.ageDays);

	const promotionCandidates: PromotionCandidate[] = [];
	const scoped = active.filter(m => m.scope !== "global");
	const used = new Set<number>();
	for (let i = 0; i < scoped.length; i++) {
		const a = scoped[i]!;
		if (used.has(a.id)) continue;
		const group = [a];
		let bestSim = 1;
		for (let j = i + 1; j < scoped.length; j++) {
			const b = scoped[j]!;
			if (used.has(b.id) || b.scope === a.scope || b.kind !== a.kind) continue;
			const sim = textSimilarity(a.title, b.title);
			if (sim >= 0.6) {
				group.push(b);
				bestSim = Math.min(bestSim, sim);
			}
		}
		const scopes = [...new Set(group.map(g => g.scope))].sort();
		if (scopes.length >= 2) {
			for (const g of group) used.add(g.id);
			promotionCandidates.push({
				kind: a.kind,
				ids: group.map(g => g.id).sort((x, y) => x - y),
				scopes,
				title: a.title,
				similarity: Number(bestSim.toFixed(2)),
			});
		}
	}

	const misScopedCandidates = detectMisScopedGlobals(all, active, readBriefStore(paths.briefsPath));
	const brokenLinks = detectBrokenLinks(all, active, paths, opts);
	const reviewSignals = collectReviewSignals(paths, active, opts);

	const reasons: string[] = [];
	if (corruptLines.length > 0) {
		reasons.push(
			t(
				`memories.jsonl 存在 ${corruptLines.length} 行格式损坏`,
				`memories.jsonl has ${corruptLines.length} corrupt ${plural(corruptLines.length, "line", "lines")}`,
			),
		);
	}
	if (expiredItems.length > 0) {
		reasons.push(
			t(
				`${expiredItems.length} 条临时/易变记忆已过复核期`,
				`${expiredItems.length} temporary or volatile ${plural(expiredItems.length, "memory has", "memories have")} passed the review date`,
			),
		);
	}
	if (brokenLinks.length > 0) {
		reasons.push(
			t(
				`检测到 ${brokenLinks.length} 处断链或路径漂移`,
				`${brokenLinks.length} broken ${plural(brokenLinks.length, "link or path", "links or paths")} detected`,
			),
		);
	}
	if (duplicateCandidates.length > 0) {
		reasons.push(
			t(
				`发现 ${duplicateCandidates.length} 组高度相似条目`,
				`${duplicateCandidates.length} ${plural(duplicateCandidates.length, "group", "groups")} of highly similar entries found`,
			),
		);
	}
	if (misScopedCandidates.length > 0) {
		reasons.push(
			t(
				`${misScopedCandidates.length} 条全局记忆疑似属于特定项目`,
				`${misScopedCandidates.length} global ${plural(misScopedCandidates.length, "memory", "memories")} may belong to a specific project`,
			),
		);
	}
	if (coldItems.length > 0) {
		reasons.push(
			t(
				`${coldItems.length} 条超过 ${baseColdThreshold} 天未命中`,
				`${coldItems.length} ${plural(coldItems.length, "entry", "entries")} unused for over ${baseColdThreshold} days`,
			),
		);
	}
	if (promotionCandidates.length > 0) {
		reasons.push(
			t(
				`${promotionCandidates.length} 项跨项目经验可升为全局`,
				`${promotionCandidates.length} cross-project ${plural(promotionCandidates.length, "lesson", "lessons")} could move to global`,
			),
		);
	}
	if (reviewSignals.length > 0) {
		const counts: string[] = [];
		const byType = new Map<string, number>();
		for (const s of reviewSignals) byType.set(s.type, (byType.get(s.type) ?? 0) + 1);
		if (byType.get("version-mismatch")) {
			counts.push(t(`${byType.get("version-mismatch")} 项版本不一致`, `${byType.get("version-mismatch")} version mismatch`));
		}
		if (byType.get("implementation-change")) {
			counts.push(t(`${byType.get("implementation-change")} 项实现已变更`, `${byType.get("implementation-change")} implementation changed`));
		}
		if (byType.get("procedure-requirement")) {
			counts.push(
				t(
					`${byType.get("procedure-requirement")} 项疑似流程表述过强`,
					`${byType.get("procedure-requirement")} procedure wording to review`,
				),
			);
		}
		reasons.push(
			t(
				`复核提示：${counts.join("、")}（仅列证据，不自动改写）`,
				`Review notes: ${counts.join(", ")} (evidence only; nothing is changed automatically)`,
			),
		);
	}
	const inCooldown = daysSinceDream !== null && daysSinceDream < 1;
	if (!inCooldown && writesSinceDream >= config.limits.dreamMaxWrites) {
		reasons.push(
			t(
				`距上次整理已累计 ${writesSinceDream} 次写入`,
				`${writesSinceDream} ${plural(writesSinceDream, "write", "writes")} since the last tidy-up`,
			),
		);
	} else if (daysSinceDream !== null && daysSinceDream >= config.limits.dreamMaxDays) {
		reasons.push(
			t(
				`已 ${daysSinceDream} 天未整理`,
				`${daysSinceDream} ${plural(daysSinceDream, "day", "days")} since the last tidy-up`,
			),
		);
	}

	const status = reasons.length > 0 ? "attention" : "healthy";
	const hint =
		status === "attention"
			? tidyHint(reasons.slice(0, 2))
			: null;

	return {
		status,
		reasons,
		hint,
		metrics: {
			...counts,
			corruptLines,
			totalHits,
			daysSinceDream,
			writesSinceDream,
			duplicateCandidates,
			expiredItems,
			brokenLinks,
			coldItems,
			promotionCandidates,
			misScopedCandidates,
			reviewSignals,
		},
	};
}

const GENERIC_PROJECT_TOKENS = new Set(["global", "test", "tmp", "temp", "app", "web", "src", "dev", "docs"]);

function escapeRegExp(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function detectMisScopedGlobals(
	all: readonly { scope: string }[],
	active: readonly MemoryWithStats[],
	briefs: Readonly<Record<string, unknown>>,
): MisScopedCandidate[] {
	const projectKeys = new Set<string>();
	for (const r of all) {
		const s = r.scope.trim().toLowerCase();
		if (s && s.length >= 3 && !GENERIC_PROJECT_TOKENS.has(s)) projectKeys.add(s);
	}
	for (const k of Object.keys(briefs)) {
		const s = k.trim().toLowerCase();
		if (s && s.length >= 3 && !GENERIC_PROJECT_TOKENS.has(s)) projectKeys.add(s);
	}
	if (projectKeys.size === 0) return [];

	const matchers = [...projectKeys]
		.sort((a, b) => b.length - a.length)
		.map(key => ({
			key,
			re: new RegExp(`(?:^|[^a-z0-9_-])${escapeRegExp(key)}(?:$|[^a-z0-9_-])`, "i"),
		}));

	const crossProjectRe = /(?:所有项目|跨项目|全局|通用|all projects|cross-project|global)/i;
	const out: MisScopedCandidate[] = [];
	for (const m of active) {
		if (m.pinned || m.scope !== "global") continue;
		if (m.kind !== "pitfall" && m.kind !== "decision") continue;
		if (crossProjectRe.test(m.title) || crossProjectRe.test(m.body)) continue;

		const hits = new Map<string, string>();
		const tagText = m.tags.join(" ");
		for (const { key, re } of matchers) {
			// Match only title or tags (NOT `source`, which records where a general lesson was discovered).
			if (re.test(m.title)) {
				hits.set(key, "title");
			} else if (m.tags.some(t => t.toLowerCase() === key) || re.test(tagText)) {
				hits.set(key, "tags");
			}
		}
		if (hits.size === 0) continue;

		// Collapse prefix families (e.g. `foo-app` implies `foo`; keep only the most specific key).
		const matchedKeys = [...hits.keys()];
		const specific = matchedKeys.filter(k => !matchedKeys.some(other => other !== k && other.startsWith(`${k}-`)));
		if (specific.length !== 1) continue;

		const suggestedScope = specific[0]!;
		out.push({
			id: m.id,
			kind: m.kind,
			title: m.title,
			currentScope: "global",
			suggestedScope,
			matchedIn: hits.get(suggestedScope)!,
		});
	}
	return out;
}
