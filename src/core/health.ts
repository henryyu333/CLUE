import { existsSync, readFileSync } from "node:fs";
import { getRecentUnreviewedSessions } from "../recall/store.ts";
import { formatProjectBrief, readBriefStore } from "./brief.ts";
import type { ClueConfig, CluePaths } from "./config.ts";
import { countCommitsSince, getRecentMemoryCommits } from "./git.ts";
import { atomicWriteFileSync } from "./lock.ts";
import {
	MEMORY_KIND_LABEL,
	inspectMemoriesFile,
	listActiveMemories,
	partitionBootMemories,
	readMemories,
	summarizeMemoryCounts,
	textSimilarity,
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
 */
export function evaluateBootHealthQuick(config: ClueConfig, paths: CluePaths): BootQuickHealth {
	const { corruptLines } = inspectMemoriesFile(paths);
	const meta = readClueMeta(paths);
	const nowMs = Date.now();
	const daysSinceDream = meta.lastDreamAt ? Math.floor((nowMs - Date.parse(meta.lastDreamAt)) / 86_400_000) : null;
	const writesSinceDream = countCommitsSince(paths.home, meta.lastDreamAt ?? null);

	const reasons: string[] = [];
	if (writesSinceDream >= config.limits.dreamMaxWrites) reasons.push(`距上次整理已累计 ${writesSinceDream} 次写入`);
	else if (daysSinceDream !== null && daysSinceDream >= config.limits.dreamMaxDays) {
		reasons.push(`已 ${daysSinceDream} 天未整理`);
	}

	const hint =
		reasons.length > 0 ? `💡 记忆体检提醒：${reasons.join("；")}（有空说「记忆体检」做增量核对）。` : null;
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

	const reasons: string[] = [];
	if (corruptLines.length > 0) reasons.push(`memories.jsonl 存在 ${corruptLines.length} 行格式损坏`);
	if (duplicateCandidates.length > 0) reasons.push(`发现 ${duplicateCandidates.length} 组高度相似条目`);
	if (coldItems.length > 0) reasons.push(`${coldItems.length} 条超过 ${coldThreshold} 天未命中`);
	if (promotionCandidates.length > 0) reasons.push(`${promotionCandidates.length} 项跨项目经验可升为全局`);
	if (writesSinceDream >= config.limits.dreamMaxWrites) reasons.push(`距上次整理已累计 ${writesSinceDream} 次写入`);
	else if (daysSinceDream !== null && daysSinceDream >= config.limits.dreamMaxDays) {
		reasons.push(`已 ${daysSinceDream} 天未整理`);
	}

	const status = reasons.length > 0 ? "attention" : "healthy";
	const hint =
		status === "attention" ? `💡 记忆体检提醒：${reasons.slice(0, 2).join("；")}（有空说「记忆体检」整理）。` : null;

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
		},
	};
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
	const health = evaluateMemoryHealth(config, paths);
	const m = health.metrics;
	const meta = readClueMeta(paths);
	const briefs = readBriefStore(paths.briefsPath);
	const active = listActiveMemories(paths);
	const byId = new Map<number, MemoryWithStats>(active.map(r => [r.id, r]));
	const globalPart = partitionBootMemories(config, paths, null);
	const commits = getRecentMemoryCommits(paths.home, 10);
	const unreviewed = getRecentUnreviewedSessions(paths.recallDbPath, {
		afterIso: meta.lastDreamAt ?? null,
		limit: 8,
	});

	const out: string[] = [
		"=== CLUE 记忆增量体检包 ===",
		`活跃记忆：${m.totalActive} 条（偏好 ${m.byKind.preference} · 决定 ${m.byKind.decision} · 踩坑 ${m.byKind.pitfall} · 置顶 ${m.pinned} · 归档 ${m.archived}）`,
		`置顶核心预算：${globalPart.pinnedCharsUsed}/${config.limits.bootCoreChars} 字${globalPart.pinnedOverflow > 0 ? `（⚠️ ${globalPart.pinnedOverflow} 条置顶被挤出 CORE，建议精简或用 \`clue unpin\`）` : "（正常）"}`,
		`主动查阅累计：${m.totalHits} 次 | 距上次整理：${m.daysSinceDream === null ? "从未" : `${m.daysSinceDream} 天`} / ${m.writesSinceDream} 次提交`,
		"",
		"【整理原则】",
		"1. 置顶（📌）条目受用户保护，AI 无权直接修改或归档；如需精简置顶，只列出建议由用户在终端执行 `clue unpin` / `clue update --force-pin`。",
		"2. 重复条目合并为更精炼的一条（`memory_update` + `memory_forget`）；过时条目归档；为容易泛化的偏好补上适用边界 `boundary`。",
		"3. 对照下方「近期未复盘对话」，必要时用 `memory_show` 核对原话，修正记错的旧笔记或补记漏掉的硬结论。",
		"4. 整理完运行 `clue receipt` 输出 3~5 行清单，再执行 `clue dream --mark-done`。",
	];

	if (m.corruptLines.length > 0) {
		out.push("", `⚠️ memories.jsonl 第 ${m.corruptLines.join(", ")} 行损坏，请先运行 \`clue restore\` 修复。`);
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

	if (m.coldItems.length > 0) {
		out.push(
			"",
			`--- 长期未命中条目 (${m.coldItems.length} 条，展示前 15 条) ---`,
			...m.coldItems.slice(0, 15).map(
				c =>
					`- #${c.id} [${MEMORY_KIND_LABEL[c.kind]} · ${c.scope}] ${c.title}（${c.ageDays} 天前更新，${c.daysSinceHit === null ? "从未命中" : `${c.daysSinceHit} 天未命中`}）`,
			),
		);
	}

	if (unreviewed.length > 0) {
		out.push(
			"",
			`--- 近期未复盘对话 (${unreviewed.length} 场，可用 \`memory_show <id>\` 核对原话) ---`,
			...unreviewed.map(s => {
				const shortId = s.id.length > 24 ? s.id.slice(0, 24) : s.id;
				const tail = s.lastUserMsg && s.lastUserMsg !== s.firstUserMsg ? ` → 「${shortExcerpt(s.lastUserMsg, 44)}」` : "";
				return `- [${s.updatedAt.slice(5, 16).replace("T", " ")} | ${s.harness} | ${s.project} | ${shortId} | ${s.msgCount}条] 「${shortExcerpt(s.firstUserMsg, 52)}」${tail}`;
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
