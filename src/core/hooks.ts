import { inspectHarnessAdapters } from "../adapters/install.ts";
import { getRecallSources, getRecentProjectSessionAnchors, refreshRecallIfStale } from "../recall/store.ts";
import { formatProjectBrief, getProjectBrief } from "./brief.ts";
import { isWorkerRole, type ClueConfig, type CluePaths } from "./config.ts";
import { detectUnauthorizedChanges } from "./git.ts";
import { evaluateBootHealthQuick } from "./health.ts";
import { classifyPromptIntent } from "./intent.ts";
import { formatMemoryIndexLine, partitionBootMemories } from "./memory.ts";
import { matchProjectWorkflows, resolveProjectKey, skippedBriefSlots } from "./project.ts";
import { readHarnessSeen } from "./stats.ts";

export interface BootSnapshot {
	projectKey: string | null;
	coreCount: number;
	indexCount: number;
	pinnedOverflow: number;
	overflowCount: number;
	continuityCount: number;
	healthHint: string | null;
	block: string;
}

function shortExcerpt(text: string, maxLen: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	const chars = [...flat];
	return chars.length <= maxLen ? flat : `${chars.slice(0, maxLen).join("")}…`;
}

const ID_RULE =
	"记忆编号（如 #12）只用于调用记忆工具；对用户说话时不要用编号指代记忆（用户看不到编号对应的内容），直接用一句话写出那条记忆说了什么。";

const BOOT_HEADER_MAIN = `个人记忆快照（只读背景参考，优先级永远低于你此刻的明确指令、仓库实况与安全确认底线；遵守每条记忆的适用边界，不把局部偏好泛化到高风险操作）。按 ID 读正文：\`memory_get\` / \`clue get\`；查过往原话：\`memory_recall\` / \`clue recall\`；值得长期记住的新结论直接顺手用 \`memory_remember\` / \`memory_update\` / \`memory_forget\` / \`memory_brief\` 写入（自动提交、随时可撤回）。${ID_RULE}`;

const BOOT_HEADER_WORKER = `【只读执行窗格（CLUE_ROLE=worker）】以下记忆仅作背景与排障参考，不写入记忆；按 ID 读正文用 \`memory_get\` / \`clue get\`。${ID_RULE}`;

/** Harnesses that worked before but have newer transcripts than their last clue hook call. */
function staleHarnesses(paths: CluePaths): string[] {
	const seen = readHarnessSeen(paths);
	if (Object.keys(seen).length === 0) return [];
	const latest = new Map(getRecallSources(paths.recallDbPath).map(s => [s.harness, s.latestActiveUpdated]));
	const wired = new Set(inspectHarnessAdapters().filter(a => a.detected && a.hookWired).map(a => a.harness as string));
	const out: string[] = [];
	for (const [harness, lastSeen] of Object.entries(seen)) {
		const newest = latest.get(harness);
		if (!wired.has(harness) || !newest) continue;
		if (Date.parse(newest) - Date.parse(lastSeen) > 6 * 3600 * 1000) out.push(harness);
	}
	return out;
}

/**
 * Fast, deterministic session-start snapshot (<50ms):
 * - Does NOT synchronously crawl transcripts unless `opts.refreshRecall` is explicitly true.
 * - Uses O(N) quick health check instead of O(N^2) duplicate scans.
 * - Surfaces pinned budget overflow & file corruption explicitly (no silent demotion).
 */
export function buildBootSnapshot(
	config: ClueConfig,
	paths: CluePaths,
	cwd: string,
	opts: { refreshRecall?: boolean } = {},
): BootSnapshot {
	const worker = isWorkerRole();
	const projectKey = resolveProjectKey(cwd, config.workspaceRoots, config.projectAliases, config.worktreeSuffixes);
	if (opts.refreshRecall) {
		refreshRecallIfStale(paths.recallDbPath, {
			lockPath: paths.recallLockPath,
			worktreeSuffixes: config.worktreeSuffixes,
			workspaceRoots: config.workspaceRoots,
			projectAliases: config.projectAliases,
		});
	}

	const tampering = detectUnauthorizedChanges(paths.home);
	const stale = staleHarnesses(paths);
	const health = evaluateBootHealthQuick(config, paths);
	const brief = getProjectBrief(paths.briefsPath, projectKey);
	const part = partitionBootMemories(config, paths, projectKey);

	const continuityAnchors = projectKey
		? getRecentProjectSessionAnchors(paths.recallDbPath, projectKey, { afterIso: brief?.updated_at ?? null, limit: 2 })
		: [];

	const sections: string[] = [
		`<clue-memory project="${projectKey ?? "none"}">`,
		worker ? BOOT_HEADER_WORKER : BOOT_HEADER_MAIN,
	];

	const alerts: string[] = [];
	if (health.corruptLines.length > 0) {
		alerts.push(
			`⚠️ memories.jsonl 第 ${health.corruptLines.join(", ")} 行损坏（已保护禁止覆写），请运行 \`clue doctor\` 或 \`clue restore\`。`,
		);
	}
	if (tampering.dirty) {
		alerts.push(
			`⚠️ 记忆文件有绕过 clue 的改动（${tampering.files.join(", ")}），请提醒用户运行 \`clue restore\` 或 \`clue accept "<原因>"\`。`,
		);
	}
	if (part.pinnedOverflow > 0) {
		alerts.push(
			`📌 置顶核心区超额（${part.pinnedCharsUsed}/${config.limits.bootCoreChars} 字），有 ${part.pinnedOverflow} 条置顶被降级到目录；建议精简或用 \`clue unpin <id>\` 释放预算。`,
		);
	}
	if (stale.length > 0) {
		alerts.push(`🔌 ${stale.join(", ")} 最近有会话但 clue 未触发，建议检查 \`clue doctor --adapters\`。`);
	}
	if (health.hint) alerts.push(health.hint);
	if (alerts.length > 0) sections.push(`## ALERTS\n${alerts.join("\n")}`);

	if (brief) {
		sections.push(`## BRIEF (${brief.project} · ${brief.updated_at.slice(0, 10)})\n${formatProjectBrief(brief)}`);
	}

	if (part.core.length > 0) {
		const coreLines = part.core.map(m => {
			const boundaryPart = m.boundary ? `（适用：${m.boundary}）` : "";
			return `- [#${m.id}] ${m.body}${boundaryPart}`;
		});
		sections.push(`## CORE\n${coreLines.join("\n")}`);
	}

	if (part.index.length > 0) {
		const idxLines = part.index.map(formatMemoryIndexLine);
		if (part.overflowCount > 0) {
			idxLines.push(`- …另有 ${part.overflowCount} 条较早记忆，可按需 \`memory_search\``);
		}
		sections.push(`## MEMORY INDEX (需要详情时调 memory_get <id>)\n${idxLines.join("\n")}`);
	}

	if (continuityAnchors.length > 0) {
		const anchorLines = continuityAnchors.map(a => {
			const shortId = a.id.length > 22 ? a.id.slice(0, 22) : a.id;
			const tail = a.lastUserMsg && a.lastUserMsg !== a.firstUserMsg ? ` → 「${shortExcerpt(a.lastUserMsg, 48)}」` : "";
			return `- [${a.updatedAt.slice(5, 16).replace("T", " ")} | ${a.harness} | ${shortId}] 「${shortExcerpt(a.firstUserMsg, 56)}」${tail}`;
		});
		sections.push(`## RECENT SESSIONS\n${anchorLines.join("\n")}`);
	}

	sections.push("</clue-memory>");
	return {
		projectKey,
		coreCount: part.core.length,
		indexCount: part.index.length,
		pinnedOverflow: part.pinnedOverflow,
		overflowCount: part.overflowCount,
		continuityCount: continuityAnchors.length,
		healthHint: health.hint,
		block: sections.join("\n\n"),
	};
}

export interface TurnContext {
	compactions?: number;
	sessionRef?: string;
}

export function buildTurnNotice(
	config: ClueConfig,
	_paths: CluePaths,
	promptText: string,
	cwd: string,
	ctx: TurnContext = {},
): string | null {
	if (isWorkerRole()) return null;
	const intent = classifyPromptIntent(promptText);
	if (!intent.isStart && !intent.isWrapUp && !intent.isExplicitMemoryEdit && !intent.isDream) return null;

	const workflows = matchProjectWorkflows(config, cwd);
	const render = (tpl: string, hit: { file: string; dir: string }) => tpl.replaceAll("{dir}", hit.dir).replaceAll("{file}", hit.file);
	const notices: string[] = [];

	if (intent.isStart) {
		const lines = ["【clue 开工】项目现状与记忆目录已载入。"];
		for (const { wf, hit } of workflows) if (wf.startHint) lines.push(`- ${render(wf.startHint, hit)}`);
		notices.push(lines.join("\n"));
	}

	if (intent.isDream) {
		notices.push(
			[
				"【clue 记忆体检与整理】",
				"1. 先运行 `memory_dream`（或 `clue dream`）拿编号整理方案（重复取代 / 疑似标错范围的全局条目 / 长期未命中冷条目）和近期未复盘对话。",
				"2. 先把方案列给用户确认，用户说「照做 / 执行第 N 项」后再用 `memory_dream(action: \"apply\")` 或 `clue dream --apply [--only ...]` 一次性提交（支持 `clue undo` 一键撤回）；如用户要求复盘未复盘对话，按需 `memory_show` 读原文后补记。",
			].join("\n"),
		);
	} else if (intent.isWrapUp) {
		const skip = skippedBriefSlots(config, cwd);
		const lines = ["【clue 收尾】"];
		let step = 1;
		for (const { wf, hit } of workflows) {
			if (wf.wrapUpHint) lines.push(`${step++}. ${render(wf.wrapUpHint, hit)}`);
		}
		const compactNote =
			ctx.sessionRef && (ctx.compactions ?? 0) > 0
				? `（本次对话压缩过 ${ctx.compactions} 次，拿不准的早期细节可查 \`clue show ${ctx.sessionRef}\`）`
				: "";
		lines.push(
			`${step++}. 若本次对话有值得长期记住的新结论（偏好 / 关键决定 / 踩坑根因）或项目停点变化，直接调用 \`memory_remember\` / \`memory_update\` / \`memory_forget\` / \`memory_brief\` 写入（宁缺毋滥，通常 0~3 条，易泛化偏好请注明适用边界 \`boundary\`，关键结论可附原文指针 \`evidence\`）。${compactNote}`,
		);
		if (skip.length > 0) {
			lines.push(`   本项目现状卡的 ${skip.join(", ")} 由项目自有交班文件维护，clue 不写。`);
		}
		lines.push(
			`${step++}. 调用 \`memory_receipt\`（或 \`clue receipt\`）拿本轮变动，用 3~5 行自然大白话告诉用户刚记住了哪几条（每条「**短标题**：一句人话」，不贴表格、不列编号和类型标签墙、不报库里总条数、不堆代码词）；结尾顺带一句「不想要的直接说删第 N 条或全撤」。若本次无新增，一句「本次无新增记忆」带过即可。`,
		);
		notices.push(lines.join("\n"));
	} else if (intent.isExplicitMemoryEdit) {
		notices.push(
			[
				"【clue 记忆操作】",
				"- 记新结论 / 改旧条 / 忘掉旧条：直接调用 `memory_remember` / `memory_update` / `memory_forget`（自动提交），完成后给一句简短确认即可。",
				"- 撤回：调用 `memory_undo`（或 `clue undo`），把结果告诉用户。",
			].join("\n"),
		);
	}

	return notices.length > 0 ? notices.join("\n\n") : null;
}

export function formatAgySessionStart(snapshot: BootSnapshot): Record<string, unknown> {
	return { injectSteps: [{ systemMessage: { systemMessage: snapshot.block } }] };
}

export function formatAgyPreInvocation(notice: string | null): Record<string, unknown> {
	if (!notice) return {};
	return { injectSteps: [{ systemMessage: { systemMessage: notice } }] };
}

export function formatClaudeHookOutput(eventName: string, additionalContext: string | null): Record<string, unknown> {
	if (!additionalContext) return {};
	return { hookSpecificOutput: { hookEventName: eventName, additionalContext } };
}
