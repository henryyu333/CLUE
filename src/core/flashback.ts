import { recallSessions } from "../recall/store.ts";
import type { ClueConfig, CluePaths } from "./config.ts";
import { MEMORY_KIND_LABEL, listActiveMemories, partitionBootMemories, tokenizeQuery } from "./memory.ts";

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

function truncate(text: string, maxLen: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	const chars = [...flat];
	return chars.length <= maxLen ? flat : `${chars.slice(0, maxLen).join("")}…`;
}

/**
 * Slim, zero-noise proactive flashback:
 * Because v0.9 already exposes up to 40 active titles in the boot TOC, flashback ONLY checks:
 * 1. Overflow / cross-project active memories NOT already visible in the boot TOC (requiring high-specificity tokens).
 * 2. Verbatim past sessions in `recall.db` when the user explicitly asks to look back ("上次那个…").
 */
export function buildProactiveFlashback(
	config: ClueConfig,
	paths: CluePaths,
	promptText: string,
	projectKey: string | null,
	alreadyShownKeys?: ReadonlySet<string>,
	currentConversationId?: string,
): FlashbackResult {
	if (!config.autoRecall) return { notice: null, items: [] };
	const cleaned = promptText.replace(/```[\s\S]*?```/g, " ").trim();
	if (!cleaned) return { notice: null, items: [] };

	const seen = alreadyShownKeys ?? new Set<string>();
	const bootVisible = partitionBootMemories(config, paths, projectKey).visibleIds;
	const tokens = tokenizeQuery(cleaned).filter(t => t.length >= 3 && t !== projectKey?.toLowerCase());
	const strongTokens = tokens.filter(t => /[a-z0-9_.:/-]{4,}/i.test(t) && (/[_.:/-]|\d/.test(t) || t.length >= 6));
	const isRetro = RETROSPECTIVE_RE.test(cleaned);

	const picked: FlashbackItem[] = [];

	// 1. Only inspect memories NOT already in the boot TOC, and only when strong specific tokens appear.
	if (strongTokens.length > 0) {
		const candidates: FlashbackItem[] = [];
		for (const m of listActiveMemories(paths)) {
			if (bootVisible.has(m.id)) continue;
			const key = `mem:${m.id}`;
			if (seen.has(key)) continue;
			const hay = `${m.title} ${m.tags.join(" ")} ${m.body}`.toLowerCase();
			const matched = strongTokens.filter(t => hay.includes(t));
			if (matched.length === 0) continue;
			const score = matched.length * 3 + (projectKey && m.scope === projectKey ? 1 : 0);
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
	if (picked.length < 2 && isRetro && tokens.length >= 2) {
		const hits = recallSessions(paths.recallDbPath, {
			query: tokens.slice(0, 4).join(" "),
			project: projectKey,
			limit: 4,
			includeNoise: false,
		});
		for (const h of hits) {
			if (currentConversationId && h.sessionId.includes(currentConversationId)) continue;
			const key = `session:${h.sessionId}`;
			if (seen.has(key)) continue;
			const shortId = h.sessionId.length > 22 ? h.sessionId.slice(0, 22) : h.sessionId;
			picked.push({
				key,
				kind: "session",
				score: 3,
				line: `• [过往对话 ${shortId} | ${h.harness} | ${h.ts.slice(0, 10)}] "${truncate(h.snippet, 64)}" → \`memory_show ${shortId} --around ${h.seq}\``,
			});
			break;
		}
	}

	if (picked.length === 0) return { notice: null, items: [] };
	return {
		notice: ["【clue 记忆闪回（仅供参考）】", ...picked.map(x => x.line)].join("\n"),
		items: picked,
	};
}
