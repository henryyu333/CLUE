import { existsSync, readFileSync } from "node:fs";
import { isWorkerRole, type ClueConfig, type CluePaths, type IntentSlot } from "./config.ts";
import { commitMemoryGit, detectUnauthorizedChanges, restoreTruthFiles } from "./git.ts";
import { mutateProjectIntent, type IntentMutationRequest } from "./intents.ts";
import {
	LEDGER_KINDS,
	ledgerLabel,
	planLedgerMutation,
	readLedger,
	writeLedger,
	type LedgerKind,
	type LedgerMutationRequest,
} from "./ledger.ts";
import { atomicWriteFileSync, withMemoryLock } from "./lock.ts";
import { curateHotMemory, type CurateRequest } from "./markdown.ts";

/**
 * Draft box: models propose memory changes at any time; nothing is written until the user
 * confirms and `applyDrafts` commits the chosen drafts as ONE git commit with a system receipt.
 * Drafts are local scratch state (gitignored) shared by every harness on this machine.
 */
export type DraftKind = LedgerKind | "intent" | "profile" | "projects";
export const DRAFT_KINDS: readonly DraftKind[] = [...LEDGER_KINDS, "intent", "profile", "projects"];
export type DraftCategory = "new" | "update" | "verify" | "remove";

type DraftRequest = LedgerMutationRequest | IntentMutationRequest | CurateRequest;

export interface Draft {
	id: number;
	kind: DraftKind;
	category: DraftCategory;
	/** Plain-language 1-2 sentence summary written for the human user (no jargon, paths, or PIDs). */
	summary: string;
	request: DraftRequest;
	preview: string[];
	skipSlots: IntentSlot[];
	harness: string;
	session: string;
	createdAt: string;
}

export interface DismissedEntry {
	id: number;
	kind: DraftKind;
	summary: string;
	text: string;
	normalized: string;
	reason?: string;
	dismissedAt: string;
}

export interface DraftContext {
	projectKey: string | null;
	harness: string;
	session: string;
	skipSlots: IntentSlot[];
	/** Optional draft IDs to replace/merge atomically when adding this draft. */
	replaces?: number[];
	/** Bypass dismissed-blacklist check when explicitly re-proposing. */
	ignoreDismissed?: boolean;
}

export interface DraftResult {
	ok: boolean;
	message: string;
	draft?: Draft;
	replacedIds?: number[];
}

export interface ApplyResult {
	ok: boolean;
	message: string;
	commit?: string | null;
	applied?: number[];
}

const KIND_LABEL: Record<DraftKind, string> = {
	pitfall: ledgerLabel("pitfall"),
	decision: ledgerLabel("decision"),
	note: ledgerLabel("note"),
	intent: "意图卡",
	profile: "个人名片",
	projects: "项目习惯",
};

const ACTION_LABEL: Record<DraftCategory, string> = {
	new: "新增",
	update: "更新",
	verify: "复核",
	remove: "删除",
};

function draftActionLabel(d: Draft): string {
	if (d.category === "new") {
		if (d.kind === "pitfall") return "记踩坑";
		if (d.kind === "decision") return "记决定";
		if (d.kind === "note") return "记经验";
		if (d.kind === "profile") return "改名片";
		if (d.kind === "projects") return "记习惯";
	}
	return ACTION_LABEL[d.category];
}

const WORKER_REFUSAL = "当前是只读执行窗格（CLUE_ROLE=worker），不能起草或写入记忆。";

/**
 * Compact, glanceable review format: one clean table, short bold title + one-line takeaway per row,
 * zero jargon and zero meta-labels. Technical details stay hidden unless the user asks.
 */
export const PLAIN_REPORT_RULES = [
	"把草稿或体检建议给用户确认时，必须精简直观、一眼扫完：",
	"  - 开头 1 句话报总数与整体状态；标题直接写「待确认记忆」即可，禁止加「大白话版 / 人话版 / 简化版」等元标签。",
	"  - 统一用一张紧凑表格（列：# | 动作 | 内容），不拆多层小标题；每行内容写成「**4~8字短标题**：一句直白要点」（尽量 35 字内），不要每行重复写「记住…」，不要堆代码词、路径、命令参数、进程号或内部字段名。",
	"  - 技术根因与溯源默认藏在后台，用户追问再展开；结尾只给一行轻选项（如「全过 / 留 1 2 / 丢 3 / 3 以后别再提」）。",
].join("\n");

function normalizeForMatch(text: string): string {
	return text
		.toLowerCase()
		.replace(/[\s，。、；：！？（）()【】\[\]"`'—\-_.,;:!?/\\]+/g, "")
		.trim();
}

function charBigrams(normalized: string): Set<string> {
	const chars = [...normalized];
	const out = new Set<string>();
	for (let i = 0; i < chars.length - 1; i++) out.add(chars[i]! + chars[i + 1]!);
	return out;
}

function textSimilarity(a: string, b: string): number {
	const na = normalizeForMatch(a);
	const nb = normalizeForMatch(b);
	if (!na || !nb) return 0;
	if (na === nb) return 1;
	const sa = charBigrams(na);
	const sb = charBigrams(nb);
	if (sa.size < 4 || sb.size < 4) return 0;
	let hit = 0;
	for (const g of sa) if (sb.has(g)) hit++;
	const union = sa.size + sb.size - hit;
	return union === 0 ? 0 : hit / union;
}

function inferDraftCategory(kind: DraftKind, request: DraftRequest): DraftCategory {
	if (isLedgerKind(kind)) {
		const op = (request as LedgerMutationRequest).op;
		if (op === "verify") return "verify";
		if (op === "delete" || op === "revert") return "remove";
		if (op === "update" || op === "supersede") return "update";
		return "new";
	}
	if (kind === "intent") {
		return (request as IntentMutationRequest).op === "clear" ? "remove" : "update";
	}
	const ops = (request as CurateRequest).operations ?? [];
	if (ops.length > 0 && ops.every(o => o.action === "remove")) return "remove";
	if (ops.some(o => o.action === "patch" || o.action === "remove")) return "update";
	return "new";
}

function extractDraftBodyText(kind: DraftKind, request: DraftRequest, preview: readonly string[]): string {
	if (isLedgerKind(kind)) {
		const r = request as LedgerMutationRequest;
		return [r.summary, r.reason, r.content, r.topic, r.decision, r.symptom, r.rootCause, r.historicalFix]
			.filter(Boolean)
			.join(" ");
	}
	if (kind === "intent") {
		const r = request as IntentMutationRequest;
		return [r.summary, r.reason, r.goal, r.approach, r.nonGoals, r.checkpoint].filter(Boolean).join(" ");
	}
	const r = request as CurateRequest;
	return [r.summary, r.reason, ...(r.operations ?? []).map(o => o.content ?? o.oldText ?? ""), ...preview]
		.filter(Boolean)
		.join(" ");
}

function deriveSummary(kind: DraftKind, request: DraftRequest, preview: readonly string[]): string {
	const explicit = (request as { summary?: string; reason?: string }).summary?.trim();
	if (explicit) return explicit;
	const reason = (request as { reason?: string }).reason?.trim();
	if (reason) return reason;
	const first = (preview[0] ?? "").replace(/^[+\-~✓↩]\s*/, "").trim();
	return first || `${KIND_LABEL[kind]}变更`;
}

function hydrateDraft(raw: Partial<Draft> & { id: number; kind: DraftKind; request: DraftRequest }): Draft {
	const preview = Array.isArray(raw.preview) ? raw.preview : [];
	return {
		id: raw.id,
		kind: raw.kind,
		category: raw.category ?? inferDraftCategory(raw.kind, raw.request),
		summary: raw.summary?.trim() || deriveSummary(raw.kind, raw.request, preview),
		request: raw.request,
		preview,
		skipSlots: Array.isArray(raw.skipSlots) ? raw.skipSlots : [],
		harness: raw.harness ?? "",
		session: raw.session ?? "",
		createdAt: raw.createdAt ?? "",
	};
}

export function readDrafts(paths: CluePaths): Draft[] {
	if (!existsSync(paths.draftsPath)) return [];
	const out: Draft[] = [];
	for (const line of readFileSync(paths.draftsPath, "utf8").split("\n")) {
		if (!line.trim()) continue;
		try {
			const parsed = JSON.parse(line) as Partial<Draft> & { id: number; kind: DraftKind; request: DraftRequest };
			if (typeof parsed.id === "number" && parsed.kind && parsed.request) out.push(hydrateDraft(parsed));
		} catch {
			// skip corrupt scratch lines
		}
	}
	return out.sort((a, b) => a.id - b.id);
}

function writeDrafts(paths: CluePaths, drafts: readonly Draft[]): void {
	atomicWriteFileSync(paths.draftsPath, drafts.length > 0 ? `${drafts.map(d => JSON.stringify(d)).join("\n")}\n` : "");
}

// ---------------------------------------------------------------------------
// Dismissed blacklist: items the user explicitly marked "don't suggest again".

const MAX_DISMISSED = 200;

export function readDismissed(paths: CluePaths): DismissedEntry[] {
	if (!existsSync(paths.dismissedPath)) return [];
	try {
		const raw = JSON.parse(readFileSync(paths.dismissedPath, "utf8")) as unknown;
		if (!Array.isArray(raw)) return [];
		return (raw as DismissedEntry[]).filter(e => e && typeof e.id === "number" && typeof e.normalized === "string");
	} catch {
		return [];
	}
}

function writeDismissed(paths: CluePaths, items: readonly DismissedEntry[]): void {
	const trimmed = items.length > MAX_DISMISSED ? items.slice(items.length - MAX_DISMISSED) : items;
	atomicWriteFileSync(paths.dismissedPath, `${JSON.stringify(trimmed, null, 2)}\n`);
}

export function matchDismissed(paths: CluePaths, kind: DraftKind, candidateText: string): DismissedEntry | null {
	const norm = normalizeForMatch(candidateText);
	if (!norm) return null;
	const entries = readDismissed(paths);
	for (const item of entries) {
		if (item.kind !== kind && !(isLedgerKind(item.kind) && isLedgerKind(kind))) continue;
		if (item.normalized === norm) return item;
		if (textSimilarity(candidateText, item.text) >= 0.72 || textSimilarity(candidateText, item.summary) >= 0.78) {
			return item;
		}
	}
	return null;
}

export function dismissDrafts(
	paths: CluePaths,
	selector: string,
	reason?: string,
): { ok: boolean; message: string; dismissedIds?: number[] } {
	if (isWorkerRole()) return { ok: false, message: WORKER_REFUSAL };
	return withMemoryLock(paths.lockPath, () => {
		const all = readDrafts(paths);
		const { picked, missing } = selectDrafts(all, selector);
		if (picked.length === 0) {
			return { ok: false, message: `没有匹配的草稿${missing.length ? `（不存在：#${missing.join(" #")}）` : ""}。` };
		}
		const existing = readDismissed(paths);
		let nextId = existing.reduce((m, e) => Math.max(m, e.id), 0) + 1;
		const added: DismissedEntry[] = [];
		for (const d of picked) {
			const text = extractDraftBodyText(d.kind, d.request, d.preview);
			const normalized = normalizeForMatch(text);
			if (!normalized) continue;
			if (existing.some(e => e.normalized === normalized)) continue;
			const entry: DismissedEntry = {
				id: nextId++,
				kind: d.kind,
				summary: d.summary,
				text,
				normalized,
				...(reason?.trim() ? { reason: reason.trim() } : {}),
				dismissedAt: new Date().toISOString(),
			};
			existing.push(entry);
			added.push(entry);
		}
		writeDismissed(paths, existing);
		const dropIds = new Set(picked.map(d => d.id));
		writeDrafts(paths, all.filter(d => !dropIds.has(d.id)));
		return {
			ok: true,
			dismissedIds: added.map(a => a.id),
			message: `已丢弃草稿 #${[...dropIds].join(" #")} 并加入「以后不再提醒」清单（新增 ${added.length} 条，可用 \`clue undismiss\` 解除）。`,
		};
	});
}

export function undismissItems(paths: CluePaths, selector: string): { ok: boolean; message: string } {
	if (isWorkerRole()) return { ok: false, message: WORKER_REFUSAL };
	return withMemoryLock(paths.lockPath, () => {
		const all = readDismissed(paths);
		const s = selector.trim().toLowerCase();
		if (all.length === 0) return { ok: false, message: "「以后不再提醒」清单目前是空的。" };
		if (s === "all" || s === "全部") {
			writeDismissed(paths, []);
			return { ok: true, message: `已清空全部 ${all.length} 条不再提醒记录。` };
		}
		const ids = new Set(s.split(/[\s,，、#]+/).filter(Boolean).map(Number).filter(Number.isInteger));
		const kept = all.filter(e => !ids.has(e.id));
		if (kept.length === all.length) return { ok: false, message: `未找到匹配编号：${selector}` };
		writeDismissed(paths, kept);
		return { ok: true, message: `已从不再提醒清单移除 ${all.length - kept.length} 条记录。` };
	});
}

export function formatDismissedList(items: readonly DismissedEntry[]): string {
	if (items.length === 0) return "「以后不再提醒」清单是空的。";
	return [
		`「以后不再提醒」清单（${items.length} 条，可用 \`clue undismiss <编号|all>\` 解除）：`,
		...items.map(e => `- #${e.id} [${KIND_LABEL[e.kind]}] ${e.summary}${e.reason ? `（原因：${e.reason}）` : ""} · ${e.dismissedAt.slice(0, 10)}`),
	].join("\n");
}

function isLedgerKind(kind: DraftKind): kind is LedgerKind {
	return (LEDGER_KINDS as readonly string[]).includes(kind);
}

/** Execute (or dry-run) one draft against the current truth files. */
function runDraft(
	config: ClueConfig,
	paths: CluePaths,
	kind: DraftKind,
	request: DraftRequest,
	projectKey: string | null,
	skipSlots: readonly IntentSlot[],
	dryRun: boolean,
): { ok: boolean; message: string; changes: string[] } {
	if (isLedgerKind(kind)) {
		// The draft kind fixes the request shape; it was validated by the same planner when drafted.
		const req = request as LedgerMutationRequest;
		const plan = planLedgerMutation(kind, readLedger(paths, kind), req, projectKey, config.limits);
		if (!plan.ok) return { ok: false, message: plan.message, changes: [] };
		if (!dryRun) writeLedger(paths, kind, plan.rows!, config.readOnlyGuard);
		const changes = plan.changes ?? [];
		const isNew = req.op === "add" || req.op === "supersede";
		return {
			ok: true,
			message: plan.message,
			changes: dryRun && isNew ? changes.map(c => c.replace(`#${plan.id}`, "#新")) : changes,
		};
	}
	if (kind === "intent") {
		const res = mutateProjectIntent(config, paths, { ...(request as IntentMutationRequest), dryRun }, projectKey, skipSlots);
		return { ok: res.ok, message: res.message, changes: res.changes ?? [] };
	}
	const res = curateHotMemory(config, paths, { ...(request as CurateRequest), target: kind, dryRun }, projectKey);
	if (res.ok && (res.changes ?? []).length === 0) return { ok: false, message: "没有实质条目变动。", changes: [] };
	return { ok: res.ok, message: res.message, changes: res.changes ?? [] };
}

function normalizeReplaceIds(raw: unknown): number[] {
	if (!Array.isArray(raw)) return [];
	return [...new Set(raw.map(Number).filter(n => Number.isInteger(n) && n > 0))];
}

/** Validate a proposed change and park it in the draft box. Nothing in memory changes. */
export function addDraft(
	config: ClueConfig,
	paths: CluePaths,
	kind: DraftKind,
	request: DraftRequest,
	ctx: DraftContext,
): DraftResult {
	if (isWorkerRole()) return { ok: false, message: WORKER_REFUSAL };
	if (!DRAFT_KINDS.includes(kind)) return { ok: false, message: `未知草稿类型：${String(kind)}` };
	// Pin the project now for new entries/intent cards so applying from another directory targets the same project.
	// Existing-row ops (update/supersede/verify/delete/revert) keep the target row's project unless explicitly passed.
	const pinned = { ...request } as DraftRequest & {
		project?: string;
		op?: string;
		summary?: string;
		reason?: string;
		replaces?: number[];
	};
	const replaceIds = normalizeReplaceIds([...(ctx.replaces ?? []), ...(pinned.replaces ?? [])]);
	delete pinned.replaces;
	if (!pinned.reason && pinned.summary) pinned.reason = pinned.summary;

	const needsDefaultProject = kind === "intent" || (isLedgerKind(kind) && (!pinned.op || pinned.op === "add"));
	if (needsDefaultProject && !pinned.project?.trim()) {
		pinned.project = kind === "note" ? "global" : (ctx.projectKey ?? (kind === "intent" ? undefined : "global"));
	}
	const check = runDraft(config, paths, kind, pinned, ctx.projectKey, ctx.skipSlots, true);
	if (!check.ok) return { ok: false, message: `草稿未通过校验：${check.message}` };

	const category = inferDraftCategory(kind, pinned);
	const summary = deriveSummary(kind, pinned, check.changes);
	const bodyText = extractDraftBodyText(kind, pinned, check.changes);

	if (!ctx.ignoreDismissed && (category === "new" || category === "update")) {
		const blocked = matchDismissed(paths, kind, bodyText);
		if (blocked) {
			return {
				ok: false,
				message: `已跳过：这条内容与用户标记「以后不再提醒」的 #${blocked.id}（${blocked.summary}）高度重合。如用户明确要求重新记住，请先运行 \`clue undismiss ${blocked.id}\`。`,
			};
		}
	}

	return withMemoryLock(paths.lockPath, () => {
		const existing = readDrafts(paths);
		const replaceSet = new Set(replaceIds);
		const actuallyReplaced = existing.filter(d => replaceSet.has(d.id)).map(d => d.id);
		const remaining = existing.filter(d => !replaceSet.has(d.id));

		const overlapHints: string[] = [];
		const reqTargetId = isLedgerKind(kind) ? (pinned as LedgerMutationRequest).id : undefined;
		for (const prev of remaining) {
			const sameTarget =
				reqTargetId !== undefined &&
				prev.kind === kind &&
				isLedgerKind(prev.kind) &&
				(prev.request as LedgerMutationRequest).id === reqTargetId;
			const sim = textSimilarity(bodyText, extractDraftBodyText(prev.kind, prev.request, prev.preview));
			if (sameTarget || sim >= 0.65) {
				overlapHints.push(`#${prev.id}（${prev.summary}）`);
			}
		}

		const nextId = existing.reduce((m, d) => Math.max(m, d.id), 0) + 1;
		const draft: Draft = {
			id: nextId,
			kind,
			category,
			summary,
			request: pinned,
			preview: check.changes,
			skipSlots: ctx.skipSlots,
			harness: ctx.harness,
			session: ctx.session,
			createdAt: new Date().toISOString(),
		};
		writeDrafts(paths, [...remaining, draft]);

		const notes: string[] = [];
		if (actuallyReplaced.length > 0) {
			notes.push(`已替换合并旧草稿 #${actuallyReplaced.join(" #")}`);
		}
		if (overlapHints.length > 0) {
			notes.push(`提示：草稿箱里已有相似草稿 ${overlapHints.join("、")}，如这是修正版，建议用 replaces 参数或 \`clue drop\` 合并，避免重复堆积。`);
		}
		return {
			ok: true,
			draft,
			replacedIds: actuallyReplaced,
			message: [
				`已放进待确认草稿箱 #${draft.id}（未写入记忆${actuallyReplaced.length > 0 ? `；已替换 #${actuallyReplaced.join(" #")}` : ""}）：`,
				formatDraft(draft),
				...(overlapHints.length > 0 ? [`💡 ${notes[notes.length - 1]}`] : []),
			].join("\n"),
		};
	});
}

export function formatDraft(d: Draft, opts: { showTechnical?: boolean } = {}): string {
	const header = `#${d.id} [${KIND_LABEL[d.kind]}] ${d.summary}`;
	if (!opts.showTechnical && d.summary && d.preview.length > 0) {
		const rawFirst = d.preview[0]!.replace(/^[+\-~✓↩]\s*/, "").trim();
		if (rawFirst === d.summary) return header;
	}
	return [header, ...d.preview.map(l => `   ${l}`)].join("\n");
}

export function formatDraftList(drafts: readonly Draft[], opts: { grouped?: boolean; showTechnical?: boolean } = {}): string {
	if (drafts.length === 0) return "待确认草稿箱是空的。";
	if (!opts.grouped) {
		return [`待确认草稿 ${drafts.length} 条：`, ...drafts.map(d => formatDraft(d, { showTechnical: opts.showTechnical }))].join("\n");
	}
	const order: DraftCategory[] = ["new", "update", "verify", "remove"];
	const sorted = [...drafts].sort((a, b) => order.indexOf(a.category) - order.indexOf(b.category) || a.id - b.id);
	const rows = sorted.map(d => {
		const safeSummary = d.summary.replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
		return `| ${d.id} | ${draftActionLabel(d)} | ${safeSummary} |`;
	});
	return [`待确认记忆 ${drafts.length} 条：`, "", "| # | 动作 | 内容 |", "|---|---|---|", ...rows].join("\n");
}

function selectDrafts(all: readonly Draft[], selector: string): { picked: Draft[]; missing: number[] } {
	const s = selector.trim().toLowerCase();
	if (!s || s === "all" || s === "全部") return { picked: [...all], missing: [] };
	const ids = [...new Set(s.split(/[\s,，、#]+/).filter(Boolean).map(Number).filter(Number.isInteger))];
	const byId = new Map(all.map(d => [d.id, d]));
	return {
		picked: ids.filter(id => byId.has(id)).map(id => byId.get(id)!),
		missing: ids.filter(id => !byId.has(id)),
	};
}

export function dropDrafts(paths: CluePaths, selector: string): { ok: boolean; message: string } {
	if (isWorkerRole()) return { ok: false, message: WORKER_REFUSAL };
	return withMemoryLock(paths.lockPath, () => {
		const all = readDrafts(paths);
		const { picked, missing } = selectDrafts(all, selector);
		if (picked.length === 0) return { ok: false, message: `没有匹配的草稿${missing.length ? `（不存在：#${missing.join(" #")}）` : ""}。` };
		const dropIds = new Set(picked.map(d => d.id));
		writeDrafts(paths, all.filter(d => !dropIds.has(d.id)));
		return { ok: true, message: `已丢弃草稿 #${[...dropIds].join(" #")}。` };
	});
}

/**
 * Apply the user-confirmed drafts in id order as a single commit. All-or-nothing: if any draft no longer
 * validates against current memory, every partial write is rolled back and no draft is consumed.
 */
export function applyDrafts(
	config: ClueConfig,
	paths: CluePaths,
	selector: string,
	invoker: { harness: string; session: string },
): ApplyResult {
	if (isWorkerRole()) return { ok: false, message: WORKER_REFUSAL };
	const tampering = detectUnauthorizedChanges(paths.home);
	if (tampering.dirty) {
		return {
			ok: false,
			message: `记忆文件有绕过 clue 的改动（${tampering.files.join(", ")}），先运行 \`clue restore\`（丢弃）或 \`clue accept "<原因>"\`（保留）再写入。`,
		};
	}
	const all = readDrafts(paths);
	const { picked, missing } = selectDrafts(all, selector);
	if (picked.length === 0) {
		return { ok: false, message: `没有可写入的草稿${missing.length ? `（不存在：#${missing.join(" #")}）` : ""}。` };
	}

	const receipt: string[] = [];
	for (const d of picked) {
		const res = runDraft(config, paths, d.kind, d.request, null, d.skipSlots, false);
		if (!res.ok) {
			restoreTruthFiles(paths.home, config.readOnlyGuard);
			return {
				ok: false,
				message: `草稿 #${d.id} 写入失败，本批全部回滚、未写入任何记忆：${res.message}\n（可改完重新起草，或 \`clue drop ${d.id}\` 丢弃它）`,
			};
		}
		receipt.push(`草稿 #${d.id} [${KIND_LABEL[d.kind]}] ${d.summary}`, ...res.changes.map(c => `  ${c}`));
	}

	const harnesses = [...new Set([invoker.harness, ...picked.map(d => d.harness)].filter(Boolean))];
	const sessions = [...new Set([invoker.session, ...picked.map(d => d.session)].filter(Boolean))];
	const sha = commitMemoryGit(
		paths.home,
		`memory: 写入草稿 #${picked.map(d => d.id).join(" #")}`,
		receipt,
		{ "Clue-Harness": harnesses.join(", "), "Clue-Session": sessions.join(", ") },
	);

	const appliedIds = new Set(picked.map(d => d.id));
	withMemoryLock(paths.lockPath, () => {
		writeDrafts(paths, readDrafts(paths).filter(d => !appliedIds.has(d.id)));
	});

	return {
		ok: true,
		commit: sha,
		applied: [...appliedIds],
		message: [
			`【clue 记忆回执】${sha ? `commit ${sha}` : "（无文件变化）"} · 说「撤回记忆」或运行 \`clue undo\` 可整批撤回`,
			...receipt,
			...(missing.length ? [`（未找到的草稿编号：#${missing.join(" #")}）`] : []),
		].join("\n"),
	};
}
