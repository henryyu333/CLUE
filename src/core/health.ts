import { existsSync, readFileSync } from "node:fs";
import type { ClueConfig, CluePaths } from "./config.ts";
import { countCommitsSince, getRecentMemoryCommits } from "./git.ts";
import { atomicWriteFileSync } from "./lock.ts";
import {
	MEMORY_KIND_LABEL,
	listActiveMemories,
	readMemories,
	summarizeMemoryCounts,
	textSimilarity,
	type MemoryKind,
} from "./memory.ts";
import { formatProjectBrief, readBriefStore } from "./brief.ts";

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
		totalHits: number;
		daysSinceDream: number | null;
		writesSinceDream: number;
		duplicateCandidates: DuplicateCandidate[];
		coldItems: ColdMemoryItem[];
		promotionCandidates: PromotionCandidate[];
	};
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

export function evaluateMemoryHealth(config: ClueConfig, paths: CluePaths): MemoryHealthReport {
	const all = readMemories(paths);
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
			totalHits,
			daysSinceDream,
			writesSinceDream,
			duplicateCandidates,
			coldItems,
			promotionCandidates,
		},
	};
}

export function buildDreamPacket(config: ClueConfig, paths: CluePaths): string {
	const health = evaluateMemoryHealth(config, paths);
	const m = health.metrics;
	const briefs = readBriefStore(paths.briefsPath);
	const active = listActiveMemories(paths);
	const commits = getRecentMemoryCommits(paths.home, 10);

	const out: string[] = [
		"=== CLUE 记忆体检包 ===",
		`活跃记忆：${m.totalActive} 条（偏好 ${m.byKind.preference} · 决定 ${m.byKind.decision} · 踩坑 ${m.byKind.pitfall} · 置顶 ${m.pinned} · 归档 ${m.archived}）`,
		`主动查阅累计：${m.totalHits} 次 | 距上次整理：${m.daysSinceDream === null ? "从未" : `${m.daysSinceDream} 天`} / ${m.writesSinceDream} 次提交`,
		"",
		"【整理原则】",
		"1. 置顶（📌）条目受用户保护，除非用户明确同意，不要修改或归档。",
		"2. 重复条目合并为更精炼的一条（update + forget）；过期或不再适用的条目归档（forget）。",
		"3. 整理完运行 `clue receipt` 输出本轮精简清单，再执行 `clue dream --mark-done`。",
	];

	if (m.duplicateCandidates.length > 0) {
		out.push(
			"",
			"--- 疑似重复条目 ---",
			...m.duplicateCandidates.map(
				d => `- [${d.scope}] #${d.idA}「${d.titleA}」 ↔ #${d.idB}「${d.titleB}」(相似度 ${d.similarity})`,
			),
		);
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
			"--- 长期未命中条目 ---",
			...m.coldItems.map(
				c =>
					`- #${c.id} [${MEMORY_KIND_LABEL[c.kind]} · ${c.scope}] ${c.title}（${c.ageDays} 天前更新，${c.daysSinceHit === null ? "从未命中" : `${c.daysSinceHit} 天未命中`}）`,
			),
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

	out.push(
		"",
		`--- 全部活跃记忆 (${active.length} 条) ---`,
		...active.map(r => `- ${r.pinned ? "📌 " : ""}#${r.id} [${MEMORY_KIND_LABEL[r.kind]} · ${r.scope}] ${r.title} — ${r.body}`),
	);

	if (commits.length > 0) {
		out.push("", "--- 最近提交 ---", ...commits);
	}
	return out.join("\n");
}
