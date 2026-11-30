import type { ClueConfig, CluePaths } from "./config.ts";
import { readIntentStore } from "./intents.ts";
import { LEDGER_KINDS, listActive, rowHaystack, rowSummary, type LedgerKind } from "./ledger.ts";
import { parseSectionedMarkdown } from "./markdown.ts";
import { existsSync, readFileSync } from "node:fs";
import { recallSessions } from "../recall/store.ts";

export interface FlashbackItem {
	key: string;
	kind: LedgerKind | "session";
	score: number;
	line: string;
}

export interface FlashbackResult {
	notice: string | null;
	items: FlashbackItem[];
}

// Generic prose, broad dev vocabulary and platform names: never specific enough to trigger alone.
const ASCII_STOPWORDS = new Set([
	"the", "and", "for", "that", "this", "with", "from", "have", "what", "when", "where", "which", "would",
	"could", "should", "about", "there", "their", "please", "thanks", "thank", "hello", "help", "just",
	"like", "make", "need", "want", "code", "file", "files", "test", "tests", "work", "done", "okay", "sure",
	"good", "fine", "true", "false", "null", "none", "auto", "only", "also", "more", "some", "into", "over",
	"then", "than", "here", "does", "dont", "cant", "will", "your", "mine", "ours", "clue", "project", "memory",
	"github", "claude", "chatgpt", "openai", "gemini", "codex", "hermes", "opencode", "cursor", "windsurf",
	"harness", "harnesses", "agent", "agents", "model", "models", "release", "releases", "version", "versions",
	"plugin", "plugins", "hook", "hooks", "skill", "skills", "local", "cloud", "sync", "vector", "prompt",
	"system", "config", "update", "build", "error", "errors", "issue", "issues", "commit", "branch", "merge",
	"main", "push", "pull", "draft", "drafts", "review", "check", "start", "close", "status", "search", "recall",
	"index", "dream", "export", "install", "doctor", "debug", "readme", "markdown", "json", "yaml", "sqlite",
	"script", "window", "windows", "panel", "button", "style", "color", "click", "focus", "input", "output", "value",
	"string", "number", "array", "object", "async", "await", "return", "import", "const", "function", "class",
	"interface", "type", "tool", "tools", "chat", "session", "sessions", "note", "notes", "rule", "rules",
	"macos", "linux", "darwin", "win10", "win11", "ios", "android", "mac", "apple", "web", "browser",
	"guard", "python", "typescript", "javascript", "golang", "rust", "node", "bun", "npm", "brew", "homebrew",
]);

const CJK_STOP_RE =
	/(?:今天|明天|昨天|之前|以前|以后|之后|一下|帮我|看看|怎么|为什么|出现|遇到|问题|处理|修复|解决|关于|时候|还是|依然|不能|无法|一个|这个|那个|可以|没有|需要|觉得|应该|目前|现在|已经|如果|或者|就是|然后|因为|所以|但是|不过|其实|大概|一下吧|好的|谢谢|继续|没事了|先这样|收尾|收工|开工|记忆|系统|工具|模型|版本|发布|网页版|对齐|完美|放心|直接|向量|语义|检索|需要吗|可以吗|对吧|对吗|草稿|确认|写入|进行|工作|任务|阶段|优化|升级|改造|更新|讨论|想法|意图|开始|结束|完成|修改|调整|查看|检查|测试|验证|使用|支持|同步|统一|相对|可能|知道|理解|打算|准备|决定|比较|不同|其他|另外|还有|一步|下一步|当前|本地|环境|个人|项目|功能|代码|文件|目录|配置|规则|文档|简单|复杂|详细|清楚|明白|同意|推荐|建议|补充|告诉|聊聊|方式|内容|步骤|计划|方案|目标|效果|情况|东西|方面|地方|意思|暂时|先不|不要|不用|不错|没问题|好吧|务必|尽量|一起|一致|一直|一些|一点|一种|同时|并且|而且|以及|对于|按照|通过|基于|期间|这里|那里|这边|那边|什么|哪个|哪些|这样|那样|不是|都是|也是|只是|能够|必须|能够)/g;

/** Extra 2-char CJK filler bigrams that may survive after >5-char slicing; never specific enough to match alone. */
const CJK_STOP_TOKENS = new Set([
	"进行", "工作", "任务", "阶段", "优化", "升级", "改造", "更新", "讨论", "想法", "意图", "开始", "结束", "完成",
	"确认", "修改", "调整", "查看", "检查", "测试", "验证", "使用", "支持", "同步", "统一", "问题", "处理", "修复",
	"解决", "方式", "内容", "步骤", "计划", "方案", "目标", "效果", "情况", "东西", "方面", "地方", "意思", "时候",
	"之前", "之后", "以前", "以后", "现在", "目前", "当前", "今天", "明天", "昨天", "本地", "环境", "个人", "项目",
	"功能", "代码", "文件", "目录", "配置", "规则", "文档", "记忆", "系统", "工具", "模型", "版本", "发布", "草稿",
	"写入", "简单", "复杂", "详细", "清楚", "明白", "同意", "推荐", "建议", "补充", "告诉", "聊聊", "看看", "帮我",
	"怎么", "什么", "哪个", "哪些", "这样", "那样", "所以", "因为", "但是", "如果", "然后", "同时", "并且", "或者",
	"而且", "以及", "关于", "对于", "按照", "通过", "基于", "期间", "里面", "外面", "上面", "下面", "这边", "那边",
	"这里", "那里", "一些", "一点", "一种", "一下", "一起", "一致", "一直", "已经", "还是", "只是", "就是", "不是",
	"都是", "也是", "可以", "能够", "应该", "必须", "务必", "尽量", "暂时", "先不", "不要", "不用", "不能", "没有",
	"不错", "好吧", "好的", "谢谢", "继续", "对齐", "直接", "相对", "可能", "知道", "理解", "觉得", "需要", "打算",
	"准备", "决定", "比较", "不同", "其他", "另外", "还有", "一步", "下一", "这个", "那个", "一个", "我们", "你们",
	"他们", "自己", "我的", "你的", "它的", "起来", "出来", "进来", "下去", "回来", "过来", "过去", "时候", "因为",
	"认为", "那么", "比如", "例如", "主要", "具体", "整体", "基本", "大概", "其实", "本来", "原来", "最近", "以后",
]);

/** Explicit look-back phrasing only. Bare "之前/以前" usually mean "before (doing X)", not "last time". */
const RETROSPECTIVE_RE =
	/(?:上次|那次|当初|之前那个|之前的那个|以前那个|之前(?:踩过|聊过|说过|定过|做过|讨论过)|记得.{0,12}(?:吗|么)|原来怎么|后来怎么|怎么定的|为啥选|为什么选|last\s+time|previously|earlier\s+we|what\s+did\s+we\s+decide)/i;

interface ExtractedSignals {
	strongTokens: string[];
	cjkTokens: string[];
	isRetrospective: boolean;
}

function isHighSpecificityToken(rawTok: string, lower: string, projectNames: ReadonlySet<string>): boolean {
	if (ASCII_STOPWORDS.has(lower) || projectNames.has(lower)) return false;
	if (lower.length < 3) return false;
	if (/[_:/.-]/.test(rawTok) || /\d/.test(rawTok)) return true;
	if (/[a-z][A-Z]/.test(rawTok) || /^[A-Z]{3,}$/.test(rawTok)) return true;
	return lower.length >= 5;
}

/** Every project key known to memory: these name a scope, never a topic. */
function knownProjectNames(config: ClueConfig, paths: CluePaths, projectKey: string | null): Set<string> {
	const names = new Set<string>(Object.keys(readIntentStore(paths.intentsPath)));
	if (projectKey) names.add(projectKey.toLowerCase());
	if (existsSync(paths.projectsPath)) {
		for (const heading of parseSectionedMarkdown(readFileSync(paths.projectsPath, "utf8")).keys()) {
			const m = heading.match(/^project:\s*(.+)$/i);
			if (m) names.add(m[1]!.trim().toLowerCase());
		}
	}
	for (const r of config.workspaceRoots) names.add(r);
	return names;
}

export function extractFlashbackSignals(
	promptText: string,
	projectNames: ReadonlySet<string> = new Set(),
): ExtractedSignals | null {
	const cleaned = promptText.replace(/```[\s\S]*?```/g, " ").trim();
	if (!cleaned) return null;
	const compact = cleaned.replace(/[\s，。！？,.!~～:：;；"'`]+/g, "");
	if ([...compact].length <= 6 && !/[a-zA-Z0-9_-]{3,}/.test(cleaned)) return null;

	const strongSet = new Set<string>();
	for (const m of cleaned.matchAll(/[a-zA-Z][a-zA-Z0-9_.:/-]{2,}|[A-Z0-9_]{3,}|[a-z]+_[a-z0-9_]+/g)) {
		const rawTok = m[0].replace(/^[:./-]+|[:./-]+$/g, "");
		const lower = rawTok.toLowerCase();
		if (!isHighSpecificityToken(rawTok, lower, projectNames)) continue;
		strongSet.add(lower);
		if (strongSet.size >= 10) break;
	}

	const addCjk = (tok: string) => {
		const clean = tok.trim();
		if ([...clean].length < 2 || CJK_STOP_TOKENS.has(clean)) return;
		cjkSet.add(clean);
	};

	const cjkSet = new Set<string>();
	for (const m of cleaned.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
		for (const seg of m[0].replace(CJK_STOP_RE, " ").split(/\s+/).filter(Boolean)) {
			const chars = [...seg];
			if (chars.length >= 2 && chars.length <= 5) addCjk(seg);
			else if (chars.length > 5) {
				for (let i = 0; i <= chars.length - 2 && cjkSet.size < 10; i += 2) addCjk(chars.slice(i, i + 2).join(""));
			}
			if (cjkSet.size >= 10) break;
		}
		if (cjkSet.size >= 10) break;
	}

	if (strongSet.size === 0 && cjkSet.size === 0) return null;
	return { strongTokens: [...strongSet], cjkTokens: [...cjkSet], isRetrospective: RETROSPECTIVE_RE.test(cleaned) };
}

function truncateLine(text: string, maxLen: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length <= maxLen ? flat : `${flat.slice(0, maxLen)}…`;
}

const KIND_TAG: Record<LedgerKind, string> = { pitfall: "Pitfall", decision: "Decision", note: "Note" };

/**
 * Pure-local high-threshold flashback for prompt hooks. Silent unless a specific technical token
 * (or two distinct CJK topic words) overlaps an active memory row. Never counts as a "hit":
 * hits only come from explicit lookups so they stay a trustworthy usefulness signal.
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
	const signals = extractFlashbackSignals(promptText, knownProjectNames(config, paths, projectKey));
	if (!signals) return { notice: null, items: [] };

	const seen = alreadyShownKeys ?? new Set<string>();
	const candidates: FlashbackItem[] = [];
	for (const kind of LEDGER_KINDS) {
		for (const row of listActive(paths, kind)) {
			const key = `${kind}:${row.id}`;
			if (seen.has(key)) continue;
			const hay = rowHaystack(kind, row);
			const text = `${hay.tags} ${hay.body}`;
			const strong = signals.strongTokens.filter(t => text.includes(t));
			const cjk = signals.cjkTokens.filter(t => text.includes(t));
			const cjkTagHits = signals.cjkTokens.filter(t => hay.tags.includes(t));
			if (strong.length === 0) {
				// Pure-CJK trigger must hit at least one hand-curated tag alias alongside another topic token, or >=3 distinct topic tokens.
				if (cjk.length < 2) continue;
				if (cjkTagHits.length === 0 && cjk.length < 3) continue;
			}
			const matched = [...strong, ...cjkTagHits, ...cjk.filter(t => !cjkTagHits.includes(t))];
			const score =
				strong.length * 3 +
				cjkTagHits.length * 2 +
				cjk.length * 1.5 +
				(row.pinned ? 0.5 : 0) +
				(projectKey && row.project === projectKey.toLowerCase() ? 1 : 0);
			const ev = row.evidence ? `（溯源 ${truncateLine(row.evidence, 36)}）` : "";
			candidates.push({
				key,
				kind,
				score,
				line: `• [${KIND_TAG[kind]} #${row.id}] ${truncateLine(rowSummary(kind, row), 88)}${ev} → 详情 \`clue search "${matched[0]}"\``,
			});
		}
	}
	candidates.sort((a, b) => b.score - a.score);
	const picked = candidates.slice(0, 2);

	if (picked.length < 2 && signals.isRetrospective && signals.strongTokens.length + signals.cjkTokens.length >= 2) {
		const queryTokens = [...signals.strongTokens.slice(0, 3), ...signals.cjkTokens.slice(0, 2)].slice(0, 4);
		const recallHits = recallSessions(paths.recallDbPath, {
			query: queryTokens.join(" "),
			project: projectKey,
			limit: 4,
			includeNoise: false,
		});
		for (const h of recallHits) {
			if (currentConversationId && h.sessionId.includes(currentConversationId)) continue;
			const key = `session:${h.sessionId}`;
			if (seen.has(key)) continue;
			const shortId = h.sessionId.length > 22 ? h.sessionId.slice(0, 22) : h.sessionId;
			picked.push({
				key,
				kind: "session",
				score: 3,
				line: `• [过往对话 ${shortId} | ${h.harness} | ${h.ts.slice(0, 10)}] "${truncateLine(h.snippet, 74)}" → 展开 \`clue show ${shortId} --around ${h.seq}\``,
			});
			break;
		}
	}

	if (picked.length === 0) return { notice: null, items: [] };
	return {
		notice: ["【clue 记忆闪回（本地匹配，仅供参考）】", ...picked.map(x => x.line)].join("\n"),
		items: picked,
	};
}
