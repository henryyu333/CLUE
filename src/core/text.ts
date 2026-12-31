import { t } from "./i18n.ts";

/**
 * Pure, zero-dependency text normalization, deterministic CJK + English code-identifier
 * tokenization, bilingual developer synonym expansion, query parsing, and best-window
 * snippet extraction. Shared identically by `memories.jsonl` BM25F and `recall.db` FTS5
 * across both Bun and Node.js runtimes.
 */

/** The user's local calendar day (YYYY-MM-DD) of a stored UTC timestamp; empty when it is missing or unreadable. */
export function localDay(at: string | Date): string {
	const d = new Date(at);
	if (Number.isNaN(d.getTime())) return "";
	return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map(n => String(n).padStart(2, "0")).join("-");
}

export function charCount(text: string): number {
	return [...text].length;
}

export function cleanLine(text: string): string {
	return text.replace(/\r?\n/g, " ").replace(/\s+/g, " ").trim();
}

export function normalizeTags(raw?: string[] | string): string[] {
	const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(/[,，、;；]+/) : [];
	const seen = new Set<string>();
	const out: string[] = [];
	for (const item of list) {
		const t = cleanLine(String(item ?? ""));
		if (!t) continue;
		const key = t.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(t);
		if (out.length >= 16) break;
	}
	return out;
}

export function normalizePaths(raw?: string[] | string): string[] {
	const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(/[,，;；\s]+/) : [];
	const seen = new Set<string>();
	const out: string[] = [];
	for (const item of list) {
		const p = cleanLine(String(item ?? "")).replace(/^\/+/, "");
		if (!p) continue;
		const key = p.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(p);
		if (out.length >= 12) break;
	}
	return out;
}

export function normalizeScope(raw?: string | null, fallback = "global"): string {
	const cleaned = cleanLine(raw ?? "")
		.toLowerCase()
		.replace(/^project:\s*/, "");
	return cleaned || fallback;
}

const CURRENT_PROJECT_SCOPES = new Set(["project", "current", "current project", "this project", "当前项目", "本项目"]);

/** Models often write the word "project" where a project key belongs. */
export function isCurrentProjectAlias(scope: string): boolean {
	return CURRENT_PROJECT_SCOPES.has(scope);
}

/** Normalize a caller-supplied scope, resolving "project" to the current project. Null when no project is known. */
export function resolveScope(raw: string | null | undefined, projectKey: string | null | undefined, fallback = "global"): string | null {
	const scope = normalizeScope(raw, fallback);
	return isCurrentProjectAlias(scope) ? projectKey || null : scope;
}

export function unknownProjectScope(): string {
	return t(
		'scope 写的是「当前项目」，但这里识别不到项目；请写具体项目名或 "global"。',
		'The scope says "this project", but no project could be identified here; name a specific project or use "global".',
	);
}

const TITLE_SENTENCE_END = /[。！？；;\n]/;

function withoutParentheticals(text: string): string {
	const cjk = "[\\u3000-\\u303f\\u4e00-\\u9fff\\uff00-\\uffef]";
	return cleanLine(text.replace(/（[^（）]*）|\([^()]*\)/g, " "))
		.replace(new RegExp(`(?<=${cjk}) (?=${cjk})`, "g"), "")
		.replace(/ (?=[，、：])/g, "");
}

/**
 * First sentence of `raw` as a title that reads complete within `maxLen`: as is, without its
 * parentheticals, or up to its last comma. Null when only a mid-phrase cut would fit.
 */
export function completeTitle(raw: string, maxLen: number): string | null {
	const flat = cleanLine(raw).replace(/^\d+[)）.、]\s*/, "");
	const sentence = flat.split(TITLE_SENTENCE_END)[0]!.trim() || flat;
	if (!sentence) return null;
	if (charCount(sentence) <= maxLen) return sentence;
	const plain = withoutParentheticals(sentence);
	if (charCount(plain) <= maxLen) return plain;
	const head = [...plain].slice(0, maxLen + 1).join("");
	const cut = head.lastIndexOf("，");
	return cut >= Math.max(6, Math.floor(maxLen * 0.3)) ? head.slice(0, cut) : null;
}

export function normalizeForMatch(text: string): string {
	return text
		.normalize("NFKC")
		.toLowerCase()
		.replace(/[\s，。、；：！？（）()【】\[\]"`'—\-_.,;:!?/\\]+/g, "")
		.trim();
}

/** Text reduced to what similarity compares. Build it once per text when comparing many pairs. */
export interface TextFingerprint {
	norm: string;
	/** Distinct pairs of neighbouring characters. */
	bigrams: Set<string>;
}

export function fingerprintText(text: string): TextFingerprint {
	const norm = normalizeForMatch(text);
	const chars = [...norm];
	const bigrams = new Set<string>();
	for (let i = 0; i < chars.length - 1; i++) bigrams.add(chars[i]! + chars[i + 1]!);
	return { norm, bigrams };
}

/** Jaccard similarity of character pairs, 0 to 1. */
export function fingerprintSimilarity(a: TextFingerprint, b: TextFingerprint): number {
	if (!a.norm || !b.norm) return 0;
	if (a.norm === b.norm) return 1;
	const [small, large] = a.bigrams.size < b.bigrams.size ? [a.bigrams, b.bigrams] : [b.bigrams, a.bigrams];
	if (small.size < 3) return 0;
	let hit = 0;
	for (const pair of small) if (large.has(pair)) hit++;
	return hit / (small.size + large.size - hit);
}

export function textSimilarity(a: string, b: string): number {
	return fingerprintSimilarity(fingerprintText(a), fingerprintText(b));
}

/** NFKC + lowercase normalization preserving CJK and code punctuation. */
export function normalizeSearchText(text: string): string {
	return text.normalize("NFKC").toLowerCase();
}

export const CJK_QUERY_STOP =
	/(?:今天|昨天|刚才|排查|一下|帮我|看看|怎么|为什么|为啥|出现|遇到|问题|处理|修复|解决|关于|时候|还是|依然|不能|无法|一个|这个|那个|决定|方案|之前|上次|以前|有没有|可以|需要|应该|如何|什么|请问|一下吗|这里|那里|里面|进行|一下吧|的时候|的|了|吗|呢|吧|啊|和|与|及)/g;

const CJK_RUN_RE = /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+/g;
const IS_CJK_RE = /^[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+$/;
const SCRIPT_TOKEN_RE = /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+|[a-zA-Z0-9][a-zA-Z0-9_.:/@-]*[a-zA-Z0-9]|[a-zA-Z0-9]{2,}/g;

/**
 * Dual-emit code-identifier splitter (Zoekt / Lucene WordDelimiter style):
 * Preserves the exact normalized identifier AND emits camelCase / PascalCase / acronym /
 * snake_case / kebab-case / path sub-tokens so both exact symbol and partial queries match.
 */
export function splitCodeIdentifier(rawIdent: string): { exact: string; subTokens: string[] } {
	const trimmed = rawIdent.normalize("NFKC").replace(/^[.:/@-]+|[.:/@-]+$/g, "");
	const exact = trimmed.toLowerCase();
	if (!exact) return { exact: "", subTokens: [] };

	const subs: string[] = [];
	const seen = new Set<string>();
	const pushSub = (s: string) => {
		const clean = s.toLowerCase().trim();
		if (clean.length < 2 || clean === exact || seen.has(clean)) return;
		seen.add(clean);
		subs.push(clean);
	};

	// Keep basename for paths (e.g., src/core/lock.ts -> lock.ts)
	if (trimmed.includes("/") || trimmed.includes("\\")) {
		const parts = trimmed.split(/[/\\]+/).filter(Boolean);
		const last = parts[parts.length - 1];
		if (last && last.length >= 2) pushSub(last);
	}

	// Split on separators first, then camelCase/acronym boundaries while preserving original case
	for (const seg of trimmed.split(/[_.:/@\\-]+/)) {
		if (!seg) continue;
		pushSub(seg);
		const camelSplit = seg
			.replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
			.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
			.split(/\s+/);
		if (camelSplit.length > 1) {
			for (const p of camelSplit) pushSub(p);
		}
	}

	return { exact, subTokens: subs };
}

/** Convert a CJK run into ordered positional overlapping bigrams (no Set dedup). */
export function cjkRunToPositionalBigrams(run: string): string[] {
	const chars = [...run];
	if (chars.length === 0) return [];
	if (chars.length === 1) return [chars[0]!];
	const out: string[] = [];
	for (let i = 0; i < chars.length - 1; i++) {
		out.push(chars[i]! + chars[i + 1]!);
	}
	return out;
}

/**
 * Deterministic, order- and frequency-preserving tokenizer for both SQLite FTS5 (`unicode61`)
 * and in-memory BM25F.
 * - Never drops tail tokens (no arbitrary 900-token cap).
 * - Never deduplicates with a Set (preserves true TF and FTS5 phrase adjacency).
 * - Splits mixed CJK+ASCII cleanly at script boundaries (`SQLite报错` -> `sqlite`, `报错`).
 */
export interface TokenizedDocument {
	/** Exact code identifiers / paths / ASCII words (for higher-weight identifier matching). */
	exactTokens: string[];
	/** Full ordered token list (exact + code sub-tokens + positional CJK bigrams). */
	allTokens: string[];
	/** Space-joined FTS5-safe token stream preserving CJK bigram adjacency for phrase queries. */
	tokenStream: string;
}

function toFtsSafeToken(tok: string): string {
	// Keep letters, digits, CJK, and underscore (matches `unicode61 tokenchars '_'`).
	return tok.replace(/[^a-z0-9_\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g, "_").replace(/^_+|_+$/g, "");
}

export function tokenizeTextForIndex(text: string): TokenizedDocument {
	if (!text) return { exactTokens: [], allTokens: [], tokenStream: "" };
	const norm = text.normalize("NFKC");
	const exactTokens: string[] = [];
	const allTokens: string[] = [];
	const ftsTokens: string[] = [];

	for (const match of norm.matchAll(SCRIPT_TOKEN_RE)) {
		const raw = match[0];
		if (!raw) continue;
		if (IS_CJK_RE.test(raw)) {
			const bigrams = cjkRunToPositionalBigrams(raw);
			for (const bg of bigrams) {
				allTokens.push(bg);
				ftsTokens.push(bg);
			}
			continue;
		}
		const { exact, subTokens } = splitCodeIdentifier(raw);
		if (!exact || exact.length < 2) continue;
		exactTokens.push(exact);
		allTokens.push(exact);
		const safeExact = toFtsSafeToken(exact);
		if (safeExact.length >= 2) ftsTokens.push(safeExact);
		for (const sub of subTokens) {
			allTokens.push(sub);
			const safeSub = toFtsSafeToken(sub);
			if (safeSub.length >= 2 && safeSub !== safeExact) ftsTokens.push(safeSub);
		}
	}

	return {
		exactTokens,
		allTokens,
		tokenStream: ftsTokens.join(" "),
	};
}

/**
 * Compact curated bilingual developer synonym groups (~4KB, deterministic, zero LLM calls).
 * Expanded terms are always weighted lower (0.4x) than direct query terms so exact matches win.
 */
const BUILTIN_SYNONYM_GROUPS: readonly (readonly string[])[] = [
	["死锁", "锁超时", "写入锁", "加锁", "deadlock", "lock", "sqlite_busy", "busy_timeout", "mutex"],
	["回滚", "撤回", "撤销", "还原", "undo", "revert", "rollback", "restore"],
	["鉴权", "认证", "登录", "授权", "令牌", "auth", "oauth", "oauth2", "jwt", "token", "login", "credential"],
	["截断", "丢失", "砍断", "裁切", "truncate", "truncated", "truncation", "clip"],
	["缓存", "命中率", "cache", "kv", "memoize"],
	["性能", "卡顿", "延迟", "太慢", "耗时", "perf", "performance", "latency", "slow", "bottleneck"],
	["内存", "泄漏", "爆内存", "oom", "memory", "leak", "heap"],
	["数据库", "索引", "全文检索", "sqlite", "fts5", "sql", "database", "db", "wal"],
	["部署", "发布", "上线", "发版", "deploy", "release", "publish", "ci", "workflow"],
	["崩溃", "闪退", "报错", "异常", "crash", "panic", "error", "exception", "fail"],
	["并发", "竞态", "竞争", "同时写", "concurrency", "concurrent", "race", "toctou", "atomic"],
	["迁移", "导入", "导出", "备份", "换机", "migrate", "migration", "pack", "unpack", "bundle", "backup"],
	["配置", "环境变量", "设置", "config", "settings", "env"],
	["权限", "只读", "拒绝访问", "permission", "readonly", "chmod", "eperm", "eacces"],
	["网络", "代理", "超时", "断连", "network", "proxy", "timeout", "socket", "http"],
	["界面", "前端", "样式", "布局", "渲染", "白屏", "闪烁", "ui", "css", "layout", "render", "hydration"],
	["构建", "编译", "打包", "产物", "build", "compile", "bundle", "dist"],
	["测试", "单测", "回归", "验收", "评测", "test", "unit", "regression", "eval", "benchmark"],
	["原话", "日志", "对话", "会话", "记录", "transcript", "log", "recall", "session", "history"],
	["工作树", "分支", "仓库", "提交", "worktree", "branch", "repo", "commit", "git"],
	["编码", "乱码", "换行", "utf8", "utf16", "crlf", "lf", "encoding"],
	["置顶", "核心", "锁定", "pin", "pinned", "core", "unpin"],
	["归档", "遗忘", "取代", "过时", "过期", "archive", "forget", "supersede", "stale", "expired"],
	["整理", "体检", "做梦", "复盘", "dream", "consolidate", "tidy", "health"],
	["回执", "变更记录", "receipt", "summary"],
	["脱敏", "密钥", "凭据", "注入", "secret", "redact", "injection", "security"],
	["压缩", "上下文", "窗口", "compaction", "compact", "context"],
	["扩展", "插件", "钩子", "适配器", "extension", "plugin", "hook", "adapter", "mcp"],
	["路径", "目录", "文件", "软链", "path", "dir", "symlink", "rename"],
	["分块", "分段", "切片", "chunk", "chunking", "segment"],
	["同义词", "别名", "近义词", "换说法", "synonym", "alias"],
	["跨平台", "兼容性", "windows", "macos", "linux", "wsl", "posix"],
];

let cachedSynonymMap: Map<string, string[]> | null = null;

function getBuiltinSynonymMap(): Map<string, string[]> {
	if (cachedSynonymMap) return cachedSynonymMap;
	const map = new Map<string, string[]>();
	for (const group of BUILTIN_SYNONYM_GROUPS) {
		const normGroup = group.map(t => t.normalize("NFKC").toLowerCase());
		for (const term of normGroup) {
			const peers = normGroup.filter(p => p !== term);
			const prev = map.get(term);
			if (prev) {
				const merged = [...new Set([...prev, ...peers])];
				map.set(term, merged);
			} else {
				map.set(term, peers);
			}
		}
	}
	cachedSynonymMap = map;
	return map;
}

export function expandSynonyms(
	term: string,
	customSynonyms?: Readonly<Record<string, readonly string[]>>,
): string[] {
	const key = term.normalize("NFKC").toLowerCase().trim();
	if (!key) return [];
	const out = new Set<string>();
	const builtin = getBuiltinSynonymMap().get(key);
	if (builtin) {
		for (const p of builtin) out.add(p);
	}
	if (customSynonyms) {
		for (const [k, vals] of Object.entries(customSynonyms)) {
			const normK = k.normalize("NFKC").toLowerCase().trim();
			const normVals = vals.map(v => v.normalize("NFKC").toLowerCase().trim()).filter(Boolean);
			if (normK === key) {
				for (const v of normVals) out.add(v);
			} else if (normVals.includes(key)) {
				if (normK) out.add(normK);
				for (const v of normVals) if (v !== key) out.add(v);
			}
		}
	}
	out.delete(key);
	const all = [...out];
	const queryIsCjk = IS_CJK_RE.test(key);
	// Balance cross-language synonyms first so bilingual queries (ZH -> EN and EN -> ZH) are never starved.
	const cross = all.filter(p => IS_CJK_RE.test(p) !== queryIsCjk);
	const same = all.filter(p => IS_CJK_RE.test(p) === queryIsCjk);
	const balanced: string[] = [];
	const maxLen = Math.max(cross.length, same.length);
	for (let i = 0; i < maxLen; i++) {
		if (i < cross.length) balanced.push(cross[i]!);
		if (i < same.length) balanced.push(same[i]!);
	}
	return balanced;
}

export interface QueryTermUnit {
	/** Original normalized term (e.g., "数据库", "getUserMaxRetry", "sqlite"). */
	raw: string;
	/** Whether this term is CJK text. */
	isCjk: boolean;
	/** Whether the user enclosed this unit in quotes. */
	isQuoted: boolean;
	/** Primary index tokens (positional bigrams for CJK; exact + split sub-tokens for ASCII/code). */
	tokens: string[];
	/** Exact identifier token when ASCII/code (for high-weight exact boosting). */
	exactToken?: string;
	/** Lower-weight synonym expansions (each expanded into index tokens). */
	synonymTokens: string[];
}

export interface ParsedQueryGroup {
	units: QueryTermUnit[];
}

export interface ParsedSearchQuery {
	raw: string;
	/** Disjunction (`|` or `OR`) groups; within each group, units are softly AND-ed. */
	groups: ParsedQueryGroup[];
	/** Negated terms (`-term`) to exclude. */
	excludes: string[];
	/** Flat deduplicated raw display terms for snippet highlighting. */
	highlightTerms: string[];
	/** Whether the user explicitly wrote `|` or `OR`. */
	hasExplicitOr: boolean;
}

function buildUnit(
	rawText: string,
	isQuoted: boolean,
	customSynonyms?: Readonly<Record<string, readonly string[]>>,
): QueryTermUnit | null {
	const trimmed = rawText.normalize("NFKC").trim();
	if (!trimmed) return null;
	if (IS_CJK_RE.test(trimmed)) {
		const chars = [...trimmed];
		if (chars.length < 2 && !isQuoted) return null;
		const bigrams = cjkRunToPositionalBigrams(trimmed);
		const syns = isQuoted ? [] : expandSynonyms(trimmed, customSynonyms);
		const synTokens: string[] = [];
		for (const s of syns.slice(0, 12)) {
			const tok = tokenizeTextForIndex(s);
			for (const t of tok.allTokens) {
				if (!bigrams.includes(t) && !synTokens.includes(t)) synTokens.push(t);
			}
		}
		return {
			raw: trimmed,
			isCjk: true,
			isQuoted,
			tokens: bigrams,
			synonymTokens: synTokens.slice(0, 16),
		};
	}

	const { exact, subTokens } = splitCodeIdentifier(trimmed);
	if (!exact || (exact.length < 2 && !isQuoted)) return null;
	const tokens = [exact, ...subTokens];
	const syns = isQuoted ? [] : expandSynonyms(exact, customSynonyms);
	const synTokens: string[] = [];
	for (const s of syns.slice(0, 12)) {
		const tok = tokenizeTextForIndex(s);
		for (const t of tok.allTokens) {
			if (!tokens.includes(t) && !synTokens.includes(t)) synTokens.push(t);
		}
	}
	return {
		raw: exact,
		isCjk: false,
		isQuoted,
		tokens,
		exactToken: exact,
		synonymTokens: synTokens.slice(0, 16),
	};
}

/**
 * Parse a bilingual search query into disjunction groups (`|` / `OR`), quoted phrases,
 * negated terms (`-foo`), code identifiers, and stopword-cleaned CJK terms.
 */
export function parseSearchQuery(
	rawQuery: string,
	customSynonyms?: Readonly<Record<string, readonly string[]>>,
): ParsedSearchQuery {
	const raw = rawQuery.normalize("NFKC").trim();
	if (!raw) {
		return { raw: "", groups: [], excludes: [], highlightTerms: [], hasExplicitOr: false };
	}

	// Split top-level disjunctions on `|` or standalone word `OR` outside quotes
	const rawGroups: string[] = [];
	let cur = "";
	let inQuote = false;
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i]!;
		if (ch === '"') {
			inQuote = !inQuote;
			cur += ch;
			continue;
		}
		if (!inQuote && ch === "|") {
			rawGroups.push(cur.trim());
			cur = "";
			continue;
		}
		cur += ch;
	}
	if (cur.trim()) rawGroups.push(cur.trim());

	// Also split unquoted ` OR ` inside each group
	const expandedRawGroups: string[] = [];
	for (const g of rawGroups) {
		if (!g) continue;
		const parts: string[] = [];
		let buf = "";
		let q = false;
		for (let i = 0; i < g.length; i++) {
			const ch = g[i]!;
			if (ch === '"') {
				q = !q;
				buf += ch;
				continue;
			}
			if (!q && /\s/.test(ch)) {
				const rest = g.slice(i);
				const orMatch = rest.match(/^\s+OR\s+/i);
				if (orMatch) {
					if (buf.trim()) parts.push(buf.trim());
					buf = "";
					i += orMatch[0].length - 1;
					continue;
				}
			}
			buf += ch;
		}
		if (buf.trim()) parts.push(buf.trim());
		expandedRawGroups.push(...parts);
	}

	const hasExplicitOr = expandedRawGroups.length > 1;
	const excludes: string[] = [];
	const highlightSet = new Set<string>();
	const groups: ParsedQueryGroup[] = [];

	for (const grpText of expandedRawGroups) {
		const units: QueryTermUnit[] = [];
		// Extract quoted phrases first, leaving remaining text
		const remainingParts: string[] = [];
		let lastIdx = 0;
		for (const m of grpText.matchAll(/"([^"]+)"/g)) {
			const idx = m.index ?? 0;
			if (idx > lastIdx) remainingParts.push(grpText.slice(lastIdx, idx));
			lastIdx = idx + m[0].length;
			const phrase = m[1]!.trim();
			if (!phrase) continue;
			highlightSet.add(phrase.toLowerCase());
			for (const sm of phrase.matchAll(SCRIPT_TOKEN_RE)) {
				const u = buildUnit(sm[0], true, customSynonyms);
				if (u) {
					units.push(u);
					highlightSet.add(u.raw);
				}
			}
		}
		if (lastIdx < grpText.length) remainingParts.push(grpText.slice(lastIdx));

		const unquoted = remainingParts.join(" ");
		// Pull out `-exclude` tokens first
		const cleanedUnquoted = unquoted.replace(/(?:^|\s)-([a-zA-Z0-9_.:/\u4e00-\u9fff-]{2,})/g, (_full, ex: string) => {
			excludes.push(ex.toLowerCase());
			return " ";
		});

		for (const m of cleanedUnquoted.matchAll(SCRIPT_TOKEN_RE)) {
			const token = m[0];
			if (!token) continue;
			if (IS_CJK_RE.test(token)) {
				const strippedParts = token.replace(CJK_QUERY_STOP, " ").split(/\s+/).filter(Boolean);
				const effective = strippedParts.length > 0 ? strippedParts : [token];
				for (const part of effective) {
					const u = buildUnit(part, false, customSynonyms);
					if (u) {
						units.push(u);
						highlightSet.add(u.raw);
					}
				}
			} else {
				const u = buildUnit(token, false, customSynonyms);
				if (u) {
					units.push(u);
					highlightSet.add(u.raw);
					for (const sub of u.tokens) {
						if (sub !== u.raw) highlightSet.add(sub);
					}
				}
			}
		}

		if (units.length > 0) {
			groups.push({ units: units.slice(0, 16) });
		}
	}

	return {
		raw,
		groups,
		excludes: [...new Set(excludes)],
		highlightTerms: [...highlightSet].slice(0, 24),
		hasExplicitOr,
	};
}

/**
 * Legacy-compatible flat query tokenizer (`|` separates alternative phrasings).
 * Now upgraded with code-identifier splitting and script-boundary awareness.
 */
export function tokenizeQuery(query: string): string[] {
	const parsed = parseSearchQuery(query);
	const seen = new Set<string>();
	const tokens: string[] = [];
	const add = (t: string) => {
		const clean = t.trim().toLowerCase();
		if ([...clean].length < 2 || seen.has(clean)) return;
		seen.add(clean);
		tokens.push(clean);
	};
	for (const g of parsed.groups) {
		for (const u of g.units) {
			if (u.isCjk) {
				if ([...u.raw].length <= 4) add(u.raw);
				for (const bg of u.tokens) add(bg);
			} else {
				for (const tok of u.tokens) add(tok);
			}
		}
	}
	return tokens.slice(0, 32);
}

/** Unicode-safe slice by codepoint count (never bisects UTF-16 surrogate pairs). */
export function sliceCodePoints(text: string, start: number, end?: number): string {
	const chars = [...text];
	return chars.slice(start, end).join("");
}

/**
 * Best-window snippet extraction: scores candidate windows around matched query terms by
 * `uniqueTermsMatched * 10 + totalMatches`, snaps to clean whitespace boundaries, and never
 * splits UTF-16 surrogate pairs.
 */
export function extractBestSnippet(content: string, terms: readonly string[], maxChars = 360): string {
	const flat = content.replace(/\s+/g, " ").trim();
	const flatChars = [...flat];
	if (flatChars.length <= maxChars) return flat;

	const lower = flat.normalize("NFKC").toLowerCase();
	const cleanTerms = [...new Set(terms.map(t => t.normalize("NFKC").toLowerCase().trim()).filter(t => [...t].length >= 2))]
		.sort((a, b) => b.length - a.length)
		.slice(0, 16);

	if (cleanTerms.length === 0) {
		return `${flatChars.slice(0, maxChars).join("")}…`;
	}

	const hits: Array<{ pos: number; termIdx: number; weight: number }> = [];
	for (let ti = 0; ti < cleanTerms.length; ti++) {
		const term = cleanTerms[ti]!;
		let from = 0;
		let count = 0;
		while (count < 12) {
			const idx = lower.indexOf(term, from);
			if (idx < 0) break;
			hits.push({ pos: idx, termIdx: ti, weight: 10 });
			from = idx + Math.max(1, term.length);
			count++;
		}
	}

	// If no full term matched (e.g. long CJK compound split across words), fall back to CJK bigrams
	if (hits.length === 0) {
		const fallbackBigrams: string[] = [];
		const seenBg = new Set<string>();
		for (const term of cleanTerms) {
			if (!IS_CJK_RE.test(term)) continue;
			for (const bg of cjkRunToPositionalBigrams(term)) {
				if (bg.length >= 2 && !seenBg.has(bg)) {
					seenBg.add(bg);
					fallbackBigrams.push(bg);
				}
			}
		}
		for (let bi = 0; bi < fallbackBigrams.length; bi++) {
			const bg = fallbackBigrams[bi]!;
			let from = 0;
			let count = 0;
			while (count < 8) {
				const idx = lower.indexOf(bg, from);
				if (idx < 0) break;
				hits.push({ pos: idx, termIdx: bi, weight: 3 });
				from = idx + bg.length;
				count++;
			}
		}
	}

	if (hits.length === 0) {
		return `${flatChars.slice(0, maxChars).join("")}…`;
	}

	hits.sort((a, b) => a.pos - b.pos);
	let bestStart = Math.max(0, hits[0]!.pos - Math.floor(maxChars * 0.25));
	let bestScore = -1;

	for (let i = 0; i < hits.length; i++) {
		const anchor = hits[i]!.pos;
		const winStart = Math.max(0, anchor - Math.floor(maxChars * 0.2));
		const winEnd = winStart + maxChars;
		const unique = new Set<number>();
		let total = 0;
		for (let j = i; j < hits.length && hits[j]!.pos < winEnd; j++) {
			unique.add(hits[j]!.termIdx);
			total += hits[j]!.weight;
		}
		for (let j = i - 1; j >= 0 && hits[j]!.pos >= winStart; j--) {
			unique.add(hits[j]!.termIdx);
			total += hits[j]!.weight;
		}
		const score = unique.size * 10 + total;
		if (score > bestScore) {
			bestScore = score;
			bestStart = winStart;
		}
	}

	// Snap window start forward slightly to avoid cutting an ASCII word in half
	let start = bestStart;
	if (start > 0 && start < flat.length) {
		const spaceIdx = flat.indexOf(" ", start);
		if (spaceIdx > start && spaceIdx - start <= 20) start = spaceIdx + 1;
	}
	// Ensure start does not land on a low UTF-16 surrogate
	if (start > 0 && start < flat.length) {
		const code = flat.charCodeAt(start);
		if (code >= 0xdc00 && code <= 0xdfff) start++;
	}

	let end = Math.min(flat.length, start + maxChars);
	if (end < flat.length) {
		const code = flat.charCodeAt(end - 1);
		if (code >= 0xd800 && code <= 0xdbff) end--;
	}

	const slice = flat.slice(start, end).trim();
	return `${start > 0 ? "…" : ""}${slice}${end < flat.length ? "…" : ""}`;
}
