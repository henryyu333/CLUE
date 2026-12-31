import { existsSync, readFileSync } from "node:fs";
import { isWorkerRole, type BriefSlot, type ClueConfig, type CluePaths, type InvokerInfo } from "./config.ts";
import { commitMemoryGitStrict, detectUnauthorizedChanges, resetMemoryGitIndex } from "./git.ts";
import { t } from "./i18n.ts";
import { atomicWriteFileSync, withMemoryLock } from "./lock.ts";
import { charCount, cleanLine, normalizeScope } from "./text.ts";
import { skippedBriefSlots } from "./project.ts";
import { scanMemoryContent } from "./security.ts";

/**
 * Slim 2-slot project status card (`briefs.json`, git-tracked):
 * just `goal` (what we're building) and `checkpoint` (where we left off).
 */
export interface ProjectBrief {
	project: string;
	goal: string;
	checkpoint: string;
	updated_at: string;
}

export type BriefStore = Record<string, ProjectBrief>;

export interface BriefUpdateInput {
	project?: string;
	goal?: string;
	checkpoint?: string;
	clear?: boolean;
}

export interface BriefWriteResult {
	ok: boolean;
	message: string;
	brief?: ProjectBrief | null;
	commit?: string | null;
}

const SLOT_LABELS: Record<BriefSlot, string> = {
	get goal() { return t("目标", "Goal"); },
	get checkpoint() { return t("停点", "Checkpoint"); },
};

export function readBriefStore(briefsPath: string): BriefStore {
	if (!existsSync(briefsPath)) return {};
	try {
		const raw = JSON.parse(readFileSync(briefsPath, "utf8")) as unknown;
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
		return raw as BriefStore;
	} catch {
		return {};
	}
}

export function getProjectBrief(
	briefsPath: string,
	projectKey: string | null,
	workspace?: { config: ClueConfig; cwd: string },
): ProjectBrief | null {
	if (!projectKey) return null;
	const store = readBriefStore(briefsPath);
	const brief = store[normalizeScope(projectKey, "")] ?? null;
	if (!brief || !workspace) return brief;
	// Filter only this read; removing the workflow marker restores the stored fields.
	for (const slot of skippedBriefSlots(workspace.config, workspace.cwd)) brief[slot] = "";
	return brief.goal || brief.checkpoint ? brief : null;
}

export function formatProjectBrief(brief: ProjectBrief): string {
	const lines: string[] = [];
	if (brief.goal) lines.push(t(`- 目标：${brief.goal}`, `- Goal: ${brief.goal}`));
	if (brief.checkpoint) lines.push(t(`- 停点：${brief.checkpoint}`, `- Checkpoint: ${brief.checkpoint}`));
	return lines.join("\n");
}

function briefCharCount(b: ProjectBrief): number {
	return charCount([b.goal, b.checkpoint].filter(Boolean).join(""));
}

export function writeBriefStore(paths: CluePaths, store: BriefStore, readOnly: boolean): void {
	const sorted: BriefStore = {};
	for (const key of Object.keys(store).sort()) sorted[key] = store[key]!;
	atomicWriteFileSync(paths.briefsPath, `${JSON.stringify(sorted, null, 2)}\n`, { readOnly });
}

export function updateProjectBrief(
	config: ClueConfig,
	paths: CluePaths,
	input: BriefUpdateInput,
	ctx: { defaultProject: string | null; skipSlots?: readonly BriefSlot[]; invoker: InvokerInfo },
): BriefWriteResult {
	if (isWorkerRole()) {
		return {
			ok: false,
			message: t(
				"当前是只读执行窗格（CLUE_ROLE=worker），不能修改项目现状卡。",
				"Read-only worker (CLUE_ROLE=worker) cannot modify the project brief.",
			),
		};
	}

	const proj = normalizeScope(input.project ?? ctx.defaultProject ?? "", "");
	if (!proj || proj === "global") {
		return {
			ok: false,
			message: t(
				"更新项目现状卡必须指定具体项目名（或在项目目录内执行）。",
				"Updating a project brief requires a concrete project name (or run inside the project directory).",
			),
		};
	}

	return withMemoryLock(paths.lockPath, () => {
		const tampering = detectUnauthorizedChanges(paths.home);
		if (tampering.dirty) {
			return {
				ok: false,
				message: t(
					`记忆文件有绕过 clue 的改动（${tampering.files.join(", ")}），先运行 \`clue restore\` 或 \`clue accept\`。`,
					`Memory files have changes made outside clue (${tampering.files.join(", ")}); run \`clue restore\` or \`clue accept\` first.`,
				),
			};
		}

		const prevRaw = existsSync(paths.briefsPath) ? readFileSync(paths.briefsPath, "utf8") : "{}\n";
		let store: BriefStore;
		try {
			const parsed = JSON.parse(prevRaw) as unknown;
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
				return {
					ok: false,
					message: t("briefs.json 格式损坏，已拒绝写入；请先运行 `clue restore`。", "briefs.json has an invalid shape; writing was refused. Run `clue restore` first."),
				};
			}
			store = parsed as BriefStore;
		} catch {
			return {
				ok: false,
				message: t("briefs.json JSON 解析失败，已拒绝写入；请先运行 `clue restore`。", "Could not parse briefs.json; writing was refused. Run `clue restore` first."),
			};
		}

		const prev = store[proj] ?? null;

		if (input.clear) {
			if (!prev) return { ok: false, brief: null, message: t(`项目 [${proj}] 本就没有现状卡。`, `Project [${proj}] has no project brief.`) };
			delete store[proj];
			writeBriefStore(paths, store, config.readOnlyGuard);
			const res = commitMemoryGitStrict(
				paths.home,
				t(`memory: 清空 [${proj}] 项目现状卡`, `memory: clear [${proj}] project brief`),
				[],
				{
					"Clue-Action": "brief",
					"Clue-Scope": proj,
					"Clue-Title": t(`清空 ${proj} 现状卡`, `Clear ${proj} project brief`),
					"Clue-Harness": ctx.invoker.harness,
					"Clue-Session": ctx.invoker.session,
				},
				[".gitignore", "briefs.json"],
			);
			if (!res.ok) {
				atomicWriteFileSync(paths.briefsPath, prevRaw, { readOnly: config.readOnlyGuard });
				resetMemoryGitIndex(paths.home, ["briefs.json"]);
				return {
					ok: false,
					message: t(
						`Git 提交失败，已自动回滚现状卡（${res.error ?? t("请检查 git 状态", "check git status")}）。`,
						`Git commit failed; the project brief was rolled back (${res.error ?? t("请检查 git 状态", "check git status")}).`,
					),
				};
			}
			return {
				ok: true,
				brief: null,
				commit: res.sha,
				message: t(
					`已清空 [${proj}] 项目现状卡${res.sha ? ` (${res.sha})` : ""}`,
					`Cleared [${proj}] project brief${res.sha ? ` (${res.sha})` : ""}`,
				),
			};
		}

		const skipSlots = ctx.skipSlots ?? [];
		const next: ProjectBrief = {
			project: proj,
			goal: prev?.goal ?? "",
			checkpoint: prev?.checkpoint ?? "",
			updated_at: new Date().toISOString(),
		};

		const diffs: string[] = [];
		for (const slot of ["goal", "checkpoint"] as const) {
			if (input[slot] === undefined) continue;
			const cleaned = cleanLine(input[slot]!);
			if (skipSlots.includes(slot) && cleaned) {
				return {
					ok: false,
					message: t(
						`项目 [${proj}] 的「${SLOT_LABELS[slot]}」由项目自带交班文件维护，clue 不写这一格（传空字符串可清空旧值）。`,
						`The "${SLOT_LABELS[slot]}" field for [${proj}] is maintained by the project's handoff file, so clue does not write it (pass an empty string to clear the old value).`,
					),
				};
			}
			const sec = scanMemoryContent(cleaned);
			if (!sec.ok) {
				return {
					ok: false,
					message: t(
						`安全安检拦截（${slot} / ${sec.rule}）：${sec.reason}`,
						`Blocked by the safety check (${slot} / ${sec.rule}): ${sec.reason}`,
					),
				};
			}
			if (cleaned !== next[slot]) {
				next[slot] = cleaned;
				diffs.push(
					t(
						`${SLOT_LABELS[slot]}：${cleaned || "(已清空)"}`,
						`${SLOT_LABELS[slot]}: ${cleaned || "(cleared)"}`,
					),
				);
			}
		}

		if (!next.goal && !next.checkpoint) {
			return { ok: false, message: t("项目现状卡至少填写 goal 或 checkpoint 之一。", "A project brief needs at least goal or checkpoint.") };
		}
		const total = briefCharCount(next);
		if (total > config.limits.briefChars) {
			return {
				ok: false,
				message: t(
					`项目 [${proj}] 现状卡超出上限（${total}/${config.limits.briefChars} 字），请精简到 2 句以内。`,
					`Project [${proj}] brief is over the limit (${total}/${config.limits.briefChars} characters). Keep it to two sentences or fewer.`,
				),
			};
		}
		if (diffs.length === 0 && prev) {
			return { ok: false, brief: prev, message: t(`项目 [${proj}] 现状卡无实质变动。`, `Project [${proj}] brief has no substantive changes.`) };
		}

		store[proj] = next;
		writeBriefStore(paths, store, config.readOnlyGuard);
		const summary = next.checkpoint || next.goal;
		const res = commitMemoryGitStrict(
			paths.home,
			t(`memory: 刷新 [${proj}] 项目现状`, `memory: refresh [${proj}] project brief`),
			diffs,
			{
				"Clue-Action": "brief",
				"Clue-Scope": proj,
				"Clue-Title": t(`${proj} 现状更新`, `${proj} project brief update`),
				"Clue-Detail": summary.slice(0, 96),
				"Clue-Harness": ctx.invoker.harness,
				"Clue-Session": ctx.invoker.session,
			},
			[".gitignore", "briefs.json"],
		);
		if (!res.ok) {
			atomicWriteFileSync(paths.briefsPath, prevRaw, { readOnly: config.readOnlyGuard });
			resetMemoryGitIndex(paths.home, ["briefs.json"]);
			return {
				ok: false,
				message: t(
					`Git 提交失败，已自动回滚现状卡（${res.error ?? t("请检查 git 状态", "check git status")}）。`,
					`Git commit failed; the project brief was rolled back (${res.error ?? t("请检查 git 状态", "check git status")}).`,
				),
			};
		}
		return {
			ok: true,
			brief: next,
			commit: res.sha,
			message: t(
				`已更新 [${proj}] 项目现状卡 (${total}/${config.limits.briefChars} 字)${res.sha ? ` (${res.sha})` : ""}`,
				`Updated [${proj}] project brief (${total}/${config.limits.briefChars} characters)${res.sha ? ` (${res.sha})` : ""}`,
			),
		};
	});
}
