import type { ProjectBrief } from "./brief.ts";
import { getProjectBrief } from "./brief.ts";
import type { CluePaths } from "./config.ts";
import { queryMemoryCommits, type ParsedMemoryCommit } from "./git.ts";
import { readMemories, summarizeMemoryCounts, type MemoryKind } from "./memory.ts";

export type ReceiptAction =
	| "added"
	| "updated"
	| "archived"
	| "restored"
	| "pinned"
	| "unpinned"
	| "brief"
	| "dream-apply"
	| "unpack";

export interface ReceiptChange {
	action: ReceiptAction;
	id?: number;
	kind?: MemoryKind;
	scope: string;
	title: string;
	detail?: string;
	commit: string;
	date: string;
}

export interface ReceiptData {
	schemaVersion: 2;
	generatedAt: string;
	project: string | null;
	session: string;
	changes: ReceiptChange[];
	stats: {
		totalActive: number;
		byKind: Record<MemoryKind, number>;
		pinned: number;
		archived: number;
	};
	brief: ProjectBrief | null;
}

const VALID_ACTIONS = new Set<string>([
	"added",
	"updated",
	"archived",
	"restored",
	"pinned",
	"unpinned",
	"brief",
	"dream-apply",
	"unpack",
]);

function parseDurationMs(raw?: string): number {
	if (!raw?.trim()) return 2 * 3600 * 1000;
	const m = raw.trim().match(/^(\d+)\s*([mhd])$/i);
	if (!m) return 2 * 3600 * 1000;
	const n = Number(m[1]);
	const unit = m[2]!.toLowerCase();
	if (unit === "m") return n * 60 * 1000;
	if (unit === "h") return n * 3600 * 1000;
	return n * 24 * 3600 * 1000;
}

function toReceiptChange(c: ParsedMemoryCommit): ReceiptChange | null {
	if (!VALID_ACTIONS.has(c.action)) return null;
	const kind =
		c.kind === "preference" || c.kind === "decision" || c.kind === "pitfall" ? (c.kind as MemoryKind) : undefined;
	return {
		action: c.action as ReceiptAction,
		id: c.id,
		kind,
		scope: c.scope,
		title: c.title,
		detail: c.detail,
		commit: c.shortSha,
		date: c.date,
	};
}

/**
 * Build structured receipt data (`schemaVersion: 2`) for the current session (or window).
 * Serves both plain-text CLI/chat receipts and external GUI clients reading `--json`.
 */
export function buildReceiptData(
	paths: CluePaths,
	opts: { project: string | null; session?: string; sinceSha?: string; since?: string } = { project: null },
): ReceiptData {
	const session = opts.session?.trim() ?? "";
	const commits = session
		? queryMemoryCommits(paths.home, { session, excludeReverted: true, limit: 0 })
		: opts.sinceSha
			? queryMemoryCommits(paths.home, { sinceSha: opts.sinceSha, excludeReverted: true })
			: queryMemoryCommits(paths.home, {
					sinceIso: new Date(Date.now() - parseDurationMs(opts.since)).toISOString(),
					excludeReverted: true,
				});

	const changes = commits.map(toReceiptChange).filter((x): x is ReceiptChange => x !== null);
	const all = readMemories(paths);
	return {
		schemaVersion: 2,
		generatedAt: new Date().toISOString(),
		project: opts.project,
		session,
		changes,
		stats: summarizeMemoryCounts(all),
		brief: getProjectBrief(paths.briefsPath, opts.project),
	};
}

/**
 * Render an ultra-clean, human-first wrap-up summary (0 images, 0 tables, 0 ID/badge/stats noise).
 */
export function renderReceiptText(data: ReceiptData): string {
	const memChanges = data.changes.filter(c => c.action !== "brief");
	const briefChanges = data.changes.filter(c => c.action === "brief");

	if (memChanges.length === 0 && briefChanges.length === 0) {
		return "本次无新增记忆。";
	}

	const blocks: string[] = [];

	if (memChanges.length > 0) {
		const undoHint = memChanges.length === 1 ? "不想要的直接说「撤回」即可" : "不想要的直接说「删第 N 条」或「全撤」";
		const header = `本次记住 ${memChanges.length} 条（${undoHint}）：`;
		const bullets = memChanges.map(ch => {
			const prefix =
				ch.action === "updated"
					? "更新 · "
					: ch.action === "archived"
						? "忘掉 · "
						: ch.action === "restored"
							? "恢复 · "
							: ch.action === "pinned"
								? "置顶 · "
								: ch.action === "unpinned"
									? "取消置顶 · "
									: ch.action === "dream-apply"
										? "整理 · "
										: ch.action === "unpack"
											? "导入 · "
											: "";
			const detail = ch.detail && ch.detail !== ch.title ? `：${ch.detail}` : "";
			return `- **${prefix}${ch.title}**${detail}`;
		});
		blocks.push([header, ...bullets].join("\n"));
	}

	if (briefChanges.length > 0) {
		const lastBrief = briefChanges[briefChanges.length - 1]!;
		const proj = data.brief?.project || lastBrief.scope || data.project || "";
		const summary = data.brief?.checkpoint || data.brief?.goal || lastBrief.detail || lastBrief.title;
		blocks.push(proj ? `${proj} 进度已更新：${summary}` : `项目进度已更新：${summary}`);
	}

	return blocks.join("\n\n");
}
