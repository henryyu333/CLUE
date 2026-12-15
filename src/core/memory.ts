import { existsSync, readFileSync } from "node:fs";
import { isWorkerRole, type ClueConfig, type CluePaths, type InvokerInfo } from "./config.ts";
import { commitMemoryGitStrict, detectUnauthorizedChanges } from "./git.ts";
import { atomicWriteFileSync, withMemoryLock } from "./lock.ts";
import { scanMemoryContent } from "./security.ts";
import { readHitStats, readSessionReadIds, recordHits, recordSessionReads, type HitStat } from "./stats.ts";

/**
 * Unified personal memory store (`memories.jsonl`, git-tracked single source of truth).
 * Every memory shares ONE flat, scannable shape so both LLMs and external UIs
 * work with a single clean model: `preference` | `decision` | `pitfall`.
 *
 * Optional v0.10 fields (100% backward-compatible with schemaVersion: 2):
 * - `boundary`: explicit applicability boundary ("when/where it applies or does NOT apply")
 *               to prevent memory overgeneralization (Anthropic Memory Trap mitigation).
 * - `paths`:    optional file/topic globs or path hints (e.g. `["ui", "*.tsx"]`) for scoped filtering.
 * - `evidence`: verbatim transcript pointer (e.g. `agy:abc123#14`) so strong models can verify raw history.
 */
export type MemoryKind = "preference" | "decision" | "pitfall";
export const MEMORY_KINDS: readonly MemoryKind[] = ["preference", "decision", "pitfall"];
export type MemoryStatus = "active" | "archived";

export interface Memory {
	id: number;
	scope: string;
	kind: MemoryKind;
	title: string;
	body: string;
	tags: string[];
	pinned: boolean;
	status: MemoryStatus;
	superseded_by?: number;
	source: string;
	created_at: string;
	updated_at: string;
	boundary?: string;
	paths?: string[];
	evidence?: string;
}

export type MemoryBatchOperation =
	| { type: "rescope"; id: number; toScope: string; reason?: string }
	| { type: "supersede"; id: number; supersededBy: number; reason?: string }
	| { type: "archive"; id: number; reason?: string };

export interface MemoryBatchResult {
	ok: boolean;
	message: string;
	applied: number;
	skipped: string[];
	commit?: string | null;
	changedIds: number[];
}

/** A memory joined with its out-of-git usage telemetry. */
export type MemoryWithStats = Memory & { hit_count: number; last_hit_at: string };

export interface RememberInput {
	kind: MemoryKind;
	title: string;
	body: string;
	scope?: string;
	tags?: string[] | string;
	pinned?: boolean;
	source?: string;
	boundary?: string;
	paths?: string[] | string;
	evidence?: string;
}

export interface UpdateMemoryInput {
	id: number;
	title?: string;
	body?: string;
	kind?: MemoryKind;
	scope?: string;
	tags?: string[] | string;
	pinned?: boolean;
	source?: string;
	boundary?: string;
	paths?: string[] | string;
	evidence?: string;
	forcePin?: boolean;
}

export interface MemoryWriteResult {
	ok: boolean;
	message: string;
	memory?: Memory;
	commit?: string | null;
}

export const MEMORY_KIND_LABEL: Record<MemoryKind, string> = {
	preference: "偏好",
	decision: "决定",
	pitfall: "踩坑",
};

const WORKER_REFUSAL = "当前是只读执行窗格（CLUE_ROLE=worker），不能写入或修改记忆。";

const BASE_COLUMNS: readonly (keyof Memory)[] = [
	"id",
	"scope",
	"kind",
	"title",
	"body",
	"tags",
	"pinned",
	"status",
	"source",
	"created_at",
	"updated_at",
];

export function charCount(text: string): number {
	return [...text].length;
}

export function cleanLine(text: string): string {
	return text.replace(/\r?\n/g, " ").replace(/\s+/g, " ").trim();
}

export function normalizeTags(raw?: string[] | string): string[] {
	const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(/[,，、;；]+/) : [];
	const seen = new Set<string>();
	const out: string[] = [];
	for (const item of list) {
		const t = cleanLine(String(item ?? ""));
		if (!t) continue;
		const key = t.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(t);
		if (out.length >= 12) break;
	}
	return out;
}

export function normalizePaths(raw?: string[] | string): string[] {
	const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(/[,，;；\s]+/) : [];
	const seen = new Set<string>();
	const out: string[] = [];
	for (const item of list) {
		const p = cleanLine(String(item ?? "")).replace(/^\/+/, "");
		if (!p) continue;
		const key = p.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(p);
		if (out.length >= 8) break;
	}
	return out;
}

export function normalizeScope(raw?: string | null, fallback = "global"): string {
	const cleaned = cleanLine(raw ?? "")
		.toLowerCase()
		.replace(/^project:\s*/, "");
	return cleaned || fallback;
}

export function isMemoryKind(v: unknown): v is MemoryKind {
	return v === "preference" || v === "decision" || v === "pitfall";
}

export function normalizeMemory(raw: Record<string, unknown>): Memory {
	const kind: MemoryKind = isMemoryKind(raw.kind) ? raw.kind : "decision";
	const status: MemoryStatus = raw.status === "archived" ? "archived" : "active";
	const supersededByNum = Number(raw.superseded_by);
	const supersededBy = Number.isInteger(supersededByNum) && supersededByNum > 0 ? supersededByNum : undefined;
	const boundary = typeof raw.boundary === "string" ? cleanLine(raw.boundary) : "";
	const paths = normalizePaths(Array.isArray(raw.paths) ? (raw.paths as string[]) : typeof raw.paths === "string" ? raw.paths : []);
	const evidence = typeof raw.evidence === "string" ? cleanLine(raw.evidence) : "";
	const mem: Memory = {
		id: Number(raw.id),
		scope: normalizeScope(typeof raw.scope === "string" ? raw.scope : "global"),
		kind,
		title: cleanLine(String(raw.title ?? "")),
		body: cleanLine(String(raw.body ?? "")),
		tags: normalizeTags(Array.isArray(raw.tags) ? (raw.tags as string[]) : typeof raw.tags === "string" ? raw.tags : []),
		pinned: raw.pinned === true,
		status,
		source: cleanLine(String(raw.source ?? "")),
		created_at: typeof raw.created_at === "string" ? raw.created_at : "",
		updated_at: typeof raw.updated_at === "string" ? raw.updated_at : "",
	};
	if (supersededBy) mem.superseded_by = supersededBy;
	if (boundary) mem.boundary = boundary;
	if (paths.length > 0) mem.paths = paths;
	if (evidence) mem.evidence = evidence;
	return mem;
}

export function inspectMemoriesFile(paths: CluePaths): { rows: Memory[]; corruptLines: number[] } {
	if (!existsSync(paths.memoriesPath)) return { rows: [], corruptLines: [] };
	const rows: Memory[] = [];
	const corruptLines: number[] = [];
	const lines = readFileSync(paths.memoriesPath, "utf8").split("\n");
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		if (!line.trim()) continue;
		try {
			const parsed = JSON.parse(line) as Record<string, unknown>;
			if (Number.isInteger(Number(parsed.id))) rows.push(normalizeMemory(parsed));
			else corruptLines.push(i + 1);
		} catch {
			corruptLines.push(i + 1);
		}
	}
	return { rows: rows.sort((a, b) => a.id - b.id), corruptLines };
}

export function readMemories(paths: CluePaths): Memory[] {
	return inspectMemoriesFile(paths).rows;
}

/**
 * Strict reader used by all write paths: refuses to proceed if any line in memories.jsonl
 * is corrupt so a subsequent rewrite can NEVER silently erase salvageable data.
 */
function readMemoriesStrict(paths: CluePaths): { ok: true; rows: Memory[] } | { ok: false; message: string } {
	const { rows, corruptLines } = inspectMemoriesFile(paths);
	if (corruptLines.length > 0) {
		return {
			ok: false,
			message: `memories.jsonl 第 ${corruptLines.join(", ")} 行格式损坏，已拒绝写入以防覆盖丢失数据；请先运行 \`clue doctor\` 检查或 \`clue restore\` 从 Git 恢复。`,
		};
	}
	return { ok: true, rows };
}

export function serializeMemories(rows: readonly Memory[]): string {
	const lines = [...rows]
		.sort((a, b) => a.id - b.id)
		.map(r => {
			const ordered: Record<string, unknown> = {};
			for (const col of BASE_COLUMNS) ordered[col] = r[col];
			if (r.superseded_by) ordered.superseded_by = r.superseded_by;
			if (r.boundary) ordered.boundary = r.boundary;
			if (r.paths && r.paths.length > 0) ordered.paths = r.paths;
			if (r.evidence) ordered.evidence = r.evidence;
			return JSON.stringify(ordered);
		});
	return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}

export function writeMemories(paths: CluePaths, rows: readonly Memory[], readOnly: boolean): void {
	atomicWriteFileSync(paths.memoriesPath, serializeMemories(rows), { readOnly });
}

function attachStats(rows: readonly Memory[], stats: Record<string, HitStat>): MemoryWithStats[] {
	return rows.map(r => {
		const s = stats[`mem:${r.id}`];
		return { ...r, hit_count: s?.count ?? 0, last_hit_at: s?.lastAt ?? "" };
	});
}

function recencyKey(m: MemoryWithStats): string {
	return m.last_hit_at > m.updated_at ? m.last_hit_at : m.updated_at;
}

export function coreLineCost(m: Pick<Memory, "title" | "body" | "boundary">): number {
	const boundaryPart = m.boundary ? `（适用：${m.boundary}）` : "";
	return charCount((m.body || m.title) + boundaryPart) + 12;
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

export interface BootMemoryPartition {
	/** Pinned core memories shown inline with full body at boot. */
	core: MemoryWithStats[];
	/** Active memories for current project + global shown as crisp 1-line titles in boot TOC. */
	index: MemoryWithStats[];
	/** Number of pinned memories that did not fit into `bootCoreChars` and were demoted to index. */
	pinnedOverflow: number;
	/** Total chars used by all pinned memories in scope vs `bootCoreChars`. */
	pinnedCharsUsed: number;
	/** Active memories in scope that exceeded `bootIndexItems` and stay searchable on demand. */
	overflowCount: number;
	/** IDs already visible in boot (core + index), so flashback skips them cleanly. */
	visibleIds: Set<number>;
}

/**
 * Partition active memories in `[project + global]` into:
 * 1. Compact pinned core (within `bootCoreChars`) — immediate taste & constraints.
 * 2. Crisp 1-line Title Index (up to `bootIndexItems`) — full visibility at tiny token cost.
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

	// Keep current-project items first, then pinned overflow, then pitfall/decision before general preference,
	// then proven high-utility entries (hit_count) ahead of never-used items, then recency.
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

	const maxIndex = Math.max(5, config.limits.bootIndexItems);
	const index = rest.slice(0, maxIndex);
	const overflowCount = Math.max(0, rest.length - index.length);
	const visibleIds = new Set<number>([...core.map(m => m.id), ...index.map(m => m.id)]);
	return { core, index, pinnedOverflow, pinnedCharsUsed, overflowCount, visibleIds };
}

// ---------------------------------------------------------------------------
// Similarity & Search

function normalizeForMatch(text: string): string {
	return text
		.toLowerCase()
		.replace(/[\s，。、；：！？（）()【】\[\]"`'—\-_.,;:!?/\\]+/g, "")
		.trim();
}

export function charBigrams(text: string): Set<string> {
	const norm = normalizeForMatch(text);
	const chars = [...norm];
	const set = new Set<string>();
	for (let i = 0; i < chars.length - 1; i++) set.add(chars[i]! + chars[i + 1]!);
	return set;
}

export function textSimilarity(a: string, b: string): number {
	const na = normalizeForMatch(a);
	const nb = normalizeForMatch(b);
	if (!na || !nb) return 0;
	if (na === nb) return 1;
	const sa = charBigrams(na);
	const sb = charBigrams(nb);
	if (sa.size < 3 || sb.size < 3) return 0;
	let hit = 0;
	for (const g of sa) if (sb.has(g)) hit++;
	const union = sa.size + sb.size - hit;
	return union === 0 ? 0 : hit / union;
}

const CJK_QUERY_STOP =
	/(?:今天|排查|一下|帮我|看看|怎么|为什么|出现|遇到|问题|处理|修复|解决|关于|时候|还是|依然|不能|无法|一个|这个|那个|决定|方案|之前|上次|以前|有没有|可以|需要|应该|如何|什么)/g;

/** Tokenize a search query; `|` separates alternative phrasings (OR-ed together). */
export function tokenizeQuery(query: string): string[] {
	const seen = new Set<string>();
	const tokens: string[] = [];
	const add = (t: string) => {
		const clean = t.trim().toLowerCase();
		if ([...clean].length < 2 || seen.has(clean)) return;
		seen.add(clean);
		tokens.push(clean);
	};
	for (const phrase of query.split("|")) {
		for (const m of phrase.matchAll(/[a-zA-Z0-9_.:/-]{2,}/g)) add(m[0].replace(/^[.:/-]+|[.:/-]+$/g, ""));
		for (const m of phrase.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
			for (const part of m[0].replace(CJK_QUERY_STOP, " ").split(/\s+/).filter(Boolean)) {
				const chars = [...part];
				if (chars.length <= 4) {
					add(part);
					if (chars.length >= 3) {
						for (let i = 0; i <= chars.length - 2; i++) add(chars.slice(i, i + 2).join(""));
					}
				} else {
					for (let i = 0; i <= chars.length - 2; i++) add(chars.slice(i, i + 2).join(""));
				}
			}
		}
	}
	return tokens.slice(0, 28);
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
		recordHits(paths, hits.map(h => `mem:${h.id}`));
		recordSessionReads(paths, session, hits.map(h => h.id));
	}
	return hits;
}

export function searchMemories(
	paths: CluePaths,
	opts: {
		query?: string;
		kind?: MemoryKind | "all";
		scope?: string | null;
		pathHint?: string | null;
		limit?: number;
		includeArchived?: boolean;
		recordUsage?: boolean;
		session?: string;
	} = {},
): MemoryWithStats[] {
	const query = (opts.query ?? "").trim();
	const scope = opts.scope ? normalizeScope(opts.scope) : null;
	const wantKind = opts.kind && opts.kind !== "all" ? opts.kind : null;
	const pathHint = opts.pathHint?.trim().toLowerCase() || "";
	const limit = Math.max(1, Math.min(20, opts.limit ?? 8));

	const all = attachStats(readMemories(paths), readHitStats(paths)).filter(r => {
		if (!opts.includeArchived && r.status !== "active") return false;
		if (wantKind && r.kind !== wantKind) return false;
		return true;
	});

	const scopeRank = (m: Memory) => (scope && m.scope === scope ? 0 : m.scope === "global" ? 1 : 2);
	const tokens = tokenizeQuery(query);
	if (tokens.length === 0) {
		return all
			.filter(m => !scope || m.scope === scope || m.scope === "global")
			.sort((a, b) => scopeRank(a) - scopeRank(b) || Number(b.pinned) - Number(a.pinned) || b.updated_at.localeCompare(a.updated_at))
			.slice(0, limit);
	}

	const scored: Array<{ row: MemoryWithStats; score: number }> = [];
	for (const row of all) {
		const titleL = row.title.toLowerCase();
		const tagsL = row.tags.join(" ").toLowerCase();
		const bodyL = row.body.toLowerCase();
		const boundaryL = (row.boundary ?? "").toLowerCase();
		const pathsL = (row.paths ?? []).join(" ").toLowerCase();
		let score = 0;
		for (const tok of tokens) {
			// Longer tokens carry more specificity than 2-char bigrams
			const spec = [...tok].length >= 4 ? 1.4 : [...tok].length >= 3 ? 1.2 : 1;
			if (titleL.includes(tok)) score += 4 * spec;
			if (tagsL.includes(tok) || pathsL.includes(tok)) score += 3.5 * spec;
			if (bodyL.includes(tok)) score += 1.5 * spec;
			if (boundaryL.includes(tok)) score += 1.5 * spec;
		}
		if (score === 0) continue;
		if (pathHint && row.paths && row.paths.some(p => pathHint.includes(p.toLowerCase().replace(/^\*+\/?/, "")))) {
			score += 2.5;
		}
		if (scope && row.scope === scope) score += 1.5;
		else if (row.scope === "global") score += 0.5;
		if (row.pinned) score += 0.5;
		scored.push({ row, score });
	}
	scored.sort((a, b) => b.score - a.score || b.row.updated_at.localeCompare(a.row.updated_at));
	const hits = scored.slice(0, limit).map(s => s.row);
	if (opts.recordUsage !== false && hits.length > 0) {
		recordHits(paths, hits.map(h => `mem:${h.id}`));
		recordSessionReads(paths, opts.session, hits.map(h => h.id));
	}
	return hits;
}

// ---------------------------------------------------------------------------
// Direct Writes (locked guard, strict parse, hard pin budget, transactional commit)

function checkWriteGuard(paths: CluePaths): string | null {
	if (isWorkerRole()) return WORKER_REFUSAL;
	const tampering = detectUnauthorizedChanges(paths.home);
	if (tampering.dirty) {
		return `记忆文件有绕过 clue 的改动（${tampering.files.join(", ")}），先运行 \`clue restore\`（丢弃）或 \`clue accept "<原因>"\`（保留）再写入。`;
	}
	return null;
}

function validateMemoryFields(
	config: ClueConfig,
	fields: { title?: string; body?: string; boundary?: string; tags?: string[]; paths?: string[]; source?: string; evidence?: string },
): string | null {
	for (const [label, value] of [
		["title", fields.title],
		["body", fields.body],
		["boundary", fields.boundary],
		["tags", fields.tags?.join(" ")],
		["paths", fields.paths?.join(" ")],
		["source", fields.source],
		["evidence", fields.evidence],
	] as const) {
		if (!value) continue;
		const sec = scanMemoryContent(value);
		if (!sec.ok) return `安全安检拦截（${label} / ${sec.rule}）：${sec.reason}`;
	}
	if (fields.title && charCount(fields.title) > config.limits.titleChars) {
		return `标题过长（${charCount(fields.title)}/${config.limits.titleChars} 字），请精简成一眼扫完的短标题。`;
	}
	if (fields.body && charCount(fields.body) > config.limits.bodyChars) {
		return `正文过长（${charCount(fields.body)}/${config.limits.bodyChars} 字），请压缩到 1~3 句核心结论。`;
	}
	if (fields.boundary && charCount(fields.boundary) > config.limits.boundaryChars) {
		return `适用边界过长（${charCount(fields.boundary)}/${config.limits.boundaryChars} 字），请用一句说清适用范围与例外。`;
	}
	return null;
}

/**
 * Hermes-style hard budget guard for pinned core memories:
 * refuses adding/growing pinned items past `bootCoreChars` so core constraints are never silently demoted.
 */
function checkPinnedBudget(
	config: ClueConfig,
	rows: readonly Memory[],
	candidate: Memory,
	replacingId?: number,
): string | null {
	if (!candidate.pinned || candidate.status !== "active") return null;
	const existingInScope = rows.filter(
		r =>
			r.status === "active" &&
			r.pinned &&
			r.id !== replacingId &&
			(r.scope === candidate.scope || r.scope === "global" || candidate.scope === "global"),
	);
	const currentCost = existingInScope.reduce((sum, r) => sum + coreLineCost(r), 0);
	const nextCost = currentCost + coreLineCost(candidate);
	if (nextCost > config.limits.bootCoreChars) {
		return `置顶核心区预算已满（预计 ${nextCost}/${config.limits.bootCoreChars} 字），为防止核心铁律被静默挤出，请先精简或取消置顶旧条目（\`clue unpin <id>\`），或改存为普通记忆。`;
	}
	return null;
}

function writeAndCommitMemories(
	paths: CluePaths,
	nextRows: readonly Memory[],
	readOnly: boolean,
	subject: string,
	body: readonly string[],
	trailers: Record<string, string | number | undefined>,
): { ok: true; sha: string | null } | { ok: false; message: string } {
	const prevRaw = existsSync(paths.memoriesPath) ? readFileSync(paths.memoriesPath, "utf8") : "";
	writeMemories(paths, nextRows, readOnly);
	const committed = commitMemoryGitStrict(paths.home, subject, body, trailers);
	if (!committed.ok) {
		// Transactional rollback: never leave an uncommitted dirty truth file that locks future writes.
		atomicWriteFileSync(paths.memoriesPath, prevRaw, { readOnly });
		return { ok: false, message: `Git 提交失败，已自动回滚记忆文件（${committed.error ?? "请检查 git 状态"}）。` };
	}
	return { ok: true, sha: committed.sha };
}

/** Add a new memory directly and commit to Git. Rejects near-identical active duplicates. */
export function rememberMemory(
	config: ClueConfig,
	paths: CluePaths,
	input: RememberInput,
	ctx: { defaultScope?: string | null; invoker: InvokerInfo },
): MemoryWriteResult {
	if (isWorkerRole()) return { ok: false, message: WORKER_REFUSAL };
	if (!isMemoryKind(input.kind)) {
		return { ok: false, message: `未知记忆类型：${String(input.kind)}（可选：preference | decision | pitfall）。` };
	}
	const title = cleanLine(input.title ?? "");
	const body = cleanLine(input.body ?? "");
	if (!title) return { ok: false, message: "title 不能为空（请写 6~24 字的一眼短标题）。" };
	if (!body) return { ok: false, message: "body 不能为空（请写 1~3 句直白正文）。" };

	const tags = normalizeTags(input.tags);
	const memPaths = normalizePaths(input.paths);
	const boundary = cleanLine(input.boundary ?? "");
	const source = cleanLine(input.source ?? "");
	const evidence = cleanLine(input.evidence ?? "");
	const valErr = validateMemoryFields(config, { title, body, boundary, tags, paths: memPaths, source, evidence });
	if (valErr) return { ok: false, message: valErr };

	const scope = normalizeScope(input.scope, input.kind === "preference" ? "global" : (ctx.defaultScope ?? "global"));

	return withMemoryLock(paths.lockPath, () => {
		const guardErr = checkWriteGuard(paths);
		if (guardErr) return { ok: false, message: guardErr };

		const strict = readMemoriesStrict(paths);
		if (!strict.ok) return { ok: false, message: strict.message };
		const rows = strict.rows;

		const dup = rows.find(
			r =>
				r.status === "active" &&
				r.scope === scope &&
				(normalizeForMatch(r.title) === normalizeForMatch(title) ||
					textSimilarity(`${r.title} ${r.body}`, `${title} ${body}`) >= 0.78),
		);
		if (dup) {
			return {
				ok: false,
				message: `已有高度相似的活跃记忆 #${dup.id}（${dup.title}）；如需修正请用 update 更新 #${dup.id}。`,
			};
		}

		const now = new Date().toISOString();
		const id = rows.reduce((m, r) => Math.max(m, r.id), 0) + 1;
		const row: Memory = {
			id,
			scope,
			kind: input.kind,
			title,
			body,
			tags,
			pinned: input.pinned === true,
			status: "active",
			source,
			created_at: now,
			updated_at: now,
			...(boundary ? { boundary } : {}),
			...(memPaths.length > 0 ? { paths: memPaths } : {}),
			...(evidence ? { evidence } : {}),
		};

		const pinErr = checkPinnedBudget(config, rows, row);
		if (pinErr) return { ok: false, message: pinErr };

		const commitRes = writeAndCommitMemories(
			paths,
			[...rows, row],
			config.readOnlyGuard,
			`memory: + #${id} [${MEMORY_KIND_LABEL[row.kind]}] ${row.title}`,
			[`[${row.scope}] ${row.body}`],
			{
				"Clue-Action": "added",
				"Clue-Id": id,
				"Clue-Kind": row.kind,
				"Clue-Scope": row.scope,
				"Clue-Title": row.title,
				"Clue-Detail": row.body.slice(0, 96),
				"Clue-Harness": ctx.invoker.harness,
				"Clue-Session": ctx.invoker.session,
			},
		);
		if (!commitRes.ok) return { ok: false, message: commitRes.message };

		const notes: string[] = [];
		if (row.kind === "pitfall") {
			const looksProcedural = /(?:第一步|第二步|步骤[:：]|(?:^|\s)1[.)、]\s*.+(?:\s|；|;)2[.)、])/.test(row.body);
			if (looksProcedural) {
				notes.push("提示：踩坑正文建议只留雷区与死原因，避免写死旧步骤框住强模型；当年解法挂 evidence 原话入口即可。");
			}
			if (row.tags.length === 0) {
				notes.push("提示：可顺手给 tags 补 3~5 个近义触发词，方便换个说法也能搜到。");
			}
		}

		return {
			ok: true,
			memory: row,
			commit: commitRes.sha,
			message: `已记住 #${row.id} [${MEMORY_KIND_LABEL[row.kind]} · ${row.scope}] ${row.title}${commitRes.sha ? ` (${commitRes.sha})` : ""}${notes.length > 0 ? `\n${notes.join("\n")}` : ""}`,
		};
	});
}

/** Update an existing memory by ID and commit to Git. Pinned entries require `forcePin: true` (human CLI only). */
export function updateMemory(
	config: ClueConfig,
	paths: CluePaths,
	input: UpdateMemoryInput,
	ctx: { invoker: InvokerInfo },
): MemoryWriteResult {
	if (isWorkerRole()) return { ok: false, message: WORKER_REFUSAL };

	return withMemoryLock(paths.lockPath, () => {
		const guardErr = checkWriteGuard(paths);
		if (guardErr) return { ok: false, message: guardErr };

		const strict = readMemoriesStrict(paths);
		if (!strict.ok) return { ok: false, message: strict.message };
		const rows = strict.rows;

		const idx = rows.findIndex(r => r.id === input.id);
		if (idx === -1) return { ok: false, message: `未找到记忆 #${input.id}。` };
		const prev = rows[idx]!;
		if (prev.pinned && !input.forcePin) {
			return {
				ok: false,
				message: `记忆 #${prev.id}（${prev.title}）已置顶保护，AI 无权直接改动；仅用户本人在终端使用 \`clue update ${prev.id} --force-pin\` 或 \`clue unpin ${prev.id}\` 可修改。`,
			};
		}

		const nextBoundary = input.boundary !== undefined ? cleanLine(input.boundary) : prev.boundary;
		const nextPaths = input.paths !== undefined ? normalizePaths(input.paths) : prev.paths;
		const nextEvidence = input.evidence !== undefined ? cleanLine(input.evidence) : prev.evidence;
		const next: Memory = {
			...prev,
			kind: input.kind && isMemoryKind(input.kind) ? input.kind : prev.kind,
			scope: input.scope !== undefined ? normalizeScope(input.scope, prev.scope) : prev.scope,
			title: input.title !== undefined ? cleanLine(input.title) : prev.title,
			body: input.body !== undefined ? cleanLine(input.body) : prev.body,
			tags: input.tags !== undefined ? normalizeTags(input.tags) : prev.tags,
			pinned: typeof input.pinned === "boolean" ? input.pinned : prev.pinned,
			source: input.source !== undefined ? cleanLine(input.source) : prev.source,
			updated_at: new Date().toISOString(),
		};
		if (nextBoundary) next.boundary = nextBoundary;
		else delete next.boundary;
		if (nextPaths && nextPaths.length > 0) next.paths = nextPaths;
		else delete next.paths;
		if (nextEvidence) next.evidence = nextEvidence;
		else delete next.evidence;

		if (!next.title) return { ok: false, message: "title 不能为空。" };
		if (!next.body) return { ok: false, message: "body 不能为空。" };
		const valErr = validateMemoryFields(config, {
			title: next.title,
			body: next.body,
			boundary: next.boundary,
			tags: next.tags,
			paths: next.paths,
			source: next.source,
			evidence: next.evidence,
		});
		if (valErr) return { ok: false, message: valErr };

		// Enforce pinned budget when newly pinning or growing a pinned entry.
		if (next.pinned && (!prev.pinned || coreLineCost(next) > coreLineCost(prev))) {
			const pinErr = checkPinnedBudget(config, rows, next, prev.id);
			if (pinErr) return { ok: false, message: pinErr };
		}

		const changed =
			next.kind !== prev.kind ||
			next.scope !== prev.scope ||
			next.title !== prev.title ||
			next.body !== prev.body ||
			next.pinned !== prev.pinned ||
			next.source !== prev.source ||
			(next.boundary ?? "") !== (prev.boundary ?? "") ||
			(next.evidence ?? "") !== (prev.evidence ?? "") ||
			(next.paths ?? []).join(",") !== (prev.paths ?? []).join(",") ||
			next.tags.join(",") !== prev.tags.join(",");
		if (!changed) return { ok: false, message: `记忆 #${prev.id} 没有实质改动。` };

		const updatedRows = rows.map((r, i) => (i === idx ? next : r));
		const commitRes = writeAndCommitMemories(
			paths,
			updatedRows,
			config.readOnlyGuard,
			`memory: ~ #${next.id} [${MEMORY_KIND_LABEL[next.kind]}] ${next.title}`,
			[`[${next.scope}] ${next.body}`],
			{
				"Clue-Action": "updated",
				"Clue-Id": next.id,
				"Clue-Kind": next.kind,
				"Clue-Scope": next.scope,
				"Clue-Title": next.title,
				"Clue-Detail": prev.title !== next.title ? `原：${prev.title}` : next.body.slice(0, 96),
				"Clue-Harness": ctx.invoker.harness,
				"Clue-Session": ctx.invoker.session,
			},
		);
		if (!commitRes.ok) return { ok: false, message: commitRes.message };

		return {
			ok: true,
			memory: next,
			commit: commitRes.sha,
			message: `已更新 #${next.id} [${MEMORY_KIND_LABEL[next.kind]} · ${next.scope}] ${next.title}${commitRes.sha ? ` (${commitRes.sha})` : ""}`,
		};
	});
}

/** Soft-archive (or restore) a memory by ID and commit to Git. Supports `supersededBy` pointer. */
export function setMemoryArchived(
	config: ClueConfig,
	paths: CluePaths,
	id: number,
	archived: boolean,
	ctx: { invoker: InvokerInfo; forcePin?: boolean; reason?: string; supersededBy?: number },
): MemoryWriteResult {
	if (isWorkerRole()) return { ok: false, message: WORKER_REFUSAL };

	return withMemoryLock(paths.lockPath, () => {
		const guardErr = checkWriteGuard(paths);
		if (guardErr) return { ok: false, message: guardErr };

		const strict = readMemoriesStrict(paths);
		if (!strict.ok) return { ok: false, message: strict.message };
		const rows = strict.rows;

		const idx = rows.findIndex(r => r.id === id);
		if (idx === -1) return { ok: false, message: `未找到记忆 #${id}。` };
		const prev = rows[idx]!;
		if (archived && prev.pinned && !ctx.forcePin) {
			return {
				ok: false,
				message: `记忆 #${prev.id}（${prev.title}）已置顶保护，AI 不能直接归档；请用户本人在终端先 \`clue unpin ${prev.id}\` 或使用 \`--force-pin\`。`,
			};
		}

		let supersededBy: number | undefined;
		if (archived && ctx.supersededBy !== undefined) {
			if (!Number.isInteger(ctx.supersededBy) || ctx.supersededBy <= 0) {
				return { ok: false, message: `superseded_by 必须是正整数编号。` };
			}
			if (ctx.supersededBy === id) {
				return { ok: false, message: `记忆 #${id} 不能被自己取代。` };
			}
			if (!rows.some(r => r.id === ctx.supersededBy)) {
				return { ok: false, message: `取代目标记忆 #${ctx.supersededBy} 不存在。` };
			}
			supersededBy = ctx.supersededBy;
		}

		const targetStatus: MemoryStatus = archived ? "archived" : "active";
		if (prev.status === targetStatus && (!archived || prev.superseded_by === supersededBy)) {
			return { ok: false, message: `记忆 #${prev.id} 已经是${archived ? "归档" : "活跃"}状态。` };
		}
		const next: Memory = { ...prev, status: targetStatus, updated_at: new Date().toISOString() };
		if (archived && supersededBy) next.superseded_by = supersededBy;
		else if (!archived) delete next.superseded_by;

		const action = archived ? "archived" : "restored";
		const verb = archived ? "归档" : "恢复";
		const supersededNote = archived && supersededBy ? `（被 #${supersededBy} 取代）` : "";
		const detailText = cleanLine(
			[ctx.reason ?? "", archived && supersededBy ? `被 #${supersededBy} 取代` : ""].filter(Boolean).join("；"),
		);
		const commitRes = writeAndCommitMemories(
			paths,
			rows.map((r, i) => (i === idx ? next : r)),
			config.readOnlyGuard,
			`memory: ${archived ? "-" : "+"} #${next.id} ${verb} ${next.title}${supersededNote}`,
			detailText ? [detailText] : [],
			{
				"Clue-Action": action,
				"Clue-Id": next.id,
				"Clue-Kind": next.kind,
				"Clue-Scope": next.scope,
				"Clue-Title": next.title,
				"Clue-Detail": detailText ? detailText.slice(0, 96) : undefined,
				"Clue-Superseded-By": archived && supersededBy ? supersededBy : undefined,
				"Clue-Harness": ctx.invoker.harness,
				"Clue-Session": ctx.invoker.session,
			},
		);
		if (!commitRes.ok) return { ok: false, message: commitRes.message };

		return {
			ok: true,
			memory: next,
			commit: commitRes.sha,
			message: `已${verb} #${next.id} ${next.title}${supersededNote}${commitRes.sha ? ` (${commitRes.sha})` : ""}`,
		};
	});
}

/**
 * Apply an approved batch of tidy operations (rescope / supersede / archive) in ONE atomic Git commit,
 * so `clue undo` / `memory_undo` can revert the entire batch cleanly without merge conflicts.
 */
export function applyMemoryBatch(
	config: ClueConfig,
	paths: CluePaths,
	operations: readonly MemoryBatchOperation[],
	ctx: { invoker: InvokerInfo; forcePin?: boolean; summary?: string },
): MemoryBatchResult {
	if (isWorkerRole()) return { ok: false, message: WORKER_REFUSAL, applied: 0, skipped: [], changedIds: [] };
	if (operations.length === 0) {
		return { ok: false, message: "没有需要执行的整理操作。", applied: 0, skipped: [], changedIds: [] };
	}

	return withMemoryLock(paths.lockPath, () => {
		const guardErr = checkWriteGuard(paths);
		if (guardErr) return { ok: false, message: guardErr, applied: 0, skipped: [], changedIds: [] };

		const strict = readMemoriesStrict(paths);
		if (!strict.ok) return { ok: false, message: strict.message, applied: 0, skipped: [], changedIds: [] };

		const rows = strict.rows.map(r => ({ ...r }));
		const byId = new Map<number, Memory>(rows.map(r => [r.id, r]));
		const now = new Date().toISOString();
		const changedIds = new Set<number>();
		const skipped: string[] = [];
		const notes: string[] = [];

		for (const op of operations) {
			const row = byId.get(op.id);
			if (!row) {
				skipped.push(`#${op.id}: 不存在`);
				continue;
			}
			if (row.pinned && !ctx.forcePin) {
				skipped.push(`#${op.id}: 已置顶保护，跳过`);
				continue;
			}
			if (op.type === "rescope") {
				const toScope = normalizeScope(op.toScope, "");
				if (!toScope) {
					skipped.push(`#${op.id}: 目标 scope 为空`);
					continue;
				}
				if (row.scope === toScope) {
					skipped.push(`#${op.id}: 已在 ${toScope}`);
					continue;
				}
				const prevScope = row.scope;
				row.scope = toScope;
				row.updated_at = now;
				changedIds.add(row.id);
				notes.push(`rescope #${row.id}: ${prevScope} -> ${toScope}`);
			} else if (op.type === "supersede") {
				if (!Number.isInteger(op.supersededBy) || op.supersededBy <= 0 || op.supersededBy === row.id || !byId.has(op.supersededBy)) {
					skipped.push(`#${op.id}: 取代目标 #${op.supersededBy} 无效`);
					continue;
				}
				if (row.status === "archived" && row.superseded_by === op.supersededBy) {
					skipped.push(`#${op.id}: 已归档并指向 #${op.supersededBy}`);
					continue;
				}
				row.status = "archived";
				row.superseded_by = op.supersededBy;
				row.updated_at = now;
				changedIds.add(row.id);
				notes.push(`supersede #${row.id} -> #${op.supersededBy}`);
			} else if (op.type === "archive") {
				if (row.status === "archived") {
					skipped.push(`#${op.id}: 已归档`);
					continue;
				}
				row.status = "archived";
				row.updated_at = now;
				changedIds.add(row.id);
				notes.push(`archive #${row.id}`);
			}
		}

		const idList = [...changedIds].sort((a, b) => a - b);
		if (idList.length === 0) {
			return {
				ok: false,
				message: `没有可执行的实质变更${skipped.length > 0 ? `（跳过：${skipped.join("；")}）` : ""}。`,
				applied: 0,
				skipped,
				changedIds: [],
			};
		}

		const summary = cleanLine(ctx.summary ?? `整理 ${idList.length} 条记忆`);
		const commitRes = writeAndCommitMemories(
			paths,
			rows,
			config.readOnlyGuard,
			`memory: dream ${summary}`,
			notes,
			{
				"Clue-Action": "dream-apply",
				"Clue-Ids": idList.join(","),
				"Clue-Scope": "global",
				"Clue-Title": summary,
				"Clue-Detail": notes.slice(0, 4).join("; ").slice(0, 96),
				"Clue-Harness": ctx.invoker.harness,
				"Clue-Session": ctx.invoker.session,
			},
		);
		if (!commitRes.ok) {
			return { ok: false, message: commitRes.message, applied: 0, skipped, changedIds: [] };
		}

		return {
			ok: true,
			applied: idList.length,
			skipped,
			commit: commitRes.sha,
			changedIds: idList,
			message: `已一次性整理 ${idList.length} 条记忆（#${idList.join(" #")}）${commitRes.sha ? ` (${commitRes.sha})` : ""}；随时可用 \`clue undo\` 一键撤回。`,
		};
	});
}

export function setMemoryPinned(
	config: ClueConfig,
	paths: CluePaths,
	id: number,
	pinned: boolean,
	ctx: { invoker: InvokerInfo },
): MemoryWriteResult {
	if (isWorkerRole()) return { ok: false, message: WORKER_REFUSAL };

	return withMemoryLock(paths.lockPath, () => {
		const guardErr = checkWriteGuard(paths);
		if (guardErr) return { ok: false, message: guardErr };

		const strict = readMemoriesStrict(paths);
		if (!strict.ok) return { ok: false, message: strict.message };
		const rows = strict.rows;

		const idx = rows.findIndex(r => r.id === id);
		if (idx === -1) return { ok: false, message: `未找到记忆 #${id}。` };
		const prev = rows[idx]!;
		if (prev.pinned === pinned) {
			return { ok: true, memory: prev, message: `记忆 #${id} 已经是${pinned ? "置顶" : "普通"}状态。` };
		}
		const next: Memory = { ...prev, pinned, updated_at: new Date().toISOString() };
		if (pinned) {
			const pinErr = checkPinnedBudget(config, rows, next, prev.id);
			if (pinErr) return { ok: false, message: pinErr };
		}
		const commitRes = writeAndCommitMemories(
			paths,
			rows.map((r, i) => (i === idx ? next : r)),
			config.readOnlyGuard,
			`memory: ${pinned ? "pin" : "unpin"} #${id} ${next.title}`,
			[],
			{
				"Clue-Action": pinned ? "pinned" : "unpinned",
				"Clue-Id": next.id,
				"Clue-Kind": next.kind,
				"Clue-Scope": next.scope,
				"Clue-Title": next.title,
				"Clue-Harness": ctx.invoker.harness,
				"Clue-Session": ctx.invoker.session,
			},
		);
		if (!commitRes.ok) return { ok: false, message: commitRes.message };

		return {
			ok: true,
			memory: next,
			commit: commitRes.sha,
			message: `已${pinned ? "置顶保护" : "取消置顶"} #${id} ${next.title}${commitRes.sha ? ` (${commitRes.sha})` : ""}`,
		};
	});
}

// ---------------------------------------------------------------------------
// Clean Human/LLM Text Formatting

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
	const tags = m.tags.length > 0 ? `  标签：${m.tags.join(", ")}` : "";
	const src = m.source ? `  溯源：${m.source}` : "";
	const meta = [boundary, paths, evidence, tags, src].filter(Boolean).join("\n");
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

/**
 * Inspect which memories were injected at boot (core) and which ones were explicitly expanded or
 * matched during this session, so the model can answer "did an old memory bias this?" honestly.
 */
export function buildSessionTrace(
	config: ClueConfig,
	paths: CluePaths,
	opts: { project: string | null; session?: string },
): SessionMemoryTrace {
	const part = partitionBootMemories(config, paths, opts.project);
	const readIds = readSessionReadIds(paths, opts.session);
	const readMemories = readIds.length > 0 ? getMemoriesByIds(paths, readIds, false) : [];
	return {
		schemaVersion: 2,
		project: opts.project,
		session: opts.session?.trim() ?? "",
		coreMemories: part.core,
		readMemories,
	};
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
