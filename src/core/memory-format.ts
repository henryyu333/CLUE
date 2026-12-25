import { MEMORY_KIND_LABEL, type Memory, type MemoryKind, type MemoryWithStats } from "./memory-store.ts";
import type { MemoryQuote } from "../recall/origin.ts";
import type { BootRecord } from "./boot-record.ts";
import { localDay } from "./text.ts";

/** Whose words an entry rests on. Pitfalls are findings, so only an existing quote is worth a line there. */
function formatBasis(m: Memory, quote: MemoryQuote | undefined): string {
	if (quote) return `  依据：用户原话「${quote.text}」（${localDay(quote.savedAt)}）`;
	return m.kind === "pitfall" ? "" : "  依据：没有保存用户原话";
}

export function formatMemoryDetail(m: MemoryWithStats, quote?: MemoryQuote): string {
	const pin = m.pinned ? "📌 " : "";
	const arch =
		m.status === "archived"
			? m.superseded_by
				? ` · 已归档（被 #${m.superseded_by} 取代）`
				: " · 已归档"
			: "";
	const savedOn = localDay(m.created_at);
	const changedOn = localDay(m.updated_at);
	const saved = savedOn ? `  记于：${savedOn}${changedOn && changedOn !== savedOn ? `（${changedOn} 改过）` : ""}` : "";
	const boundary = m.boundary ? `  边界：${m.boundary}` : "";
	const paths = m.paths && m.paths.length > 0 ? `  范围：${m.paths.join(", ")}` : "";
	const evidence = m.evidence ? `  原文：${m.evidence}` : "";
	const aliases = m.aliases && m.aliases.length > 0 ? `  别名：${m.aliases.join(", ")}` : "";
	const expires = m.expires_at ? `  复核期：${m.expires_at.slice(0, 10)}` : "";
	const tags = m.tags.length > 0 ? `  标签：${m.tags.join(", ")}` : "";
	const src = m.source ? `  溯源：${m.source}` : "";
	const meta = [saved, formatBasis(m, quote), boundary, paths, evidence, aliases, expires, tags, src].filter(Boolean).join("\n");
	return [
		`${pin}#${m.id} [${MEMORY_KIND_LABEL[m.kind]} · ${m.scope}${arch}] ${m.title}`,
		`  ${m.body}`,
		...(meta ? [meta] : []),
	].join("\n");
}

export function formatMemoryList(items: readonly MemoryWithStats[], quotes: ReadonlyMap<number, MemoryQuote>): string {
	if (items.length === 0) return "没有匹配的记忆条目。";
	return items.map(m => formatMemoryDetail(m, quotes.get(m.id))).join("\n\n");
}

export function formatMemorySearch(
	hits: readonly MemoryWithStats[],
	quotes: ReadonlyMap<number, MemoryQuote>,
	unmatched: readonly string[],
): string {
	if (hits.length === 0) return "未检索到匹配的记忆（可换近义词用 | 分隔重试）。";
	const hint = unmatched.length > 0
		? `⚠️ 没有匹配到：${unmatched.map(t => `「${t}」`).join("")}。下面的结果可能不相关，请换近义词用 | 分隔再搜一次。\n\n`
		: "";
	return hint + formatMemoryList(hits, quotes);
}

export function formatMemoryIndexLine(m: Memory): string {
	const pin = m.pinned ? "📌 " : "";
	const scopeTag = m.scope === "global" ? " · global" : "";
	const pathTag = m.paths && m.paths.length > 0 ? ` · ${m.paths.slice(0, 2).join("/")}` : "";
	return `- #${m.id} [${pin}${MEMORY_KIND_LABEL[m.kind]}${scopeTag}${pathTag}] ${m.title}`;
}

/** Title line inside the grouped boot index; kind and scope are stated once by the group heading. */
export function formatGroupedIndexLine(m: Memory): string {
	const pin = m.pinned ? "📌 " : "";
	const pathTag = m.paths && m.paths.length > 0 ? `（${m.paths.slice(0, 2).join("/")}）` : "";
	return `- #${m.id} ${pin}${m.title}${pathTag}`;
}

/** Boot title index, grouped by kind and scope in the order the entries were selected. */
export function formatMemoryIndex(rows: readonly Memory[]): string[] {
	const groups = new Map<string, string[]>();
	for (const m of rows) {
		const heading = `${MEMORY_KIND_LABEL[m.kind]}（${m.scope === "global" ? "全局" : "本项目"}）`;
		const lines = groups.get(heading);
		if (lines) lines.push(formatGroupedIndexLine(m));
		else groups.set(heading, [formatGroupedIndexLine(m)]);
	}
	return [...groups].flatMap(([heading, lines]) => [`${heading}：`, ...lines]);
}

export function summarizeMemoryCounts(rows: readonly Memory[]): {
	totalActive: number;
	byKind: Record<MemoryKind, number>;
	pinned: number;
	archived: number;
} {
	const byKind: Record<MemoryKind, number> = { preference: 0, decision: 0, pitfall: 0 };
	let totalActive = 0;
	let pinned = 0;
	let archived = 0;
	for (const r of rows) {
		if (r.status === "archived") {
			archived++;
			continue;
		}
		totalActive++;
		byKind[r.kind]++;
		if (r.pinned) pinned++;
	}
	return { totalActive, byKind, pinned, archived };
}

export interface SessionMemoryTrace {
	schemaVersion: 3;
	project: string | null;
	session: string;
	boot: BootRecord | null;
	restored: boolean;
	coreMemories: Array<{ id: number; line: string }>;
	indexMemories: Array<{ id: number; line: string }>;
	matchedIds: number[];
	expandedIds: number[];
	legacyIds: number[];
	readMemories: Array<{ id: number; title?: string }>;
}

export function formatSessionTrace(trace: SessionMemoryTrace): string {
	const lines: string[] = [
		`=== 本场对话记忆溯源（项目：${trace.project ?? "global"}） ===`,
		"搜索返回或展开只说明内容可见，不代表采纳。",
	];
	const { boot } = trace;
	if (!boot) lines.push("开场注入：未知（没有可核对的会话快照）");
	else {
		lines.push(`开场：${boot.mode} · ${boot.channel} · ${boot.chars} 字符 · 记忆库 ${boot.revision?.slice(0, 10) ?? "未知"}`);
		if (boot.truncated) lines.push("开场内容有截断，仅列出完整展示的条目。");
		if (!trace.restored) lines.push("开场原文未知：无法核对当时版本，未用当前记忆替代。");
		if (trace.coreMemories.length) lines.push("", "--- 开场正文 ---", ...trace.coreMemories.map(m => m.line));
		if (trace.indexMemories.length) lines.push("", "--- 开场仅标题 ---", ...trace.indexMemories.map(m => m.line));
	}
	const titles = new Map(trace.readMemories.map(m => [m.id, m.title]));
	for (const [label, ids] of [["搜索返回", trace.matchedIds], ["定向展开", trace.expandedIds], ["旧记录（类型未知）", trace.legacyIds]] as const) {
		if (ids.length) lines.push("", `--- ${label} ---`, ...ids.map(id => `- #${id} ${titles.get(id) ?? ""}`.trimEnd()));
	}
	if (!trace.readMemories.length) lines.push("没有已记录的查阅。");
	return lines.join("\n");
}
