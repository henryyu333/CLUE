import { MEMORY_KIND_LABEL, type Memory, type MemoryKind, type MemoryWithStats } from "./memory-store.ts";

export function formatMemoryDetail(m: MemoryWithStats): string {
	const pin = m.pinned ? "📌 " : "";
	const arch =
		m.status === "archived"
			? m.superseded_by
				? ` · 已归档（被 #${m.superseded_by} 取代）`
				: " · 已归档"
			: "";
	const boundary = m.boundary ? `  边界：${m.boundary}` : "";
	const paths = m.paths && m.paths.length > 0 ? `  范围：${m.paths.join(", ")}` : "";
	const evidence = m.evidence ? `  原文：${m.evidence}` : "";
	const aliases = m.aliases && m.aliases.length > 0 ? `  别名：${m.aliases.join(", ")}` : "";
	const expires = m.expires_at ? `  复核期：${m.expires_at.slice(0, 10)}` : "";
	const tags = m.tags.length > 0 ? `  标签：${m.tags.join(", ")}` : "";
	const src = m.source ? `  溯源：${m.source}` : "";
	const meta = [boundary, paths, evidence, aliases, expires, tags, src].filter(Boolean).join("\n");
	return [
		`${pin}#${m.id} [${MEMORY_KIND_LABEL[m.kind]} · ${m.scope}${arch}] ${m.title}`,
		`  ${m.body}`,
		...(meta ? [meta] : []),
	].join("\n");
}

export function formatMemoryList(items: readonly MemoryWithStats[]): string {
	if (items.length === 0) return "没有匹配的记忆条目。";
	return items.map(formatMemoryDetail).join("\n\n");
}

export function formatMemoryIndexLine(m: Memory): string {
	const pin = m.pinned ? "📌 " : "";
	const scopeTag = m.scope === "global" ? " · global" : "";
	const pathTag = m.paths && m.paths.length > 0 ? ` · ${m.paths.slice(0, 2).join("/")}` : "";
	return `- #${m.id} [${pin}${MEMORY_KIND_LABEL[m.kind]}${scopeTag}${pathTag}] ${m.title}`;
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
	schemaVersion: 2;
	project: string | null;
	session: string;
	coreMemories: MemoryWithStats[];
	readMemories: MemoryWithStats[];
}

export function formatSessionTrace(trace: SessionMemoryTrace): string {
	const lines: string[] = [
		`=== 本场对话记忆溯源（项目：${trace.project ?? "global"}） ===`,
		"（供追问核对：若某条旧记忆带偏了判断，可直接说改掉或忘掉它。）",
	];
	if (trace.readMemories.length > 0) {
		lines.push("", "--- 本场主动翻阅过的记忆 ---", ...trace.readMemories.map(formatMemoryDetail));
	} else {
		lines.push("", "--- 本场主动翻阅过的记忆 ---", "（本场对话尚未主动展开或搜索过额外记忆。）");
	}
	if (trace.coreMemories.length > 0) {
		lines.push("", "--- 开场带入的核心记忆 ---", ...trace.coreMemories.map(formatMemoryDetail));
	}
	return lines.join("\n");
}
