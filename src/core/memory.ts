import { existsSync, readFileSync } from "node:fs";
import { isWorkerRole, type ClueConfig, type CluePaths, type InvokerInfo } from "./config.ts";
import { commitMemoryGit, detectUnauthorizedChanges } from "./git.ts";
import { atomicWriteFileSync, withMemoryLock } from "./lock.ts";
import { scanMemoryContent } from "./security.ts";
import { readHitStats, recordHits, type HitStat } from "./stats.ts";

/**
 * Unified personal memory store (`memories.jsonl`, git-tracked single source of truth).
 * Every memory shares ONE flat, scannable shape so both LLMs and external UIs
 * work with a single clean model: `preference` | `decision` | `pitfall`.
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
	source: string;
	created_at: string;
	updated_at: string;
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

const PERSISTED_COLUMNS: readonly (keyof Memory)[] = [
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
		if (out.length >= 10) break;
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
	return {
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
}

export function readMemories(paths: CluePaths): Memory[] {
	if (!existsSync(paths.memoriesPath)) return [];
	const rows: Memory[] = [];
	for (const line of readFileSync(paths.memoriesPath, "utf8").split("\n")) {
		if (!line.trim()) continue;
		try {
			const parsed = JSON.parse(line) as Record<string, unknown>;
			if (Number.isInteger(Number(parsed.id))) rows.push(normalizeMemory(parsed));
		} catch {
			// Corrupt line surfaces via doctor / git diff; never crash reads.
		}
	}
	return rows.sort((a, b) => a.id - b.id);
}

export function writeMemories(paths: CluePaths, rows: readonly Memory[], readOnly: boolean): void {
	const lines = [...rows]
		.sort((a, b) => a.id - b.id)
		.map(r => {
			const ordered: Record<string, unknown> = {};
			for (const col of PERSISTED_COLUMNS) ordered[col] = r[col];
			return JSON.stringify(ordered);
		});
	atomicWriteFileSync(paths.memoriesPath, lines.length > 0 ? `${lines.join("\n")}\n` : "", { readOnly });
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
	for (const m of pinnedItems) {
		const lineCost = charCount(m.body || m.title) + 12;
		if (coreUsed + lineCost <= config.limits.bootCoreChars || core.length === 0 && lineCost <= config.limits.bootCoreChars + 120) {
			core.push(m);
			coreUsed += lineCost;
		} else {
			rest.push(m);
		}
	}

	for (const m of inScope) {
		if (!m.pinned) rest.push(m);
	}

	// Keep current-project items first, then pinned overflow, then pitfall/decision before general preference, then recency.
	const kindWeight: Record<MemoryKind, number> = { pitfall: 0, decision: 1, preference: 2 };
	rest.sort((a, b) => {
		if (projectKey) {
			const pa = a.scope === projectKey ? 0 : 1;
			const pb = b.scope === projectKey ? 0 : 1;
			if (pa !== pb) return pa - pb;
		}
		if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
		if (kindWeight[a.kind] !== kindWeight[b.kind]) return kindWeight[a.kind] - kindWeight[b.kind];
		return recencyKey(b).localeCompare(recencyKey(a));
	});

	const maxIndex = Math.max(5, config.limits.bootIndexItems);
	const index = rest.slice(0, maxIndex);
	const overflowCount = Math.max(0, rest.length - index.length);
	const visibleIds = new Set<number>([...core.map(m => m.id), ...index.map(m => m.id)]);
	return { core, index, overflowCount, visibleIds };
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
	/(?:今天|排查|一下|帮我|看看|怎么|为什么|出现|遇到|问题|处理|修复|解决|关于|时候|还是|依然|不能|无法|一个|这个|那个|决定|方案|之前|上次|以前)/g;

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
				if (chars.length <= 4) add(part);
				else for (let i = 0; i <= chars.length - 2; i++) add(chars.slice(i, i + 2).join(""));
			}
		}
	}
	return tokens.slice(0, 24);
}

export function getMemoriesByIds(paths: CluePaths, ids: readonly number[], recordUsage = true): MemoryWithStats[] {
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
	}
	return hits;
}

export function searchMemories(
	paths: CluePaths,
	opts: {
		query?: string;
		kind?: MemoryKind | "all";
		scope?: string | null;
		limit?: number;
		includeArchived?: boolean;
		recordUsage?: boolean;
	} = {},
): MemoryWithStats[] {
	const query = (opts.query ?? "").trim();
	const scope = opts.scope ? normalizeScope(opts.scope) : null;
	const wantKind = opts.kind && opts.kind !== "all" ? opts.kind : null;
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
		let score = 0;
		for (const tok of tokens) {
			if (titleL.includes(tok)) score += 4;
			if (tagsL.includes(tok)) score += 3;
			if (bodyL.includes(tok)) score += 1.5;
		}
		if (score === 0) continue;
		if (scope && row.scope === scope) score += 1.5;
		else if (row.scope === "global") score += 0.5;
		if (row.pinned) score += 0.5;
		scored.push({ row, score });
	}
	scored.sort((a, b) => b.score - a.score || b.row.updated_at.localeCompare(a.row.updated_at));
	const hits = scored.slice(0, limit).map(s => s.row);
	if (opts.recordUsage !== false && hits.length > 0) {
		recordHits(paths, hits.map(h => `mem:${h.id}`));
	}
	return hits;
}

// ---------------------------------------------------------------------------
// Direct Writes (with integrity check, security scan, dedup & Git commit)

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
	fields: { title?: string; body?: string; tags?: string[]; source?: string },
): string | null {
	for (const [label, value] of [
		["title", fields.title],
		["body", fields.body],
		["tags", fields.tags?.join(" ")],
		["source", fields.source],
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
	return null;
}

/** Add a new memory directly and commit to Git. Rejects near-identical active duplicates. */
export function rememberMemory(
	config: ClueConfig,
	paths: CluePaths,
	input: RememberInput,
	ctx: { defaultScope?: string | null; invoker: InvokerInfo },
): MemoryWriteResult {
	const guardErr = checkWriteGuard(paths);
	if (guardErr) return { ok: false, message: guardErr };

	if (!isMemoryKind(input.kind)) {
		return { ok: false, message: `未知记忆类型：${String(input.kind)}（可选：preference | decision | pitfall）。` };
	}
	const title = cleanLine(input.title ?? "");
	const body = cleanLine(input.body ?? "");
	if (!title) return { ok: false, message: "title 不能为空（请写 6~24 字的一眼短标题）。" };
	if (!body) return { ok: false, message: "body 不能为空（请写 1~3 句直白正文）。" };

	const tags = normalizeTags(input.tags);
	const source = cleanLine(input.source ?? "");
	const valErr = validateMemoryFields(config, { title, body, tags, source });
	if (valErr) return { ok: false, message: valErr };

	const scope = normalizeScope(input.scope, input.kind === "preference" ? "global" : (ctx.defaultScope ?? "global"));

	return withMemoryLock(paths.lockPath, () => {
		const rows = readMemories(paths);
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
		};
		writeMemories(paths, [...rows, row], config.readOnlyGuard);
		const sha = commitMemoryGit(
			paths.home,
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
		return {
			ok: true,
			memory: row,
			commit: sha,
			message: `已记住 #${row.id} [${MEMORY_KIND_LABEL[row.kind]} · ${row.scope}] ${row.title}${sha ? ` (${sha})` : ""}`,
		};
	});
}

/** Update an existing memory by ID and commit to Git. Pinned entries require `forcePin: true`. */
export function updateMemory(
	config: ClueConfig,
	paths: CluePaths,
	input: UpdateMemoryInput,
	ctx: { invoker: InvokerInfo },
): MemoryWriteResult {
	const guardErr = checkWriteGuard(paths);
	if (guardErr) return { ok: false, message: guardErr };

	return withMemoryLock(paths.lockPath, () => {
		const rows = readMemories(paths);
		const idx = rows.findIndex(r => r.id === input.id);
		if (idx === -1) return { ok: false, message: `未找到记忆 #${input.id}。` };
		const prev = rows[idx]!;
		if (prev.pinned && !input.forcePin) {
			return {
				ok: false,
				message: `记忆 #${prev.id}（${prev.title}）已置顶保护，不能随意改动；仅用户明确要求时传 forcePin: true。`,
			};
		}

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

		if (!next.title) return { ok: false, message: "title 不能为空。" };
		if (!next.body) return { ok: false, message: "body 不能为空。" };
		const valErr = validateMemoryFields(config, {
			title: next.title,
			body: next.body,
			tags: next.tags,
			source: next.source,
		});
		if (valErr) return { ok: false, message: valErr };

		const changed =
			next.kind !== prev.kind ||
			next.scope !== prev.scope ||
			next.title !== prev.title ||
			next.body !== prev.body ||
			next.pinned !== prev.pinned ||
			next.source !== prev.source ||
			next.tags.join(",") !== prev.tags.join(",");
		if (!changed) return { ok: false, message: `记忆 #${prev.id} 没有实质改动。` };

		const updatedRows = rows.map((r, i) => (i === idx ? next : r));
		writeMemories(paths, updatedRows, config.readOnlyGuard);
		const sha = commitMemoryGit(
			paths.home,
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
		return {
			ok: true,
			memory: next,
			commit: sha,
			message: `已更新 #${next.id} [${MEMORY_KIND_LABEL[next.kind]} · ${next.scope}] ${next.title}${sha ? ` (${sha})` : ""}`,
		};
	});
}

/** Soft-archive (or restore) a memory by ID and commit to Git. */
export function setMemoryArchived(
	config: ClueConfig,
	paths: CluePaths,
	id: number,
	archived: boolean,
	ctx: { invoker: InvokerInfo; forcePin?: boolean; reason?: string },
): MemoryWriteResult {
	const guardErr = checkWriteGuard(paths);
	if (guardErr) return { ok: false, message: guardErr };

	return withMemoryLock(paths.lockPath, () => {
		const rows = readMemories(paths);
		const idx = rows.findIndex(r => r.id === id);
		if (idx === -1) return { ok: false, message: `未找到记忆 #${id}。` };
		const prev = rows[idx]!;
		if (archived && prev.pinned && !ctx.forcePin) {
			return {
				ok: false,
				message: `记忆 #${prev.id}（${prev.title}）已置顶保护，不能直接归档；请先解除置顶或传 forcePin: true。`,
			};
		}
		const targetStatus: MemoryStatus = archived ? "archived" : "active";
		if (prev.status === targetStatus) {
			return { ok: false, message: `记忆 #${prev.id} 已经是${archived ? "归档" : "活跃"}状态。` };
		}
		const next: Memory = { ...prev, status: targetStatus, updated_at: new Date().toISOString() };
		writeMemories(paths, rows.map((r, i) => (i === idx ? next : r)), config.readOnlyGuard);
		const action = archived ? "archived" : "restored";
		const verb = archived ? "归档" : "恢复";
		const sha = commitMemoryGit(
			paths.home,
			`memory: ${archived ? "-" : "+"} #${next.id} ${verb} ${next.title}`,
			ctx.reason ? [cleanLine(ctx.reason)] : [],
			{
				"Clue-Action": action,
				"Clue-Id": next.id,
				"Clue-Kind": next.kind,
				"Clue-Scope": next.scope,
				"Clue-Title": next.title,
				"Clue-Detail": ctx.reason ? cleanLine(ctx.reason).slice(0, 96) : undefined,
				"Clue-Harness": ctx.invoker.harness,
				"Clue-Session": ctx.invoker.session,
			},
		);
		return {
			ok: true,
			memory: next,
			commit: sha,
			message: `已${verb} #${next.id} ${next.title}${sha ? ` (${sha})` : ""}`,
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
	const guardErr = checkWriteGuard(paths);
	if (guardErr) return { ok: false, message: guardErr };

	return withMemoryLock(paths.lockPath, () => {
		const rows = readMemories(paths);
		const idx = rows.findIndex(r => r.id === id);
		if (idx === -1) return { ok: false, message: `未找到记忆 #${id}。` };
		const prev = rows[idx]!;
		if (prev.pinned === pinned) {
			return { ok: true, memory: prev, message: `记忆 #${id} 已经是${pinned ? "置顶" : "普通"}状态。` };
		}
		const next: Memory = { ...prev, pinned, updated_at: new Date().toISOString() };
		writeMemories(paths, rows.map((r, i) => (i === idx ? next : r)), config.readOnlyGuard);
		const sha = commitMemoryGit(
			paths.home,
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
		return {
			ok: true,
			memory: next,
			commit: sha,
			message: `已${pinned ? "置顶保护" : "取消置顶"} #${id} ${next.title}${sha ? ` (${sha})` : ""}`,
		};
	});
}

// ---------------------------------------------------------------------------
// Clean Human/LLM Text Formatting

export function formatMemoryDetail(m: MemoryWithStats): string {
	const pin = m.pinned ? "📌 " : "";
	const arch = m.status === "archived" ? " · 已归档" : "";
	const tags = m.tags.length > 0 ? `  标签：${m.tags.join(", ")}` : "";
	const src = m.source ? `  溯源：${m.source}` : "";
	const meta = [tags, src].filter(Boolean).join("\n");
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
	return `- #${m.id} [${pin}${MEMORY_KIND_LABEL[m.kind]}${scopeTag}] ${m.title}`;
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
