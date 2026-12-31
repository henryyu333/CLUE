import type { ClueConfig, CluePaths } from "../core/config.ts";
import { t } from "../core/i18n.ts";
import { commitHistoryReport, errorHistoryReport, fileHistoryReport } from "./evidence.ts";
import { indexRecallSessions, recallIndexOptions } from "./indexer.ts";
import type { RecallHarness } from "./parsers.ts";
import {
	formatRecallHit,
	isSessionSourceStale,
	recallSessions,
	showSessionWindow,
	type RecallOptions,
	type ShowOptions,
	type ShowResult,
} from "./search.ts";

export interface RecallRequest {
	query?: string;
	/** Look up sessions that modified this file instead of searching text. */
	file?: string;
	/** Look up the session behind this Git commit instead of searching text. */
	commit?: string;
	errorHistory?: boolean;
	cwd: string;
	project: string | null;
	allProjects?: boolean;
	harness?: RecallHarness;
	since?: string;
	until?: string;
	limit?: number;
	includeNoise?: boolean;
	currentPrompt?: RecallOptions["currentPrompt"];
	currentSession?: string;
}

/** Refresh the index and answer one `memory_recall` call. Shared by the MCP server and the native extensions. */
export function answerRecall(config: ClueConfig, paths: CluePaths, req: RecallRequest): { ok: boolean; text: string } {
	const query = req.query?.trim() ?? "";
	const file = req.file?.trim() ?? "";
	const commit = req.commit?.trim() ?? "";
	const chosen = [query, file, commit].filter(Boolean).length;
	if (chosen === 0) {
		return { ok: false, text: t("memory_recall 需要 query、file 或 commit。", "memory_recall needs query, file, or commit.") };
	}
	if (chosen > 1) {
		return {
			ok: false,
			text: t(
				"query、file 与 commit 只能传一个：file 查哪些会话改过该文件，commit 查哪个会话做了该提交，query 搜索对话原文。",
				"Pass only one of query, file, or commit: file finds sessions that modified a file, commit finds the session behind a commit, and query searches conversation text.",
			),
		};
	}

	const summary = indexRecallSessions(paths.recallDbPath, { ...recallIndexOptions(config, paths), harness: req.harness });
	const limit = Math.max(1, Math.min(30, Math.floor(req.limit ?? 8)));
	const { project, allProjects, harness, since, until, includeNoise, currentSession } = req;
	const { dispatchedMarkers } = config.recall;
	const scope = { project, allProjects, harness, since, until, includeNoise, limit };
	const finish = (text: string) => ({ ok: true, text: [text, ...summary.warnings.map(w => `⚠️ ${w}`)].join("\n") });

	if (file) return finish(fileHistoryReport(paths.recallDbPath, file, req.cwd, { ...scope, dispatchedMarkers, currentSession }, false));
	if (commit) return finish(commitHistoryReport(paths.recallDbPath, commit, req.cwd, { ...scope, dispatchedMarkers, currentSession }, false));
	if (req.errorHistory) return finish(errorHistoryReport(paths.recallDbPath, query, scope, false));
	const hits = recallSessions(paths.recallDbPath, {
		...scope,
		query,
		currentPrompt: req.currentPrompt,
		currentSession,
		dispatchedMarkers,
		synonyms: config.synonyms,
	});
	if (hits.length === 0) {
		const hint =
			project && !allProjects
				? t(
						"（当前默认仅检索本项目与全局对话；如需跨项目请传 allProjects: true）",
						" (currently searches only this project and global conversations; pass allProjects: true to search across projects)",
					)
				: "";
		return finish(t(`未检索到匹配 "${query}" 的历史原话。${hint}`, `No conversation text matches "${query}".${hint}`));
	}
	const count = hits.length;
	return finish(
		t(
			`命中 ${count} 条历史原话（可用 memory_show 展开）：\n\n${hits.map(formatRecallHit).join("\n\n")}`,
			`Found ${count} matching ${count === 1 ? "message" : "messages"} (expand with memory_show):\n\n${hits.map(formatRecallHit).join("\n\n")}`,
		),
	);
}

/** Show a session, refreshing the index first only when the session is unknown or its log has grown. */
export function showCurrentSession(config: ClueConfig, paths: CluePaths, opts: ShowOptions): ShowResult {
	const shown = showSessionWindow(paths.recallDbPath, opts);
	const indexOptions = recallIndexOptions(config, paths);
	if (shown.ok) {
		if (!shown.session || !isSessionSourceStale(paths.recallDbPath, shown.session)) return shown;
		indexRecallSessions(paths.recallDbPath, { ...indexOptions, harness: String(shown.session.harness) });
	} else {
		if (shown.code === "other_project") return shown;
		indexRecallSessions(paths.recallDbPath, indexOptions);
	}
	return showSessionWindow(paths.recallDbPath, opts);
}
