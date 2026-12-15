import { existsSync, readFileSync } from "node:fs";
import { getRecentUnreviewedSessions, type RecentSessionAnchor } from "../recall/store.ts";
import { formatProjectBrief, readBriefStore } from "./brief.ts";
import { evaluateDreamModelGate, type ClueConfig, type CluePaths, type InvokerInfo } from "./config.ts";
import { countCommitsSince, getRecentMemoryCommits } from "./git.ts";
import { atomicWriteFileSync } from "./lock.ts";
import {
	MEMORY_KIND_LABEL,
	applyMemoryBatch,
	inspectMemoriesFile,
	listActiveMemories,
	partitionBootMemories,
	summarizeMemoryCounts,
	textSimilarity,
	type MemoryBatchOperation,
	type MemoryBatchResult,
	type MemoryKind,
	type MemoryWithStats,
} from "./memory.ts";

export interface ClueMeta {
	lastDreamAt?: string | null;
	lastDreamSummary?: string | null;
}

export interface DuplicateCandidate {
	idA: number;
	titleA: string;
	idB: number;
	titleB: string;
	scope: string;
	similarity: number;
}

export interface ColdMemoryItem {
	id: number;
	kind: MemoryKind;
	scope: string;
	title: string;
	ageDays: number;
	daysSinceHit: number | null;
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

export interface DreamPlanAction {
	index: number;
	type: "rescope" | "supersede" | "archive";
	id: number;
	title: string;
	fromScope?: string;
	toScope?: string;
	supersededBy?: number;
	reason: string;
}

export interface DreamPlan {
	schemaVersion: 2;
	health: MemoryHealthReport;
	actions: DreamPlanAction[];
	unreviewedSessions: RecentSessionAnchor[];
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
		coldItems: ColdMemoryItem[];
		promotionCandidates: PromotionCandidate[];
		misScopedCandidates: MisScopedCandidate[];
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

export function markDreamDone(paths: CluePaths, summary?: string): ClueMeta {
	const meta = readClueMeta(paths);
	const next: ClueMeta = {
		...meta,
		lastDreamAt: new Date().toISOString(),
		lastDreamSummary: summary?.trim() || meta.lastDreamSummary || null,
	};
	atomicWriteFileSync(paths.metaPath, `${JSON.stringify(next, null, 2)}\n`);
	return next;
}

/**
 * O(N) fast health check used on the SessionStart boot hot path (<5ms).
 * Avoids O(N^2) pairwise bigram comparisons so startup never risks hook timeouts.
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
	if (writesSinceDream >= config.limits.dreamMaxWrites) reasons.push(`距上次整理已累计 ${writesSinceDream} 次写入`);
	else if (daysSinceDream !== null && daysSinceDream >= config.limits.dreamMaxDays) {
		reasons.push(`已 ${daysSinceDream} 天未整理`);
	}

	const hint =
		reasons.length > 0
			? `💡 记忆整理提醒：${reasons.join("；")}。可使用「记忆体检」查看整理方案。`
			: null;
	return { corruptLines, daysSinceDream, writesSinceDream, hint };
}

export function evaluateMemoryHealth(config: ClueConfig, paths: CluePaths): MemoryHealthReport {
	const { rows: all, corruptLines } = inspectMemoriesFile(paths);
	const counts = summarizeMemoryCounts(all);
	const active = listActiveMemories(paths);
	const meta = readClueMeta(paths);

	const nowMs = Date.now();
	const daysSinceDream = meta.lastDreamAt ? Math.floor((nowMs - Date.parse(meta.lastDreamAt)) / 86_400_000) : null;
	const writesSinceDream = countCommitsSince(paths.home, meta.lastDreamAt ?? null);
	const totalHits = active.reduce((sum, m) => sum + m.hit_count, 0);

	const duplicateCandidates: DuplicateCandidate[] = [];
	for (let i = 0; i < active.length; i++) {
		const a = active[i]!;
		for (let j = i + 1; j < active.length; j++) {
			const b = active[j]!;
			if (a.scope !== b.scope) continue;
			const sim = textSimilarity(`${a.title} ${a.body}`, `${b.title} ${b.body}`);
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

	const coldItems: ColdMemoryItem[] = [];
	const coldThreshold = Math.max(1, config.limits.coldDays);
	for (const m of active) {
		if (m.pinned) continue;
		const updatedMs = Date.parse(m.updated_at);
		if (!Number.isFinite(updatedMs)) continue;
		const ageDays = Math.floor((nowMs - updatedMs) / 86_400_000);
		if (ageDays < coldThreshold) continue;
		const hitMs = m.last_hit_at ? Date.parse(m.last_hit_at) : NaN;
		const daysSinceHit = Number.isFinite(hitMs) ? Math.floor((nowMs - hitMs) / 86_400_000) : null;
		if (daysSinceHit === null || daysSinceHit >= coldThreshold) {
			coldItems.push({ id: m.id, kind: m.kind, scope: m.scope, title: m.title, ageDays, daysSinceHit });
		}
	}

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

	const reasons: string[] = [];
	if (corruptLines.length > 0) reasons.push(`memories.jsonl 存在 ${corruptLines.length} 行格式损坏`);
	if (duplicateCandidates.length > 0) reasons.push(`发现 ${duplicateCandidates.length} 组高度相似条目`);
	if (misScopedCandidates.length > 0) reasons.push(`${misScopedCandidates.length} 条全局记忆疑似属于特定项目`);
	if (coldItems.length > 0) reasons.push(`${coldItems.length} 条超过 ${coldThreshold} 天未命中`);
	if (promotionCandidates.length > 0) reasons.push(`${promotionCandidates.length} 项跨项目经验可升为全局`);
	if (writesSinceDream >= config.limits.dreamMaxWrites) reasons.push(`距上次整理已累计 ${writesSinceDream} 次写入`);
	else if (daysSinceDream !== null && daysSinceDream >= config.limits.dreamMaxDays) {
		reasons.push(`已 ${daysSinceDream} 天未整理`);
	}

	const status = reasons.length > 0 ? "attention" : "healthy";
	const hint =
		status === "attention"
			? `💡 记忆整理提醒：${reasons.slice(0, 2).join("；")}。可使用「记忆体检」查看整理方案。`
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
			coldItems,
			promotionCandidates,
			misScopedCandidates,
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

/**
 * Build a deterministic, executable tidy plan from current health signals:
 * - Duplicate pairs -> supersede the weaker/older duplicate into the stronger one
 * - Mis-scoped global pitfalls/decisions -> rescope to the matched project
 * - Stale cold items -> archive
 * Plus recent unreviewed sessions for on-demand review.
 */
export function buildDreamPlan(config: ClueConfig, paths: CluePaths): DreamPlan {
	const health = evaluateMemoryHealth(config, paths);
	const m = health.metrics;
	const meta = readClueMeta(paths);
	const active = listActiveMemories(paths);
	const byId = new Map<number, MemoryWithStats>(active.map(r => [r.id, r]));
	const actions: DreamPlanAction[] = [];
	const claimedIds = new Set<number>();

	for (const d of m.duplicateCandidates) {
		const a = byId.get(d.idA);
		const b = byId.get(d.idB);
		if (!a || !b) continue;
		if (a.pinned && b.pinned) continue;
		let keep = a;
		let drop = b;
		if (b.pinned && !a.pinned) {
			keep = b;
			drop = a;
		} else if (!a.pinned && !b.pinned) {
			if (b.hit_count > a.hit_count || (b.hit_count === a.hit_count && b.updated_at > a.updated_at)) {
				keep = b;
				drop = a;
			}
		}
		if (drop.pinned || claimedIds.has(drop.id)) continue;
		claimedIds.add(drop.id);
		actions.push({
			index: actions.length + 1,
			type: "supersede",
			id: drop.id,
			title: drop.title,
			supersededBy: keep.id,
			reason: `与 #${keep.id}（${keep.title}）相似度 ${d.similarity}`,
		});
	}

	for (const ms of m.misScopedCandidates) {
		if (claimedIds.has(ms.id)) continue;
		claimedIds.add(ms.id);
		actions.push({
			index: actions.length + 1,
			type: "rescope",
			id: ms.id,
			title: ms.title,
			fromScope: ms.currentScope,
			toScope: ms.suggestedScope,
			reason: `${ms.matchedIn} 指向项目 ${ms.suggestedScope}`,
		});
	}

	for (const c of m.coldItems) {
		if (claimedIds.has(c.id)) continue;
		claimedIds.add(c.id);
		actions.push({
			index: actions.length + 1,
			type: "archive",
			id: c.id,
			title: c.title,
			reason: `${c.ageDays} 天前更新，${c.daysSinceHit === null ? "从未命中" : `${c.daysSinceHit} 天未命中`}`,
		});
	}

	const unreviewedSessions = getRecentUnreviewedSessions(paths.recallDbPath, {
		afterIso: meta.lastDreamAt ?? null,
		limit: 8,
	});

	return {
		schemaVersion: 2,
		health,
		actions,
		unreviewedSessions,
	};
}

export function executeDreamPlan(
	config: ClueConfig,
	paths: CluePaths,
	opts: {
		invoker: InvokerInfo;
		indices?: readonly number[];
		operations?: readonly MemoryBatchOperation[];
		markDone?: boolean;
		forcePin?: boolean;
	},
): MemoryBatchResult {
	let ops: MemoryBatchOperation[];
	if (opts.operations && opts.operations.length > 0) {
		ops = [...opts.operations];
	} else {
		const plan = buildDreamPlan(config, paths);
		const wanted = opts.indices && opts.indices.length > 0 ? new Set(opts.indices) : null;
		const selected = wanted ? plan.actions.filter(a => wanted.has(a.index)) : plan.actions;
		ops = selected.map((a): MemoryBatchOperation => {
			if (a.type === "rescope") return { type: "rescope", id: a.id, toScope: a.toScope ?? "global", reason: a.reason };
			if (a.type === "supersede") {
				return { type: "supersede", id: a.id, supersededBy: a.supersededBy ?? 0, reason: a.reason };
			}
			return { type: "archive", id: a.id, reason: a.reason };
		});
	}

	const res = applyMemoryBatch(config, paths, ops, {
		invoker: opts.invoker,
		forcePin: opts.forcePin,
		summary: `整理 ${ops.length} 项建议`,
	});
	if (res.ok && opts.markDone) {
		markDreamDone(paths, res.message);
	}
	return res;
}

function shortExcerpt(text: string, maxLen: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	const chars = [...flat];
	return chars.length <= maxLen ? flat : `${chars.slice(0, maxLen).join("")}…`;
}

/**
 * Build a lean, incremental "Dream" verification packet (inspired by Anthropic's dreaming loop):
 * instead of dumping every memory into context, surfaces ONLY high-signal deltas:
 * 1) Pinned core overflow, 2) Duplicate pairs (with bodies), 3) Cross-project promotions,
 * 4) Cold items, 5) Recent unreviewed sessions from `recall.db` for factual cross-checking.
 * Pass `{ full: true }` to include the complete active memory list.
 */
export function buildDreamPacket(config: ClueConfig, paths: CluePaths, opts: { full?: boolean } = {}): string {
	const plan = buildDreamPlan(config, paths);
	const health = plan.health;
	const m = health.metrics;
	const briefs = readBriefStore(paths.briefsPath);
	const active = listActiveMemories(paths);
	const byId = new Map<number, MemoryWithStats>(active.map(r => [r.id, r]));
	const globalPart = partitionBootMemories(config, paths, null);
	const commits = getRecentMemoryCommits(paths.home, 10);
	const unreviewed = plan.unreviewedSessions;

	const out: string[] = [
		"=== CLUE 记忆增量体检包（含可执行整理方案） ===",
		"整理方案应由用户确认后再执行。",
		`活跃记忆：${m.totalActive} 条（偏好 ${m.byKind.preference} · 决定 ${m.byKind.decision} · 踩坑 ${m.byKind.pitfall} · 置顶 ${m.pinned} · 归档 ${m.archived}）`,
		`置顶核心预算：${globalPart.pinnedCharsUsed}/${config.limits.bootCoreChars} 字${globalPart.pinnedOverflow > 0 ? `（⚠️ ${globalPart.pinnedOverflow} 条置顶被挤出 CORE，建议把工作流细节请出核心区，并列清单供用户手动 unpin/精简）` : "（正常）"}`,
		`主动查阅累计：${m.totalHits} 次 | 距上次整理：${m.daysSinceDream === null ? "从未" : `${m.daysSinceDream} 天`} / ${m.writesSinceDream} 次提交`,
		"",
		"【整理原则】",
		"1. 置顶（📌）条目受系统锁死保护，AI 绝不直接改动；若核心区超额，只列精简/降级建议供用户手动放行。",
		"2. 下方「可执行整理方案」需用户确认后再执行：`clue dream --apply`（全部）或 `clue dream --apply --only 1,3`（按序号），整批只生成 1 个提交，随时 `clue undo` 一键撤回。",
		"3. 核查冲突或过时的条目，按需补充便于检索的标签。",
		"4. 需要核实历史背景时，可使用 `memory_show` 查阅原话。",
		"5. 整理后可使用 `clue receipt` 查看变更，并执行 `clue dream --mark-done`。",
	];

	if (m.corruptLines.length > 0) {
		out.push("", `⚠️ memories.jsonl 第 ${m.corruptLines.join(", ")} 行损坏，请先运行 \`clue restore\` 修复。`);
	}

	if (plan.actions.length > 0) {
		out.push("", `--- 可执行整理方案（共 ${plan.actions.length} 项；确认后执行 \`clue dream --apply [--only 序号]\`） ---`);
		for (const a of plan.actions) {
			if (a.type === "rescope") {
				out.push(`${a.index}. [改范围] #${a.id}「${a.title}」：${a.fromScope} → ${a.toScope}（${a.reason}）`);
			} else if (a.type === "supersede") {
				out.push(`${a.index}. [合并取代] #${a.id}「${a.title}」→ 归档并指向 #${a.supersededBy}（${a.reason}）`);
			} else {
				out.push(`${a.index}. [归档冷条] #${a.id}「${a.title}」（${a.reason}）`);
			}
		}
	} else {
		out.push("", "--- 可执行整理方案 ---", "（当前无自动整理建议，库状态干净。）");
	}

	if (globalPart.pinnedOverflow > 0) {
		const demoted = globalPart.index.filter(r => r.pinned);
		out.push(
			"",
			`--- 被挤出开场 CORE 的置顶条目 (${globalPart.pinnedOverflow} 条，建议合并或取消置顶) ---`,
			...demoted.map(r => `- 📌 #${r.id} [${MEMORY_KIND_LABEL[r.kind]} · ${r.scope}] ${r.title} — ${r.body}`),
		);
	}

	if (m.duplicateCandidates.length > 0) {
		out.push("", "--- 疑似重复条目（含正文对照） ---");
		for (const d of m.duplicateCandidates.slice(0, 12)) {
			const a = byId.get(d.idA);
			const b = byId.get(d.idB);
			out.push(`- [${d.scope}] #${d.idA}「${d.titleA}」 ↔ #${d.idB}「${d.titleB}」(相似度 ${d.similarity})`);
			if (a) out.push(`    #${a.id}: ${a.body}`);
			if (b) out.push(`    #${b.id}: ${b.body}`);
		}
	}

	if (m.promotionCandidates.length > 0) {
		out.push(
			"",
			"--- 可升级为全局的跨项目经验 ---",
			...m.promotionCandidates.map(
				p => `- [${MEMORY_KIND_LABEL[p.kind]}] #${p.ids.join(" #")} (${p.scopes.join(", ")})：${p.title}`,
			),
		);
	}

	const missingTags = active.filter(r => !r.pinned && r.tags.length === 0);
	if (missingTags.length > 0) {
		out.push(
			"",
			`--- 缺少标签的条目 (${missingTags.length} 条) ---`,
			...missingTags.slice(0, 8).map(r => `- #${r.id} [${MEMORY_KIND_LABEL[r.kind]} · ${r.scope}] ${r.title}`),
		);
	}

	if (unreviewed.length > 0) {
		out.push(
			"",
			`--- 近期未复盘对话 (${unreviewed.length} 场，按需说「复盘第 N 场」并用 \`memory_show <id>\` 核对原话) ---`,
			...unreviewed.map((s, idx) => {
				const shortId = s.id.length > 24 ? s.id.slice(0, 24) : s.id;
				const tail = s.lastUserMsg && s.lastUserMsg !== s.firstUserMsg ? ` → 「${shortExcerpt(s.lastUserMsg, 44)}」` : "";
				return `${idx + 1}. [${s.updatedAt.slice(5, 16).replace("T", " ")} | ${s.harness} | ${s.project} | ${shortId} | ${s.msgCount}条] 「${shortExcerpt(s.firstUserMsg, 52)}」${tail}`;
			}),
		);
	}

	const briefKeys = Object.keys(briefs).sort();
	if (briefKeys.length > 0) {
		out.push(
			"",
			"--- 项目现状卡 ---",
			...briefKeys.map(k => `[${k}] (${briefs[k]!.updated_at.slice(0, 10)})\n${formatProjectBrief(briefs[k]!)}`),
		);
	}

	if (opts.full) {
		out.push(
			"",
			`--- 全部活跃记忆 (${active.length} 条) ---`,
			...active.map(r => `- ${r.pinned ? "📌 " : ""}#${r.id} [${MEMORY_KIND_LABEL[r.kind]} · ${r.scope}] ${r.title} — ${r.body}${r.boundary ? `（边界：${r.boundary}）` : ""}`),
		);
	} else {
		out.push("", `（为控制上下文开销，未全量倾倒全部 ${active.length} 条记忆；按需用 \`memory_get <id>\` 展开，或运行 \`clue dream --full\` 查看全量。）`);
	}

	if (commits.length > 0) {
		out.push("", "--- 最近提交 ---", ...commits);
	}
	return out.join("\n");
}
