import { existsSync, readFileSync } from "node:fs";
import { isWorkerRole, type ClueConfig, type CluePaths, type InvokerInfo } from "./config.ts";
import { commitMemoryGitStrict, detectUnauthorizedChanges, resetMemoryGitIndex } from "./git.ts";
import { t } from "./i18n.ts";
import { atomicWriteFileSync } from "./lock.ts";
import { scanMemoryContent } from "./security.ts";
import type { HitStat } from "./stats.ts";
import { charCount, cleanLine, normalizePaths, normalizeScope, normalizeTags } from "./text.ts";

/**
 * Unified personal memory store (`memories.jsonl`, git-tracked single source of truth).
 * Every memory shares ONE flat, scannable shape so both LLMs and external UIs
 * work with a single clean model: `preference` | `decision` | `pitfall`.
 *
 * Optional backward-compatible fields:
 * - `boundary`:   explicit applicability boundary ("when/where it applies or does NOT apply")
 * - `paths`:      optional file/topic globs or path hints (e.g. `["ui", "*.tsx"]`)
 * - `evidence`:   verbatim transcript pointer (e.g. `agy:abc123#14`)
 * - `aliases`:    optional alternate phrasings/synonyms to boost lexical recall
 * - `expires_at`: optional ISO date/timestamp for temporary workarounds / volatile entries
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
	aliases?: string[];
	expires_at?: string;
}

export type MemoryBatchOperation =
	| ({
			id: number;
			reason?: string;
			/** Skip this operation unless the entry still has this `updated_at`. */
			ifUpdatedAt?: string;
	  } & (
			| { type: "rescope"; toScope: string }
			| { type: "supersede"; supersededBy: number }
			| { type: "archive" }
			| { type: "retitle"; title: string }
	  ))
	| MemoryMergeOperation;

/** Write one entry that says everything `ids` said, and archive those in its favour. All of it happens or none. */
export interface MemoryMergeOperation {
	type: "merge";
	ids: number[];
	title: string;
	body: string;
	/** Required when the originals differ. */
	kind?: MemoryKind;
	/** Required when the originals differ. */
	scope?: string;
	/** Required when an original has one; pass "" to drop it on purpose. */
	boundary?: string;
	/** Defaults to the tags of all originals. */
	tags?: string[];
	/** When the originals were read. The merge is skipped if one of them changed since. */
	asOf?: string;
}

export interface MemoryBatchSkip {
	id: number;
	/** stale: changed since it was read. pinned: needs `forcePin`. unchanged: already as requested. */
	code: "stale" | "pinned" | "missing" | "unchanged" | "invalid";
	message: string;
}

export interface MemoryBatchResult {
	ok: boolean;
	message: string;
	applied: number;
	/** Human-readable form of `skippedItems`. */
	skipped: string[];
	skippedItems: MemoryBatchSkip[];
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
	aliases?: string[] | string;
	pinned?: boolean;
	source?: string;
	boundary?: string;
	paths?: string[] | string;
	evidence?: string;
	expiresAt?: string;
	/** Verbatim user words behind this memory; kept with the commit so the conversation can be located later. */
	quote?: string;
}

export interface UpdateMemoryInput {
	id: number;
	title?: string;
	body?: string;
	kind?: MemoryKind;
	scope?: string;
	tags?: string[] | string;
	aliases?: string[] | string;
	pinned?: boolean;
	source?: string;
	boundary?: string;
	paths?: string[] | string;
	evidence?: string;
	expiresAt?: string;
	quote?: string;
	/** Explicitly remove a previously saved user quote (same effect as passing `quote: ""`). */
	clearQuote?: boolean;
	forcePin?: boolean;
	/** Refuse the write unless the entry still has this `updated_at`. */
	ifUpdatedAt?: string;
}

export interface MemoryWriteResult {
	ok: boolean;
	message: string;
	/** Why the write was refused: changed since it was read, pinned without `forcePin`, or no room left for pinned text. */
	code?: "stale" | "pinned" | "core_full";
	memory?: Memory;
	commit?: string | null;
	/** Older entries about the same subject. */
	related?: Array<{ id: number; title: string }>;
}

export const MEMORY_KIND_LABEL: Record<MemoryKind, string> = {
	get preference() { return t("偏好", "preference"); },
	get decision() { return t("决定", "decision"); },
	get pitfall() { return t("踩坑", "pitfall"); },
};

export const mergedFrom = (ids: readonly number[]): string =>
	t(`合并自 ${ids.map(id => `#${id}`).join("、")}`, `Merged from ${ids.map(id => `#${id}`).join(", ")}`);
export const isMergedEntry = (m: Pick<Memory, "source">): boolean => /^(?:合并自 |Merged from )/.test(m.source);

export function workerRefusal(): string {
	return t(
		"当前是只读执行窗格（CLUE_ROLE=worker），不能写入或修改记忆。",
		"Read-only worker (CLUE_ROLE=worker) cannot write or modify memories.",
	);
}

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

export function isMemoryKind(v: unknown): v is MemoryKind {
	return v === "preference" || v === "decision" || v === "pitfall";
}

export function normalizeExpiresAt(raw?: string | null): string {
	const cleaned = cleanLine(raw ?? "");
	if (!cleaned) return "";
	// Accept YYYY-MM-DD or full ISO timestamp
	if (/^\d{4}-\d{2}-\d{2}$/.test(cleaned)) return cleaned;
	const parsed = Date.parse(cleaned);
	return Number.isFinite(parsed) ? new Date(parsed).toISOString() : "";
}

export function normalizeMemory(raw: Record<string, unknown>): Memory {
	const kind: MemoryKind = isMemoryKind(raw.kind) ? raw.kind : "decision";
	const status: MemoryStatus = raw.status === "archived" ? "archived" : "active";
	const supersededByNum = Number(raw.superseded_by);
	const supersededBy = Number.isInteger(supersededByNum) && supersededByNum > 0 ? supersededByNum : undefined;
	const boundary = typeof raw.boundary === "string" ? cleanLine(raw.boundary) : "";
	const paths = normalizePaths(Array.isArray(raw.paths) ? (raw.paths as string[]) : typeof raw.paths === "string" ? raw.paths : []);
	const evidence = typeof raw.evidence === "string" ? cleanLine(raw.evidence) : "";
	const aliases = normalizeTags(Array.isArray(raw.aliases) ? (raw.aliases as string[]) : typeof raw.aliases === "string" ? raw.aliases : []);
	const expiresAt = typeof raw.expires_at === "string" ? normalizeExpiresAt(raw.expires_at) : "";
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
	if (aliases.length > 0) mem.aliases = aliases;
	if (expiresAt) mem.expires_at = expiresAt;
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
export function readMemoriesStrict(paths: CluePaths): { ok: true; rows: Memory[] } | { ok: false; message: string } {
	const { rows, corruptLines } = inspectMemoriesFile(paths);
	if (corruptLines.length > 0) {
		return {
			ok: false,
			message: t(
				`memories.jsonl 第 ${corruptLines.join(", ")} 行格式损坏，已拒绝写入以防覆盖丢失数据；请先运行 \`clue doctor\` 检查或 \`clue restore\` 从 Git 恢复。`,
				`memories.jsonl has corrupt content on line ${corruptLines.join(", ")}. Writing was refused to avoid losing data; run \`clue doctor\` or restore from Git with \`clue restore\`.`,
			),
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
			if (r.aliases && r.aliases.length > 0) ordered.aliases = r.aliases;
			if (r.expires_at) ordered.expires_at = r.expires_at;
			return JSON.stringify(ordered);
		});
	return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}

export function writeMemories(paths: CluePaths, rows: readonly Memory[], readOnly: boolean): void {
	atomicWriteFileSync(paths.memoriesPath, serializeMemories(rows), { readOnly });
}

export function attachStats(rows: readonly Memory[], stats: Record<string, HitStat>): MemoryWithStats[] {
	return rows.map(r => {
		const s = stats[`mem:${r.id}`];
		return { ...r, hit_count: s?.count ?? 0, last_hit_at: s?.lastAt ?? "" };
	});
}

export function recencyKey(m: MemoryWithStats): string {
	return m.last_hit_at > m.updated_at ? m.last_hit_at : m.updated_at;
}

export function coreLineCost(m: Pick<Memory, "title" | "body" | "boundary">): number {
	const boundaryPart = m.boundary ? t(`（适用：${m.boundary}）`, ` (applies to: ${m.boundary})`) : "";
	return charCount((m.body || m.title) + boundaryPart) + 12;
}

export function checkWriteGuard(paths: CluePaths): string | null {
	if (isWorkerRole()) return workerRefusal();
	const tampering = detectUnauthorizedChanges(paths.home);
	if (tampering.dirty) {
		return t(
			`记忆文件有绕过 clue 的改动（${tampering.files.join(", ")}），先运行 \`clue restore\`（丢弃）或 \`clue accept "<原因>"\`（保留）再写入。`,
			`Memory files have changes made outside clue (${tampering.files.join(", ")}). Run \`clue restore\` to discard them or \`clue accept "<reason>"\` to keep them before writing.`,
		);
	}
	return null;
}

export interface MemoryContentFields {
	title?: string;
	body?: string;
	boundary?: string;
	tags?: string[];
	aliases?: string[];
	paths?: string[];
	source?: string;
	evidence?: string;
}

export interface FieldSecurityHit {
	field: keyof MemoryContentFields;
	rule: string;
	reason: string;
}

export function scanMemoryFields(fields: MemoryContentFields): FieldSecurityHit[] {
	const hits: FieldSecurityHit[] = [];
	for (const [field, value] of [
		["title", fields.title],
		["body", fields.body],
		["boundary", fields.boundary],
		["tags", fields.tags?.join(" ")],
		["aliases", fields.aliases?.join(" ")],
		["paths", fields.paths?.join(" ")],
		["source", fields.source],
		["evidence", fields.evidence],
	] as const) {
		if (!value) continue;
		const sec = scanMemoryContent(value);
		if (!sec.ok) {
			hits.push({ field, rule: sec.rule ?? "unknown", reason: sec.reason ?? t("命中安全规则。", "Blocked by a security rule.") });
		}
	}
	return hits;
}

export function validateMemoryFields(config: ClueConfig, fields: MemoryContentFields): string | null {
	const hits = scanMemoryFields(fields);
	if (hits.length > 0) {
		const first = hits[0]!;
		return t(
			`安全安检拦截（${first.field} / ${first.rule}）：${first.reason}`,
			`Blocked by the safety check (${first.field} / ${first.rule}): ${first.reason}`,
		);
	}
	if (fields.title && charCount(fields.title) > config.limits.titleChars) {
		return t(
			`标题过长（${charCount(fields.title)}/${config.limits.titleChars} 字），请精简成一眼扫完的短标题。`,
			`Title is too long (${charCount(fields.title)}/${config.limits.titleChars} characters). Shorten it to a scannable title.`,
		);
	}
	if (fields.body && charCount(fields.body) > config.limits.bodyChars) {
		return t(
			`正文过长（${charCount(fields.body)}/${config.limits.bodyChars} 字），请压缩到 1~3 句核心结论。`,
			`Body is too long (${charCount(fields.body)}/${config.limits.bodyChars} characters). Compress it to 1-3 key sentences.`,
		);
	}
	if (fields.boundary && charCount(fields.boundary) > config.limits.boundaryChars) {
		return t(
			`适用边界过长（${charCount(fields.boundary)}/${config.limits.boundaryChars} 字），请用一句说清适用范围与例外。`,
			`Applies-to text is too long (${charCount(fields.boundary)}/${config.limits.boundaryChars} characters). State the scope and exceptions in one sentence.`,
		);
	}
	return null;
}

/**
 * Hermes-style hard budget guard for pinned core memories:
 * refuses adding/growing pinned items past `bootCoreChars` so core constraints are never silently demoted.
 */
export function checkPinnedBudget(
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
		return t(
			`置顶核心区预算已满（预计 ${nextCost}/${config.limits.bootCoreChars} 字），为防止核心铁律被静默挤出，请先精简或取消置顶旧条目（\`clue unpin <id>\`），或改存为普通记忆。`,
			`The pinned core budget is full (estimated ${nextCost}/${config.limits.bootCoreChars} characters). To keep core rules from being silently pushed out, shorten or unpin an older entry (\`clue unpin <id>\`), or save this as a regular memory.`,
		);
	}
	return null;
}

const QUOTE_CHARS = 200;

/** Commit trailer value for a user quote. Unsafe text is dropped rather than failing the write. */
export function quoteTrailer(raw?: string): string | undefined {
	const quote = [...cleanLine(raw ?? "").replace(/^[「『“"]+|[」』”"]+$/g, "")].slice(0, QUOTE_CHARS).join("");
	return quote && scanMemoryContent(quote).ok ? quote : undefined;
}

export function checkUnchanged(row: Memory, ifUpdatedAt?: string): MemoryWriteResult | null {
	if (ifUpdatedAt === undefined || row.updated_at === ifUpdatedAt) return null;
	return {
		ok: false,
		code: "stale",
		memory: row,
		message: t(
			`记忆 #${row.id} 在你打开之后被改过，没有写入；请重新读取后再改。`,
			`Memory #${row.id} changed after you opened it and was not written; reload it before editing.`,
		),
	};
}

export function writeAndCommitMemories(
	paths: CluePaths,
	nextRows: readonly Memory[],
	readOnly: boolean,
	subject: string,
	body: readonly string[],
	trailers: Record<string, string | number | undefined>,
): { ok: true; sha: string | null } | { ok: false; message: string } {
	const prevRaw = existsSync(paths.memoriesPath) ? readFileSync(paths.memoriesPath, "utf8") : "";
	writeMemories(paths, nextRows, readOnly);
	const committed = commitMemoryGitStrict(paths.home, subject, body, trailers, [".gitignore", "memories.jsonl"]);
	if (!committed.ok) {
		// Transactional rollback: restore both disk file AND git staging index so writes never self-lock.
		atomicWriteFileSync(paths.memoriesPath, prevRaw, { readOnly });
		resetMemoryGitIndex(paths.home, ["memories.jsonl"]);
		return {
			ok: false,
			message: t(
				`Git 提交失败，已自动回滚记忆文件（${committed.error ?? t("请检查 git 状态", "check git status")}）。`,
				`Git commit failed; the memory file was rolled back (${committed.error ?? t("请检查 git 状态", "check git status")}).`,
			),
		};
	}
	return { ok: true, sha: committed.sha };
}
