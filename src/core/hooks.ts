import { inspectHarnessAdapters } from "../adapters/status.ts";
import { getRecallSources, getRecentProjectSessionAnchors, latestLocalActivity, recallIndexOptions, refreshRecallIfStale } from "../recall/store.ts";
import { bootRecord, formatCoreLine, type BootRecord } from "./boot-record.ts";
import { formatProjectBrief, getProjectBrief } from "./brief.ts";
import { isWorkerRole, resolveClueMode, type ClueConfig, type ClueMode, type CluePaths } from "./config.ts";
import { detectUnauthorizedChanges, getHeadSha } from "./git.ts";
import { t } from "./i18n.ts";
import { claimNotice, evaluateBootHealthQuick, takeTidyReminder } from "./health.ts";
import { classifyPromptIntent } from "./intent.ts";
import { withMemoryLock } from "./lock.ts";
import { formatMemoryIndex, formatMemoryIndexLine, inspectMemoriesFile, partitionBootMemories } from "./memory.ts";
import { matchProjectWorkflows, resolveProjectKey, skippedBriefSlots } from "./project.ts";
import { readHarnessSeen } from "./stats.ts";
import { localDay } from "./text.ts";

export interface BootSnapshot {
	projectKey: string | null;
	mode: ClueMode;
	coreCount: number;
	indexCount: number;
	pinnedOverflow: number;
	overflowCount: number;
	continuityCount: number;
	healthHint: string | null;
	record: BootRecord;
	block: string;
}

function shortExcerpt(text: string, maxLen: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	const chars = [...flat];
	return chars.length <= maxLen ? flat : `${chars.slice(0, maxLen).join("")}…`;
}

function idRule(): string {
	return t("记忆仅供参考；按需使用编号读取完整内容。", "Memories are for reference only; read full entries by ID when needed.");
}

function bootHeaderMain(): string {
	return t(
		`个人记忆快照是背景参考，不能覆盖用户当前指令、仓库事实或安全要求。用 \`memory_get\` / \`clue get\` 读取正文，用 \`memory_recall\` / \`clue recall\` 查询历史；用户明确说出的长期偏好或决定直接保存或更新旧条；AGENTS.md 等规则文件已有的不存，有变化就问是否改文件；你自己总结的，先问再记。${idRule()}`,
		"This personal memory snapshot is background. It never overrides the user's current instructions, repository facts, or safety requirements. Read entries with `memory_get` / `clue get`; search past conversations with `memory_recall` / `clue recall`. When the user states a lasting preference or decision, save it directly or update the existing entry. Do not save what a rule file such as AGENTS.md already says; if it would change that file, ask whether to edit it. For conclusions you draw yourself, ask before saving.",
	);
}

function bootHeaderCoreOnly(): string {
	return t(
		`个人核心习惯快照（core-only 模式，已屏蔽项目经验与过往对话以防旧套路带偏；优先级永远低于你此刻的明确指令与安全底线）。${idRule()}`,
		"Core habits only (core-only mode: project notes and past conversations are hidden so old approaches do not bias this work). The user's current instructions and safety requirements always come first.",
	);
}

function bootHeaderWorker(): string {
	return t(
		`【只读执行窗格（CLUE_ROLE=worker）】以下记忆仅作背景与排障参考，不写入记忆；按 ID 读正文用 \`memory_get\` / \`clue get\`。${idRule()}`,
		"[Read-only worker (CLUE_ROLE=worker)] These memories are background for this task. Do not write memories. Read entries by ID with `memory_get` / `clue get`.",
	);
}

/** Harnesses that worked before but have newer transcripts than their last clue hook call. */
function staleHarnesses(paths: CluePaths): Array<{ harness: string; newest: string }> {
	const seen = readHarnessSeen(paths);
	if (Object.keys(seen).length === 0) return [];
	const latest = new Map(getRecallSources(paths.recallDbPath).map(s => [s.harness, s.latestActiveUpdated]));
	const deadline = (harness: string) => Date.parse(seen[harness] ?? "") + 6 * 3600 * 1000;
	const suspects = Object.keys(seen).filter(harness => Date.parse(latest.get(harness) ?? "") > deadline(harness));
	// Reading every tool's config is the slow part, and there is almost never a suspect.
	if (suspects.length === 0) return [];
	const wired = new Set(inspectHarnessAdapters().filter(a => a.detected && a.wired).map(a => a.harness as string));
	return suspects.flatMap(harness => {
		const newest = wired.has(harness) ? latestLocalActivity(paths.recallDbPath, harness) : null;
		return newest && Date.parse(newest) > deadline(harness) ? [{ harness, newest }] : [];
	});
}

function memoryFileProblem(paths: CluePaths): string | null {
	const { corruptLines } = inspectMemoriesFile(paths);
	const { dirty, files } = detectUnauthorizedChanges(paths.home);
	if (corruptLines.length > 0) {
		return t(
			`⚠️ 记忆文件第 ${corruptLines.join(", ")} 行损坏，修好前新的记忆存不进去。运行 \`clue restore\` 可恢复到上次保存的内容。`,
			`⚠️ The memory file has corrupt content on line ${corruptLines.join(", ")}; new memories cannot be saved until it is fixed. Run \`clue restore\` to restore the last saved state.`,
		);
	}
	if (dirty) {
		return t(
			`⚠️ 记忆文件在 clue 之外被改过（${files.join(", ")}），处理前新的记忆存不进去。运行 \`clue restore\` 丢弃这些改动，或运行 \`clue accept "原因"\` 保留。`,
			`⚠️ Memory files were changed outside clue (${files.join(", ")}); new memories cannot be saved until this is resolved. Run \`clue restore\` to discard those changes, or \`clue accept "reason"\` to keep them.`,
		);
	}
	return null;
}

/**
 * Problems and reminders to put in front of the user, checked once per session.
 * Whatever stops clue from working shows in every session until it is fixed; reminders are rationed across all sessions.
 * Returned text counts as shown, so call this only where the user will see it.
 */
export function takeUserNotices(config: ClueConfig, paths: CluePaths, opts: { modelName?: string | null } = {}): string | null {
	const mode = resolveClueMode();
	if (isWorkerRole() || mode === "clean") return null;
	const notices: string[] = [];

	let fileProblem = memoryFileProblem(paths);
	if (fileProblem) {
		// Another session saving a memory looks the same until it commits, so look again once no save is running.
		try {
			fileProblem = withMemoryLock(paths.lockPath, () => memoryFileProblem(paths), 1000);
		} catch {
			fileProblem = null;
		}
	}
	if (fileProblem) notices.push(fileProblem);

	if (mode === "normal") {
		try {
			const now = new Date();
			const stale = staleHarnesses(paths);
			let unreported: typeof stale = [];
			const claimed = stale.length > 0 && claimNotice(paths, meta => {
				const last = meta.lastAdapterNoticeAt ?? "";
				// Only conversations since the last report: a tool that is no longer used must not be reported forever.
				unreported = stale.filter(s => Date.parse(s.newest) > (Date.parse(last) || 0));
				return unreported.length > 0 && localDay(last) !== localDay(now) ? { lastAdapterNoticeAt: now.toISOString() } : null;
			});
			if (claimed) {
				notices.push(
					t(
						`🔌 ${unreported.map(s => s.harness).join("、")} 最近的对话没有加载 clue，读不到你的记忆。请重启该工具；仍然不行就运行 \`clue doctor --adapters\` 检查。`,
						`🔌 Recent conversations in ${unreported.map(s => s.harness).join(", ")} did not load clue and cannot read your memories. Restart the tool; if that does not help, run \`clue doctor --adapters\`.`,
					),
				);
			}
		} catch (err) {
			notices.push(
				t(
					`⚠️ ${err instanceof Error ? err.message : String(err)}。记忆仍可使用，但暂时查不到以前的对话。请先保留这个文件，里面可能有已删除对话的唯一副本。`,
					`⚠️ ${err instanceof Error ? err.message : String(err)}. Memories still work, but past conversations cannot be searched right now. Keep this file for now; it may hold the only copy of deleted conversations.`,
				),
			);
		}
		// Tidying writes to the same files, so it has to wait until they are fixed.
		if (!fileProblem) {
			const tidy = takeTidyReminder(config, paths, opts);
			if (tidy) notices.push(tidy);
		}
	}
	return notices.length > 0 ? notices.join("\n\n") : null;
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
	opts: { refreshRecall?: boolean; mode?: ClueMode; modelName?: string | null; channel?: BootRecord["channel"] } = {},
): BootSnapshot {
	const mode = opts.mode ?? resolveClueMode();
	const projectKey = resolveProjectKey(cwd, config.workspaceRoots, config.projectAliases, config.worktreeSuffixes);
	const channel = opts.channel ?? "cli";
	if (mode === "clean") {
		return {
			projectKey,
			mode,
			coreCount: 0,
			indexCount: 0,
			pinnedOverflow: 0,
			overflowCount: 0,
			continuityCount: 0,
			healthHint: null,
			block: "",
			record: bootRecord("", { project: projectKey, mode, channel, revision: null }, [], []),
		};
	}

	const worker = isWorkerRole();
	if (opts.refreshRecall && mode === "normal") {
		refreshRecallIfStale(paths.recallDbPath, {
			...recallIndexOptions(config, paths),
		});
	}

	const tampering = detectUnauthorizedChanges(paths.home);
	const revision = tampering.dirty ? null : getHeadSha(paths.home) || null;
	const health = evaluateBootHealthQuick(config, paths, { modelName: opts.modelName });
	const brief = mode === "normal" ? getProjectBrief(paths.briefsPath, projectKey, { config, cwd }) : null;
	const part = partitionBootMemories(config, paths, mode === "core-only" ? null : projectKey);

	let stale: ReturnType<typeof staleHarnesses> = [];
	let continuityAnchors: ReturnType<typeof getRecentProjectSessionAnchors> = [];
	let indexError: string | null = null;
	if (mode === "normal") {
		try {
			stale = staleHarnesses(paths);
			if (projectKey) {
				continuityAnchors = getRecentProjectSessionAnchors(paths.recallDbPath, projectKey, {
					afterIso: brief?.updated_at ?? null,
					limit: 2,
					dispatchedMarkers: config.recall.dispatchedMarkers,
				});
			}
		} catch (err) {
			// Memories do not depend on the session index, so a broken index must not take them down.
			indexError = err instanceof Error ? err.message : String(err);
		}
	}

	const sections: string[] = [
		`<clue-memory project="${projectKey ?? "none"}"${mode !== "normal" ? ` mode="${mode}"` : ""}>`,
		worker ? bootHeaderWorker() : mode === "core-only" ? bootHeaderCoreOnly() : bootHeaderMain(),
	];

	const alerts: string[] = [];
	if (health.corruptLines.length > 0) {
		alerts.push(
			t(
				`⚠️ memories.jsonl 第 ${health.corruptLines.join(", ")} 行损坏（已保护禁止覆写），请运行 \`clue doctor\` 或 \`clue restore\`。`,
				`⚠️ memories.jsonl has corrupt content on line ${health.corruptLines.join(", ")} (write-protected); run \`clue doctor\` or \`clue restore\`.`,
			),
		);
	}
	if (tampering.dirty) {
		alerts.push(
			t(
				`⚠️ 记忆文件有绕过 clue 的改动（${tampering.files.join(", ")}），处理前不能写入：\`clue restore\` 丢弃，\`clue accept "<原因>"\` 保留，由用户选。`,
				`⚠️ Memory files have changes made outside clue (${tampering.files.join(", ")}); writes are blocked until resolved. Let the user choose: \`clue restore\` discards them, \`clue accept "<reason>"\` keeps them.`,
			),
		);
	}
	if (mode === "normal" && part.pinnedOverflow > 0) {
		alerts.push(
			t(
				`📌 置顶核心区超额（${part.pinnedCharsUsed}/${config.limits.bootCoreChars} 字），有 ${part.pinnedOverflow} 条置顶被降级到目录；建议把具体工作流请出核心区，或手动 \`clue unpin <id>\` 释放预算。`,
				`📌 Pinned core is over budget (${part.pinnedCharsUsed}/${config.limits.bootCoreChars} chars); ${part.pinnedOverflow} pinned ${part.pinnedOverflow === 1 ? "entry was" : "entries were"} demoted to the index. Move detailed workflows out of core, or run \`clue unpin <id>\` to free budget.`,
			),
		);
	}
	if (indexError) {
		alerts.push(
			t(
				`⚠️ ${indexError}。历史对话暂时查不到，记忆不受影响；不要删除这个文件。`,
				`⚠️ ${indexError}. Past conversations cannot be searched right now; memories are unaffected. Do not delete this file.`,
			),
		);
	}
	if (stale.length > 0) {
		alerts.push(
			t(
				`🔌 ${stale.map(s => s.harness).join(", ")} 最近有会话但 clue 未触发，建议检查 \`clue doctor --adapters\`。`,
				`🔌 ${stale.map(s => s.harness).join(", ")} has recent conversations where clue did not run; check \`clue doctor --adapters\`.`,
			),
		);
	}
	if (mode === "normal" && !worker && health.hint) alerts.push(health.hint);
	if (alerts.length > 0) sections.push(`## ALERTS\n${alerts.join("\n")}`);

	if (brief) {
		sections.push(`## BRIEF (${brief.project} · ${localDay(brief.updated_at)})\n${formatProjectBrief(brief)}`);
	}

	const core = part.core.map(m => ({ id: m.id, line: formatCoreLine(m) }));
	const index = mode === "normal" ? part.index.map(m => ({ id: m.id, line: formatMemoryIndexLine(m) })) : [];
	if (core.length) sections.push(`## CORE\n${core.map(row => row.line).join("\n")}`);

	if (index.length) {
		const idxLines = formatMemoryIndex(part.index);
		if (part.overflowCount > 0) {
			idxLines.push(
				t(
					`- …另有 ${part.overflowCount} 条较早记忆，可按需 \`memory_search\``,
					`- …${part.overflowCount} older ${part.overflowCount === 1 ? "memory" : "memories"}; use \`memory_search\` when needed`,
				),
			);
		}
		sections.push(
			t(
				`## MEMORY INDEX (需要详情时调 memory_get <id>)\n${idxLines.join("\n")}`,
				`## MEMORY INDEX (use memory_get <id> for details)\n${idxLines.join("\n")}`,
			),
		);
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
	const block = sections.join("\n\n");
	return {
		projectKey,
		mode,
		coreCount: part.core.length,
		indexCount: mode === "normal" ? part.index.length : 0,
		pinnedOverflow: part.pinnedOverflow,
		overflowCount: mode === "normal" ? part.overflowCount : 0,
		continuityCount: continuityAnchors.length,
		healthHint: mode === "normal" && !worker ? health.hint : null,
		block,
		record: bootRecord(block, { project: projectKey, mode, channel, revision }, core, index),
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
	if (isWorkerRole() || resolveClueMode() === "clean") return null;
	const intent = classifyPromptIntent(promptText);
	if (!intent.isStart && !intent.isWrapUp && !intent.isExplicitMemoryEdit && !intent.isDream) return null;

	const workflows = matchProjectWorkflows(config, cwd);
	const render = (tpl: string, hit: { file: string; dir: string }) => tpl.replaceAll("{dir}", hit.dir).replaceAll("{file}", hit.file);
	const notices: string[] = [];

	if (intent.isStart) {
		const lines = [t("【clue 开工】项目现状与记忆目录已载入。", "[clue start] Project brief and memory index loaded.")];
		for (const { wf, hit } of workflows) if (wf.startHint) lines.push(`- ${render(wf.startHint, hit)}`);
		notices.push(lines.join("\n"));
	}

	if (intent.isDream) {
		notices.push(
			t(
				[
					"【clue 记忆体检与整理】",
					"1. 运行 `memory_dream`（或 `clue dream`）查看整理方案。",
					"2. 向用户展示方案并取得确认后，使用 `memory_dream(action: \"apply\")` 或 `clue dream --apply` 执行；可用 `clue undo` 撤回。",
					"3. 用户看过方案后，无论改没改，都用 `memory_dream(action: \"mark_done\")` 或 `clue dream --mark-done` 记录，整理提醒才会停。",
				].join("\n"),
				[
					"[clue memory review]",
					"1. Run `memory_dream` (or `clue dream`) to see the tidy plan.",
					"2. Show the plan to the user and get confirmation, then apply it with `memory_dream(action: \"apply\")` or `clue dream --apply`; `clue undo` can revert it.",
					"3. After the user reviews the plan, whether applied or not, record it with `memory_dream(action: \"mark_done\")` or `clue dream --mark-done`; only then does this reminder stop.",
				].join("\n"),
			),
		);
	} else if (intent.isWrapUp) {
		const skip = skippedBriefSlots(config, cwd);
		const lines = [t("【clue 收尾】", "[clue wrap-up]")];
		let step = 1;
		for (const { wf, hit } of workflows) {
			if (wf.wrapUpHint) lines.push(`${step++}. ${render(wf.wrapUpHint, hit)}`);
		}
		const compactNote =
			ctx.sessionRef && (ctx.compactions ?? 0) > 0
				? t(
						`（本次对话压缩过 ${ctx.compactions} 次，拿不准的早期细节可查 \`clue show ${ctx.sessionRef}\`）`,
						` (this conversation was compacted ${ctx.compactions} ${ctx.compactions === 1 ? "time" : "times"}; check uncertain early details with \`clue show ${ctx.sessionRef}\`)`,
					)
				: "";
		const saveStep = step++;
		lines.push(
			`${saveStep}. ${t(
				`用户明确说过的偏好、决定和停点变化，用 \`memory_remember\`、\`memory_update\`、\`memory_forget\` 或 \`memory_brief\` 保存；你自己总结的结论先列给用户选。${compactNote}`,
				`Save preferences, decisions, and checkpoint changes the user stated explicitly with \`memory_remember\`, \`memory_update\`, \`memory_forget\`, or \`memory_brief\`. List conclusions you drew yourself first and let the user choose.${compactNote}`,
			)}`,
		);
		if (skip.length > 0) {
			lines.push(
				t(
					`   本项目现状卡的 ${skip.join(", ")} 由项目自有交班文件维护，clue 不写。`,
					`   The project's own handoff files maintain ${skip.join(", ")} of this project brief; clue does not write them.`,
				),
			);
		}
		const receiptStep = step++;
		lines.push(
			`${receiptStep}. ${t(
				"按需调用 `memory_receipt`（或 `clue receipt`）查看本轮记忆变更。",
				"Call `memory_receipt` (or `clue receipt`) when needed to see this turn's memory changes.",
			)}`,
		);
		notices.push(lines.join("\n"));
	} else if (intent.isExplicitMemoryEdit) {
		notices.push(
			t(
				[
					"【clue 记忆操作】",
					"- 记新结论 / 改旧条 / 忘掉旧条：直接调用 `memory_remember` / `memory_update` / `memory_forget`（自动提交），完成后给一句简短确认即可。",
					"- 撤回：调用 `memory_undo`（或 `clue undo`），把结果告诉用户。",
				].join("\n"),
				[
					"[clue memory edits]",
					"- Save a new conclusion / edit an entry / forget an entry: call `memory_remember` / `memory_update` / `memory_forget` directly (they auto-commit), then give a short confirmation.",
					"- Undo: call `memory_undo` (or `clue undo`) and tell the user the result.",
				].join("\n"),
			),
		);
	}

	return notices.length > 0 ? notices.join("\n\n") : null;
}

export function formatAgySessionStart(snapshot: BootSnapshot): Record<string, unknown> {
	if (!snapshot.block) return {};
	return { injectSteps: [{ systemMessage: { systemMessage: snapshot.block } }] };
}

export function formatAgyPreInvocation(notice: string | null): Record<string, unknown> {
	if (!notice) return {};
	return { injectSteps: [{ systemMessage: { systemMessage: notice } }] };
}

/** `userMessage` is shown to the user and never reaches the model (Claude Code and Codex). */
export function formatClaudeHookOutput(eventName: string, additionalContext: string | null, userMessage?: string | null): Record<string, unknown> {
	return {
		...(userMessage ? { systemMessage: userMessage } : {}),
		...(additionalContext ? { hookSpecificOutput: { hookEventName: eventName, additionalContext } } : {}),
	};
}
