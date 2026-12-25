import { observedSessions } from "../recall/evidence.ts";
import { findRecurringProblems, formatRecurringProblems, type RecurringProblem } from "../recall/recurrence.ts";
import { findQuoteProblems, listMemoryOrigins, listMemoryQuotes, type QuoteProblem } from "../recall/origin.ts";
import { getRecentUnreviewedSessions, type RecentSessionAnchor } from "../recall/store.ts";
import { formatProjectBrief, readBriefStore } from "./brief.ts";
import type { ClueConfig, CluePaths, InvokerInfo } from "./config.ts";
import {
	evaluateMemoryHealth,
	markDreamDone,
	readClueMeta,
	type HealthEvaluateOptions,
	type MemoryHealthReport,
} from "./health.ts";
import {
	MEMORY_KIND_LABEL,
	applyMemoryBatch,
	listActiveMemories,
	partitionBootMemories,
	type MemoryBatchOperation,
	type MemoryBatchResult,
	type MemoryWithStats,
} from "./memory.ts";
import { findRelatedRules, groupRelated, type RelatedGroup, type RelatedRule } from "./related.ts";
import { listRuleFiles, readRulePassages, type RuleFileList } from "./rule-files.ts";
import { completeTitle, isCurrentProjectAlias, localDay, normalizeForMatch } from "./text.ts";
import { REVIEW_SIGNAL_LABEL, type ReviewSignal } from "./review-signals.ts";

export interface DreamPlanAction {
	index: number;
	type: "rescope" | "supersede" | "archive" | "retitle";
	id: number;
	title: string;
	/** True when the fix follows from recorded data alone; false when it is a guess to review. */
	certain: boolean;
	/** Pinned entries are skipped unless the user applies with `--force-pin`. */
	pinned: boolean;
	/** The entry's `updated_at` when this plan was made; pass it back as an operation's `ifUpdatedAt`. */
	updatedAt: string;
	toTitle?: string;
	fromScope?: string;
	toScope?: string;
	supersededBy?: number;
	reason: string;
}

type DraftAction = Omit<DreamPlanAction, "updatedAt">;

interface TidyPlan {
	schemaVersion: 2;
	health: MemoryHealthReport;
	actions: DreamPlanAction[];
	/** Advisory evidence for manual review only; excluded from `actions`. */
	reviewSignals: ReviewSignal[];
	unreviewedSessions: RecentSessionAnchor[];
}

export interface DreamPlan extends TidyPlan {
	recurringProblems: RecurringProblem[];
	evidenceWarnings: string[];
	/** Entries that may repeat or contradict each other, for the user to decide on; excluded from `actions`. */
	relatedGroups: RelatedGroup[];
	/** Files with the user's standing rules, for the model to compare with the entries; clue never edits them. */
	rules: RuleFileList & { related: RelatedRule[] };
	/** Saved quotes that their conversation does not back up. */
	quoteProblems: QuoteProblem[];
	/** When the entries were read; pass it back as a merge's `asOf`. */
	readAt: string;
}

/** Other projects' entries stay out of a conversation unless asked for. */
const inReach = (opts: { projectKey?: string | null; allProjects?: boolean }) => (m: MemoryWithStats): boolean =>
	opts.allProjects === true || !opts.projectKey || m.scope === "global" || m.scope === opts.projectKey;

/** Only an explicit review examines tool evidence. Applying actions never replays that history. */
export function buildDreamPlan(
	config: ClueConfig,
	paths: CluePaths,
	opts: HealthEvaluateOptions & { allProjects?: boolean; homeDir?: string } = {},
): DreamPlan {
	const readAt = new Date().toISOString();
	const active = listActiveMemories(paths);
	const plan = buildTidyPlan(config, paths, opts, active);
	const reachable = active.filter(inReach(opts));
	const relatedGroups = groupRelated(reachable, readClueMeta(paths).leftAlone);
	const ruleFiles = listRuleFiles(config.ruleFiles, opts.cwd, opts.homeDir);
	const rules = { ...ruleFiles, related: findRelatedRules(reachable, readRulePassages(ruleFiles.files)) };
	const quoteProblems = findQuoteProblems(paths, new Set(reachable.map(m => m.id)));
	const evidenceWarnings: string[] = [];
	const sessions = observedSessions(paths.recallDbPath, {
		project: opts.projectKey ?? null, allProjects: opts.allProjects,
	}, evidenceWarnings);
	return { ...plan, recurringProblems: findRecurringProblems(sessions, active), evidenceWarnings, relatedGroups, rules, quoteProblems, readAt };
}

export function formatDreamJson({ health, ...plan }: DreamPlan): string {
	return JSON.stringify({ ...health, ...plan }, null, 2);
}

/**
 * Build a deterministic, executable tidy plan from current health signals:
 * - Duplicate pairs -> supersede the weaker/older duplicate into the stronger one
 * - Mis-scoped global pitfalls/decisions -> rescope to the matched project
 * - Expired temporary workarounds (`expires_at` passed) -> archive
 * - Stale cold items (kind-aware ACT-R activation) -> archive
 * Plus recent unreviewed sessions for on-demand evidence cross-checking.
 */
function buildTidyPlan(config: ClueConfig, paths: CluePaths, opts: HealthEvaluateOptions, active: MemoryWithStats[]): TidyPlan {
	const health = evaluateMemoryHealth(config, paths, opts);
	const m = health.metrics;
	const meta = readClueMeta(paths);
	const byId = new Map<number, MemoryWithStats>(active.map(r => [r.id, r]));
	const actions: DraftAction[] = [];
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
			certain: false,
			pinned: false,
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
			certain: false,
			pinned: false,
			fromScope: ms.currentScope,
			toScope: ms.suggestedScope,
			reason: `${ms.matchedIn} 指向项目 ${ms.suggestedScope}`,
		});
	}

	for (const exp of m.expiredItems) {
		if (claimedIds.has(exp.id)) continue;
		const row = byId.get(exp.id);
		if (!row || row.pinned) continue;
		claimedIds.add(exp.id);
		actions.push({
			index: actions.length + 1,
			type: "archive",
			id: exp.id,
			title: exp.title,
			certain: false,
			pinned: false,
			reason: `已过复核/有效期（${exp.expiresAt.slice(0, 10)}）`,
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
			certain: false,
			pinned: false,
			reason: `${c.ageDays} 天前更新，${c.daysSinceHit === null ? "从未命中" : `${c.daysSinceHit} 天未命中`}`,
		});
	}

	actions.push(...planRepairs(config, paths, active, claimedIds, actions.length));

	const unreviewedSessions = getRecentUnreviewedSessions(paths.recallDbPath, {
		afterIso: meta.lastDreamAt ?? null,
		limit: 8,
		dispatchedMarkers: config.recall.dispatchedMarkers,
	});

	return {
		schemaVersion: 2,
		health,
		actions: actions.map(a => ({ ...a, updatedAt: byId.get(a.id)!.updated_at })),
		reviewSignals: m.reviewSignals,
		unreviewedSessions,
	};
}

/** Fixes for entries clue itself stored badly: a literal "project" scope, and titles cut by an old import. */
function planRepairs(
	config: ClueConfig,
	paths: CluePaths,
	active: readonly MemoryWithStats[],
	claimedIds: ReadonlySet<number>,
	offset: number,
): DraftAction[] {
	const out: DraftAction[] = [];
	const add = (row: MemoryWithStats, fix: Omit<DraftAction, "index" | "id" | "title" | "certain" | "pinned">): void => {
		out.push({ index: offset + out.length + 1, id: row.id, title: row.title, certain: true, pinned: row.pinned, ...fix });
	};

	const misfiled = active.filter(m => isCurrentProjectAlias(m.scope) && !claimedIds.has(m.id));
	if (misfiled.length > 0) {
		const origins = listMemoryOrigins(paths);
		for (const m of misfiled) {
			const project = origins.get(m.id)?.project;
			if (!project || project === m.scope || project === "global") continue;
			add(m, { type: "rescope", fromScope: m.scope, toScope: project, reason: "写入时没有填项目名，按来源对话所在项目改正" });
		}
	}

	for (const m of active) {
		if (!m.title.endsWith("…") || claimedIds.has(m.id)) continue;
		const toTitle = completeTitle(m.body, config.limits.titleChars);
		const stem = normalizeForMatch(m.title.slice(0, -1));
		if (!toTitle || !normalizeForMatch(m.body).startsWith(stem.slice(0, 4))) continue;
		add(m, { type: "retitle", toTitle, reason: "旧版导入时截断了标题，按正文补全" });
	}
	return out;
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
		cwd?: string;
		projectKey?: string | null;
	},
): MemoryBatchResult {
	let ops: MemoryBatchOperation[];
	if (opts.operations) {
		ops = [...opts.operations];
	} else {
		const plan = buildTidyPlan(config, paths, { cwd: opts.cwd, projectKey: opts.projectKey }, listActiveMemories(paths));
		// Only an absent selection means everything; an empty one selects nothing.
		const wanted = opts.indices ? new Set(opts.indices) : null;
		const selected = wanted ? plan.actions.filter(a => wanted.has(a.index)) : plan.actions;
		ops = selected.map((a): MemoryBatchOperation => {
			const base = { id: a.id, reason: a.reason, ifUpdatedAt: a.updatedAt };
			if (a.type === "rescope") return { ...base, type: "rescope", toScope: a.toScope ?? "global" };
			if (a.type === "supersede") return { ...base, type: "supersede", supersededBy: a.supersededBy ?? 0 };
			if (a.type === "retitle") return { ...base, type: "retitle", title: a.toTitle ?? "" };
			return { ...base, type: "archive" };
		});
	}

	const res = applyMemoryBatch(config, paths, ops, {
		invoker: opts.invoker,
		forcePin: opts.forcePin,
	});
	if (res.applied > 0 && opts.markDone) {
		markDreamDone(paths, res.message);
	}
	return res;
}

function shortExcerpt(text: string, maxLen: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	const chars = [...flat];
	return chars.length <= maxLen ? flat : `${chars.slice(0, maxLen).join("")}…`;
}

const RELATED_RULES_SHOWN = 30;
const RULE_EXCERPT_CHARS = 60;

/** Mostly where to look: the files can be long, so the model reads them itself. */
function formatRuleReview({ files, problems, related }: DreamPlan["rules"], byId: ReadonlyMap<number, MemoryWithStats>): string[] {
	if (files.length === 0 && problems.length === 0) return [];
	const out = ["", `--- 规则文件（${files.length} 个） ---`];
	if (files.length > 0) {
		out.push(
			"每个文件都要读，不只是下面“用词相近的位置”提到的几个：说法矛盾的条目往往用词不同，不会出现在那里。",
			"读完后逐条过一遍本方案里的偏好和决定（包括下一节只有标题的）：同一件事在规则里有写法的，先展开记忆正文，再逐项比较什么时候做、谁来决定、允许不允许、有没有例外。只要有一项不同就是矛盾，不要因为大意相近就当成一致；例如“提交前”和“发布前”是两个不同的时点。",
			"只有记忆里的每个时点、条件和例外都能在规则里找到，才算重复、才能推荐归档；差一项就列出两边原句，写明差在哪里，让用户选以哪边为准。",
			"只向用户报告两种情况：说法矛盾，或记忆只是重复了规则。每处写明两边各怎么说、日期和依据，并推荐一种处理：改规则文件、改记忆、归档记忆。用户选定后才动手；规则文件由你编辑，clue 不改。",
			"适用范围不同（例如某个项目的例外）不算矛盾。判断以哪边为准时，先看范围更窄的，范围相同再看用户较近的原话。当前工具读不了本地文件时，告诉用户这一步没有做。",
			...files.map(f => `- ${f.path}（${(f.bytes / 1024).toFixed(1)} KB）`),
		);
	}
	out.push(...problems.map(p => `- ⚠️ ${p}`));
	if (related.length > 0) {
		out.push(
			"用词相近的位置，逐对比较（只列出最接近的一句，同一段的上下文也要看；换了说法的不会列在这里）。每一对都要有结论，没有问题的在汇报里用一句话列出编号：",
			...related.slice(0, RELATED_RULES_SHOWN).map(r => `- #${r.id} ${byId.get(r.id)!.title} ↔ ${r.path}:${r.line}「${shortExcerpt(r.text, RULE_EXCERPT_CHARS)}」`),
		);
	}
	return out;
}

/**
 * Build a lean, incremental "Dream" verification packet (zero extra LLM calls — feeds high-signal
 * structural deltas directly to the active host model):
 * what needs the user's judgement first (related entries to merge or settle), then fixes that follow from recorded data,
 * expired and cold items, broken links, cross-project promotions and recent unreviewed sessions from `recall.db`.
 */
export function buildDreamPacket(
	config: ClueConfig,
	paths: CluePaths,
	opts: { full?: boolean; cwd?: string; projectKey?: string | null; allProjects?: boolean; homeDir?: string } = {},
): string {
	const plan = buildDreamPlan(config, paths, opts);
	const health = plan.health;
	const m = health.metrics;
	const briefs = readBriefStore(paths.briefsPath);
	const active = listActiveMemories(paths);
	const byId = new Map<number, MemoryWithStats>(active.map(r => [r.id, r]));
	const globalPart = partitionBootMemories(config, paths, null);
	const unreviewed = plan.unreviewedSessions;

	const ruleCount = plan.rules.files.length;
	const out: string[] = [
		"=== CLUE 记忆增量体检包（含可执行整理方案） ===",
		...(ruleCount > 0
			? [`⚠️ 汇报之前必须先做：把「规则文件」一节列出的 ${ruleCount} 个文件逐个从头读到尾，再与记忆对照。没有全部读完，就在汇报里写明哪些没读，不能说“没有发现矛盾”。`]
			: []),
		"整理方案应由用户确认后再执行。向用户汇报时先说需要他判断的（相关记忆里的合并与矛盾、偏好变化），再用一句话带过小修。",
		`活跃记忆：${m.totalActive} 条（偏好 ${m.byKind.preference} · 决定 ${m.byKind.decision} · 踩坑 ${m.byKind.pitfall} · 置顶 ${m.pinned} · 归档 ${m.archived}）`,
		`置顶核心预算：${globalPart.pinnedCharsUsed}/${config.limits.bootCoreChars} 字${globalPart.pinnedOverflow > 0 ? `（⚠️ ${globalPart.pinnedOverflow} 条置顶被挤出 CORE，建议把工作流细节请出核心区，并列清单供用户手动 unpin/精简）` : "（正常）"}`,
		`查阅权重计数（含旧记录）：${m.totalHits} | 距上次整理：${m.daysSinceDream === null ? "从未" : `${m.daysSinceDream} 天`} / ${m.writesSinceDream} 次提交`,
		"",
		"【整理原则】",
		"1. 置顶（📌）条目受系统锁死保护，AI 绝不直接改动；若核心区超额，只列精简/降级建议供用户手动放行。",
		"2. 下方「可执行整理方案」需用户确认后再执行：`clue dream --apply`（全部）或 `clue dream --apply --only 1,3`（按序号），整批只生成 1 个提交，随时 `clue undo` 一键撤回。",
		`3. 合并：讲同一件事的几条合成一条。原来的每个事实都要保留，正文不超过 ${config.limits.bodyChars} 字，装不下就少合几条。先给用户看完整草稿和原来是哪几条，确认后再执行；原条目会归档，可整体撤回。`,
		"4. 矛盾：两边说法不同时，列出各自的日期和依据请用户选，不替他选，也不合成折中说法。用户原话优先于 AI 自己总结的做法；没有用户原话的，用 `clue source <编号>` 核对是谁说的。",
		"5. 偏好变化：默认没变。至少有两次不同时候的依据才提出，并让用户选「变了」「只是例外」「这不算偏好」。只对某次任务提的要求不算依据。",
		"6. 只是题材相近的不用动，也不用逐条汇报。",
		"7. 用户看过后执行 `clue dream --mark-done`；用户决定保持原样的相关记忆用 `--leave \"12,34;56,78\"`（`memory_dream` 的 `leave`）写明，改动前不再提。",
	];

	const shownGroups = plan.relatedGroups.slice(0, 6);
	if (shownGroups.length > 0) {
		const waiting = plan.relatedGroups.length - shownGroups.length;
		const quotes = listMemoryQuotes(paths);
		out.push(
			"",
			`--- 可能讲同一件事的记忆（${shownGroups.length} 组${waiting > 0 ? `，另有 ${waiting} 组等这些处理完再运行一次查看` : ""}；只按用词相近找出，请逐组读正文判断） ---`,
			`合并用：memory_dream(action: "apply", operations: [{"type":"merge","ids":[编号],"title":"…","body":"…","asOf":"${plan.readAt}"}])，或把 {"operations":[…]} 传给 \`clue dream --apply --stdin\`。类型、范围不同或原来写了边界时，还要写 kind、scope、boundary。`,
		);
		shownGroups.forEach((group, i) => {
			out.push(`第 ${i + 1} 组：`);
			for (const id of group.ids) {
				const r = byId.get(id)!;
				const quote = quotes.get(id);
				out.push(
					`- ${r.pinned ? "📌 " : ""}#${id} [${MEMORY_KIND_LABEL[r.kind]} · ${r.scope} · ${localDay(r.updated_at)}] ${r.title}`,
					`    ${r.body}${r.boundary ? `（边界：${r.boundary}）` : ""}`,
					`    依据：${quote ? `用户原话「${quote.text}」` : [r.source, r.evidence].filter(Boolean).join("；") || "没有记录"}`,
				);
			}
		});
	}

	out.push(...formatRuleReview(plan.rules, byId));

	const grouped = new Set(shownGroups.flatMap(g => g.ids));
	const others = active.filter(
		r => r.kind !== "pitfall" && !grouped.has(r.id) && inReach(opts)(r),
	);
	if (others.length > 0) {
		out.push(
			"",
			"--- 其余偏好与决定（只有标题；看出互相矛盾或已经过时的，先展开正文再判断） ---",
			...others.map(r => `- #${r.id} [${r.scope} · ${localDay(r.updated_at)}] ${r.title}`),
		);
	}

	if (plan.quoteProblems.length > 0) {
		out.push(
			"",
			`--- 保存的用户原话与来源对话对不上（${plan.quoteProblems.length} 条；用 \`clue source <编号>\` 核对，确有出入再告诉用户） ---`,
			...plan.quoteProblems.map(
				p => `- #${p.id} ${byId.get(p.id)!.title}：${p.problem === "withdrawn" ? "这句话只出现在用户已撤回的消息里" : "对话里没有逐字相同的句子"}`,
			),
		);
	}

	if (m.corruptLines.length > 0) {
		out.push("", `⚠️ memories.jsonl 第 ${m.corruptLines.join(", ")} 行损坏，请先运行 \`clue restore\` 修复。`);
	}

	if (plan.actions.length > 0) {
		out.push("", `--- 可执行整理方案（共 ${plan.actions.length} 项；确认后执行 \`clue dream --apply [--only 序号]\`） ---`);
		const cutTitles = plan.actions.filter(a => a.type === "retitle");
		const collapse = cutTitles.length > 3;
		if (collapse) {
			const [from, to] = [cutTitles[0]!.index, cutTitles.at(-1)!.index];
			out.push(`${from}-${to}. [补全标题] ${cutTitles.length} 条旧标题在导入时被截断，按正文补全，例如「${cutTitles[0]!.title}」→「${cutTitles[0]!.toTitle}」；逐条清单见 \`clue dream --json\``);
		}
		for (const a of plan.actions) {
			if (collapse && a.type === "retitle") continue;
			if (a.type === "rescope") {
				out.push(`${a.index}. [改范围] #${a.id}「${a.title}」：${a.fromScope} → ${a.toScope}（${a.reason}）`);
			} else if (a.type === "supersede") {
				out.push(`${a.index}. [合并取代] #${a.id}「${a.title}」→ 归档并指向 #${a.supersededBy}（${a.reason}）`);
			} else if (a.type === "retitle") {
				out.push(`${a.index}. [补全标题] ${a.pinned ? "📌 " : ""}#${a.id}「${a.title}」→「${a.toTitle}」`);
			} else {
				out.push(`${a.index}. [归档] #${a.id}「${a.title}」（${a.reason}）`);
			}
		}
	} else {
		out.push("", "--- 可执行整理方案 ---", "（当前无可执行的整理建议。）");
	}

	if (globalPart.pinnedOverflow > 0) {
		const demoted = globalPart.index.filter(r => r.pinned);
		out.push(
			"",
			`--- 被挤出开场 CORE 的置顶条目 (${globalPart.pinnedOverflow} 条，建议合并或取消置顶) ---`,
			...demoted.map(r => `- 📌 #${r.id} [${MEMORY_KIND_LABEL[r.kind]} · ${r.scope}] ${r.title} — ${r.body}`),
		);
	}

	if (m.expiredItems.length > 0) {
		out.push(
			"",
			`--- 已到复核/有效期的易变条目 (${m.expiredItems.length} 条) ---`,
			...m.expiredItems.map(
				e => `- #${e.id} [${MEMORY_KIND_LABEL[e.kind]} · ${e.scope}] ${e.title}（到期：${e.expiresAt.slice(0, 10)}）`,
			),
		);
	}

	if (m.brokenLinks.length > 0) {
		out.push(
			"",
			`--- 断链与路径漂移检查 (${m.brokenLinks.length} 处，建议核对原话或修正路径) ---`,
			...m.brokenLinks.slice(0, 15).map(b => `- #${b.id}「${b.title}」[${b.kind}] ${b.target} — ${b.detail}`),
		);
	}

	if (plan.recurringProblems.length) out.push("", formatRecurringProblems(plan.recurringProblems));
	if (plan.evidenceWarnings.length) out.push("", ...plan.evidenceWarnings);

	if (m.reviewSignals.length > 0) {
		out.push(
			"",
			`--- 需人工复核的版本/实现变化与流程表述 (${m.reviewSignals.length} 条，仅供复核，不参与自动整理) ---`,
		);
		for (const s of m.reviewSignals) {
			out.push(`- [${REVIEW_SIGNAL_LABEL[s.type]}] #${s.id} [${MEMORY_KIND_LABEL[s.kind]} · ${s.scope}]「${s.title}」— ${s.reason}`);
			for (const e of s.evidence.slice(0, 4)) {
				const meta = [
					e.source,
					e.path,
					e.role,
					e.sessionId ? `${e.sessionId}#${e.seq ?? ""}` : "",
				]
					.filter(Boolean)
					.join(" ");
				out.push(`    证据（${meta}）：${e.detail}`);
			}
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

	const missingTags = active.filter(r => !r.pinned && r.tags.length === 0 && inReach(opts)(r));
	if (missingTags.length > 0) {
		out.push(
			"",
			`--- 缺少标签的条目 (${missingTags.length} 条，建议补双语同义词提升检索召回) ---`,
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
			...briefKeys.map(k => `[${k}] (${localDay(briefs[k]!.updated_at)})\n${formatProjectBrief(briefs[k]!)}`),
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

	return out.join("\n");
}
