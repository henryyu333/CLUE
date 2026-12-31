import { recallSessions, type RecallHit } from "../recall/store.ts";
import { resolveClueMode, type ClueConfig, type CluePaths } from "./config.ts";
import { t } from "./i18n.ts";
import { MEMORY_KIND_LABEL, listActiveMemories, partitionBootMemories } from "./memory.ts";
import { tokenizeQuery } from "./text.ts";

export interface FlashbackItem {
	key: string;
	kind: "memory" | "session";
	score: number;
	line: string;
}

export interface FlashbackResult {
	notice: string | null;
	items: FlashbackItem[];
}

/** Explicit look-back phrasing only. Bare "之前/以前" usually mean "before doing X". */
const RETROSPECTIVE_RE =
	/(?:上次|那次|当初|之前那个|之前的那个|以前那个|之前(?:踩过|聊过|说过|定过|做过|讨论过)|记得.{0,12}(?:吗|么)|原来怎么|后来怎么|怎么定的|为啥选|为什么选|last\s+time|previously|earlier\s+we|what\s+did\s+we\s+decide)/i;

/** Generic high-frequency ASCII words that should never trigger flashback on their own. */
const GENERIC_ASCII = new Set([
	"memory",
	"system",
	"config",
	"update",
	"create",
	"delete",
	"search",
	"claude",
	"codex",
	"hermes",
	"agent",
	"model",
	"prompt",
	"context",
	"project",
	"status",
	"script",
	"change",
	"review",
	"report",
	"window",
	"button",
	"screen",
	"design",
	"layout",
	"format",
]);

function truncate(text: string, maxLen: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	const chars = [...flat];
	return chars.length <= maxLen ? flat : `${chars.slice(0, maxLen).join("")}…`;
}

/**
 * Bilingual, high-precision proactive flashback (opt-in via `autoRecall: true`):
 * 1. Inspects overflow / cross-project active memories NOT already in the boot TOC,
 *    supporting BOTH technical ASCII tokens and CJK terms (requiring >= 2 distinct hits
 *    or 1 highly specific identifier with symbols/digits to avoid false positives).
 * 2. Surfaces 1 matching past conversation from `recall.db` on explicit look-back phrasing.
 */
export function buildProactiveFlashback(
	config: ClueConfig,
	paths: CluePaths,
	promptText: string,
	projectKey: string | null,
	alreadyShownKeys?: ReadonlySet<string>,
	currentConversationId?: string,
): FlashbackResult {
	if (!config.autoRecall || resolveClueMode() !== "normal") return { notice: null, items: [] };
	const cleaned = promptText.replace(/```[\s\S]*?```/g, " ").trim();
	if (!cleaned) return { notice: null, items: [] };

	const seen = alreadyShownKeys ?? new Set<string>();
	const bootVisible = partitionBootMemories(config, paths, projectKey).visibleIds;
	const allTokens = tokenizeQuery(cleaned).filter(t => t !== projectKey?.toLowerCase());

	const specificIdentTokens = allTokens.filter(
		t => /[a-z0-9_.:/-]{4,}/i.test(t) && !GENERIC_ASCII.has(t) && (/[_.:/-]|\d/.test(t) || t.length >= 8),
	);
	const cjkTokens = allTokens.filter(t => /^[\u4e00-\u9fff]{2,}$/.test(t));
	const isRetro = RETROSPECTIVE_RE.test(cleaned);

	const picked: FlashbackItem[] = [];

	// 1. Overflow / cross-project memories not already in boot TOC (ASCII + CJK bilingual matching)
	if (specificIdentTokens.length > 0 || cjkTokens.length >= 2) {
		const candidates: FlashbackItem[] = [];
		for (const m of listActiveMemories(paths)) {
			if (bootVisible.has(m.id)) continue;
			const key = `mem:${m.id}`;
			if (seen.has(key)) continue;
			const titleTags = `${m.title} ${m.tags.join(" ")} ${(m.paths ?? []).join(" ")}`.toLowerCase();
			const hay = `${titleTags} ${m.body} ${m.boundary ?? ""}`.toLowerCase();

			const identHits = specificIdentTokens.filter(t => hay.includes(t));
			const cjkHits = cjkTokens.filter(t => hay.includes(t));
			const cjkTitleHits = cjkTokens.filter(t => titleTags.includes(t));

			// Require either a specific technical identifier OR >= 2 CJK hits (at least 1 in title/tags).
			if (identHits.length === 0 && !(cjkHits.length >= 2 && cjkTitleHits.length >= 1)) continue;

			const score =
				identHits.length * 4 +
				cjkTitleHits.length * 2.5 +
				cjkHits.length * 1.2 +
				(projectKey && m.scope === projectKey ? 1.5 : 0);
			candidates.push({
				key,
				kind: "memory",
				score,
				line: `• #${m.id} [${MEMORY_KIND_LABEL[m.kind]} · ${m.scope}] ${truncate(m.title, 48)} → \`memory_get ${m.id}\``,
			});
		}
		candidates.sort((a, b) => b.score - a.score);
		picked.push(...candidates.slice(0, 2));
	}

	// 2. Explicit retrospective look-back -> surface 1 matching past conversation from recall.db
	if (picked.length < 2 && isRetro && allTokens.length >= 2) {
		let hits: RecallHit[] = [];
		try {
			hits = recallSessions(paths.recallDbPath, {
				query: allTokens.slice(0, 4).join(" "),
				project: projectKey,
				allProjects: false,
				limit: 4,
				includeNoise: false,
				dispatchedMarkers: config.recall.dispatchedMarkers,
			});
		} catch {
			// An unprompted hint must not block the user's message; an explicit recall reports a broken index.
		}
		for (const h of hits) {
			if (currentConversationId && h.sessionId.includes(currentConversationId)) continue;
			const key = `session:${h.sessionId}`;
			if (seen.has(key)) continue;
			const shortId = h.sessionId.length > 22 ? h.sessionId.slice(0, 22) : h.sessionId;
			picked.push({
				key,
				kind: "session",
				score: 3,
				line: t(
					`• [过往对话 ${shortId} | ${h.harness} | ${h.ts.slice(0, 10)}] "${truncate(h.snippet, 64)}" → \`memory_show ${shortId} --around ${h.seq}\``,
					`• [past conversation ${shortId} | ${h.harness} | ${h.ts.slice(0, 10)}] "${truncate(h.snippet, 64)}" → \`memory_show ${shortId} --around ${h.seq}\``,
				),
			});
			break;
		}
	}

	if (picked.length === 0) return { notice: null, items: [] };
	return {
		notice: [t("【clue 记忆闪回（仅供参考）】", "[clue memory flashback (for reference only)]"), ...picked.map(x => x.line)].join("\n"),
		items: picked,
	};
}
