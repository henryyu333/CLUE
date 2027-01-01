import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { DEFAULT_WORKSPACE_ROOTS, DEFAULT_WORKTREE_SUFFIXES } from "../../core/config.ts";
import {
	disambiguateNonGitProjectKey,
	findRemovedWorktreeRepo,
	isHarnessInternalDir,
	isSameOrSubPath,
	isWindowsDrivePath,
	normalizePathForCompare,
	resolveProjectIdentity,
	stripWorktreeSuffix,
} from "../../core/project.ts";
import { redactSecrets } from "../../core/security.ts";
import { sliceCodePoints } from "../../core/text.ts";
import { zstdDecompressSync } from "../../core/zstd.ts";
import type { ParsedMessage, ParsedSession, ProjectDerivationOptions, RecallHarness } from "./types.ts";

export { redactSecrets };

/**
 * High safety ceiling (256k code points) prevents pathological binary/dump OOM
 * while keeping real long plans, audits, and root-cause conclusions intact for
 * chunked indexing and `clue show --full`. Display layer still caps at 2,000 chars by default.
 */
const MAX_STORED_MSG_CHARS = 256_000;
const ANCHOR_MSG_CAP = 120;

export function statSqliteWithWal(dbPath: string): { mtimeMs: number; sizeBytes: number } {
	const st = statSync(dbPath);
	let mtimeMs = Math.floor(st.mtimeMs);
	let sizeBytes = st.size;
	const walPath = `${dbPath}-wal`;
	if (existsSync(walPath)) {
		try {
			const wal = statSync(walPath);
			mtimeMs = Math.max(mtimeMs, Math.floor(wal.mtimeMs));
			sizeBytes += wal.size;
		} catch {
			// WAL may vanish during concurrent checkpoint
		}
	}
	return { mtimeMs, sizeBytes };
}

const KNOWN_AGY_TRAILER_BLOCK_RE =
	/^\s*(?:<(ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|EPHEMERAL_MESSAGE|SYSTEM_MESSAGE)>[\s\S]*?<\/\1>|\[file\s+"[^"]*"(?:\s+\(uploaded as "[^"]*"\))?\s+was omitted[^\n]*(?:\n|$))/i;

const TRAILING_AGY_META_RE =
	/(?:\s*<(ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|EPHEMERAL_MESSAGE)>[\s\S]*?<\/\1>|\s*\[file\s+"[^"]*"(?:\s+\(uploaded as "[^"]*"\))?\s+was omitted[^\n]*)\s*$/i;

function isOnlyKnownAgyTrailer(segment: string): boolean {
	let rest = segment;
	while (rest.trim().length > 0) {
		const m = KNOWN_AGY_TRAILER_BLOCK_RE.exec(rest);
		if (!m || m[0].length === 0) return false;
		rest = rest.slice(m[0].length);
	}
	return true;
}

function stripTrailingKnownAgyMetadata(text: string): string {
	let cur = text;
	while (true) {
		const next = cur.replace(TRAILING_AGY_META_RE, "");
		if (next === cur) break;
		cur = next;
	}
	return cur.trim();
}

function trimSingleBoundaryNewline(text: string): string {
	return text.replace(/^\r?\n/, "").replace(/\r?\n$/, "").trim();
}

function isAllowedAgyPrefix(prefix: string): boolean {
	const trimmed = prefix.trim();
	if (!trimmed) return true;
	return /^Comments on artifact URI:/i.test(trimmed);
}

/**
 * Extract genuine user text from an Antigravity (AGY) `USER_INPUT` envelope while
 * stripping system trailers (`<ADDITIONAL_METADATA>`, `<USER_SETTINGS_CHANGE>`, omitted-file notes).
 *
 * Uses balanced tag scanning with outer-boundary checks so:
 * - Multiple top-level `<USER_REQUEST>` blocks in one record are all preserved.
 * - Literal `<USER_REQUEST>...</USER_REQUEST>` examples or arbitrary XML tags inside the user's
 *   own message are never truncated or deleted.
 * - Ordinary prose mentioning `<USER_REQUEST>` mid-sentence is left untouched.
 */
export function extractAgyUserText(raw: string, stripTrailingMetaWithoutWrapper = true): string {
	if (!raw) return "";
	const tagRe = /<\/?USER_REQUEST>/gi;
	const tokens: Array<{ isOpen: boolean; start: number; end: number }> = [];
	for (const m of raw.matchAll(tagRe)) {
		if (m.index === undefined) continue;
		tokens.push({
			isOpen: m[0][1] !== "/",
			start: m.index,
			end: m.index + m[0].length,
		});
	}

	const firstOpen = tokens.find(t => t.isOpen);
	if (!firstOpen || !isAllowedAgyPrefix(raw.slice(0, firstOpen.start))) {
		return stripTrailingMetaWithoutWrapper ? stripTrailingKnownAgyMetadata(raw) : raw.trim();
	}

	const extracted: string[] = [];
	let depth = 0;
	let blockStart = -1;

	for (let i = 0; i < tokens.length; i++) {
		const tok = tokens[i]!;
		if (tok.isOpen) {
			if (depth === 0) blockStart = tok.end;
			depth++;
			continue;
		}
		if (depth === 0) continue;
		if (depth > 1) {
			depth--;
			continue;
		}
		const nextOpen = tokens.slice(i + 1).find(t => t.isOpen);
		const hasLaterClose = tokens.slice(i + 1).some(t => !t.isOpen);
		const afterToBoundary = nextOpen ? raw.slice(tok.end, nextOpen.start) : raw.slice(tok.end);
		const validOuterClose =
			isOnlyKnownAgyTrailer(afterToBoundary) || (!hasLaterClose && isOnlyKnownAgyTrailer(raw.slice(tok.end)));

		if (!validOuterClose && hasLaterClose) {
			continue;
		}
		if (!validOuterClose && !hasLaterClose && !nextOpen) {
			// User wrote `<USER_REQUEST>...</USER_REQUEST>` followed by ordinary prose, not an AGY trailer.
			return stripTrailingMetaWithoutWrapper ? stripTrailingKnownAgyMetadata(raw) : raw.trim();
		}
		const body = trimSingleBoundaryNewline(raw.slice(blockStart, tok.start));
		if (body) extracted.push(body);
		depth = 0;
		blockStart = -1;
	}

	if (depth > 0 && blockStart >= 0) {
		const body = trimSingleBoundaryNewline(stripTrailingKnownAgyMetadata(raw.slice(blockStart)));
		if (body) extracted.push(body);
	}

	if (extracted.length > 0) {
		return extracted.join("\n\n");
	}

	const strippedAll = stripTrailingKnownAgyMetadata(raw.replace(/<\/?USER_REQUEST>/gi, ""));
	if (/^Comments on artifact URI:/i.test(strippedAll)) return "";
	return strippedAll;
}

export function cleanMessageText(raw: string): string {
	let text = /<USER_REQUEST>/i.test(raw) ? extractAgyUserText(raw, false) : raw.trim();
	if (!text) return "";
	// Drop injected system wrappers & compaction summaries so FTS stays high-signal
	if (
		text.startsWith("[CONTEXT COMPACTION") ||
		text.startsWith("[CONTEXT SUMMARY]:") ||
		text.startsWith("# AGENTS.md instructions") ||
		text.startsWith("<environment_context>") ||
		text.startsWith("<local-command-caveat>") ||
		text.startsWith("<command-name>") ||
		text.startsWith("<SYSTEM_MESSAGE>")
	) {
		return "";
	}
	text = redactSecrets(text);
	if (text.length > MAX_STORED_MSG_CHARS) {
		const cpCount = [...text].length;
		if (cpCount > MAX_STORED_MSG_CHARS) {
			text = `${sliceCodePoints(text, 0, MAX_STORED_MSG_CHARS)}…[truncated]`;
		}
	}
	return text;
}

export function makeAnchorExcerpt(text: string): string {
	const flat = text.replace(/\s+/g, " ").trim();
	if (flat.length <= ANCHOR_MSG_CAP) return flat;
	return `${flat.slice(0, ANCHOR_MSG_CAP)}…`;
}

export function isTempDirectory(dir: string): boolean {
	const normalized = dir.trim().replace(/\\/g, "/");
	if (!normalized) return false;
	return (
		/^\/(?:private\/)?(?:tmp|var\/folders)(?:\/|$)/i.test(normalized) ||
		/\/appdata\/local\/temp(?:\/|$)/i.test(normalized) ||
		/^[a-z]:\/(?:windows\/)?temp(?:\/|$)/i.test(normalized)
	);
}

export function isTempEncodedDirName(name: string): boolean {
	const trimmed = name.trim();
	return (
		/^-(?:private-)?(?:tmp|var-folders)(?:-|$)/i.test(trimmed) ||
		/^[a-z]--.*-appdata-local-temp(?:-|$)/i.test(trimmed) ||
		/^[a-z]--(?:windows-)?temp(?:-|$)/i.test(trimmed)
	);
}

export function deriveProjectFromPath(
	cwdOrDir: string,
	worktreeSuffixes: readonly string[] = DEFAULT_WORKTREE_SUFFIXES,
	workspaceRoots: readonly string[] = DEFAULT_WORKSPACE_ROOTS,
	projectAliases: Readonly<Record<string, string>> = {},
	projectCache?: Map<string, string>,
	homeDir = homedir(),
): string {
	const raw = cwdOrDir.trim();
	if (!raw) return "global";
	const cached = projectCache?.get(raw);
	if (cached !== undefined) return cached;

	const finish = (key: string): string => {
		projectCache?.set(raw, key);
		return key;
	};

	const rootNames = new Set(workspaceRoots.map(r => r.toLowerCase()));
	const home = isWindowsDrivePath(homeDir) && process.platform !== "win32"
		? homeDir.replaceAll("\\", "/").replace(/\/+$/, "")
		: resolve(homeDir);
	const normHome = normalizePathForCompare(home);

	if (isAbsolute(raw) || isWindowsDrivePath(raw)) {
		const isWinForeign = isWindowsDrivePath(raw) && process.platform !== "win32";
		const resolved = isWinForeign ? raw.replaceAll("\\", "/").replace(/\/+$/, "") : resolve(raw);
		const normResolved = normalizePathForCompare(resolved);
		if (normResolved === normHome || isHarnessInternalDir(resolved, home)) {
			if (isWinForeign || !existsSync(join(resolved, ".git"))) return finish("global");
		}
		for (const r of rootNames) {
			const rootPath = isWinForeign || isWindowsDrivePath(home) ? `${home.replaceAll("\\", "/").replace(/\/+$/, "")}/${r}` : join(home, r);
			if (normResolved === normalizePathForCompare(rootPath)) return finish("global");
		}
		if (!isWinForeign && !existsSync(resolved)) {
			const repo = findRemovedWorktreeRepo(resolved, workspaceRoots, home);
			if (repo) {
				const key = deriveProjectFromPath(repo, worktreeSuffixes, workspaceRoots, projectAliases, projectCache, homeDir);
				if (key !== "global") return finish(key);
			}
		}
		// Unify indexing with live query resolution whenever the directory still exists on disk.
		if (!isWinForeign && existsSync(resolved)) {
			const id = resolveProjectIdentity(resolved, workspaceRoots, projectAliases, worktreeSuffixes, home);
			return finish(id.projectKey ?? "global");
		}
		const origBase = basename(resolved.replaceAll("\\", "/")).trim();
		const lower = origBase.toLowerCase();
		const homeBase = basename(home.replaceAll("\\", "/")).toLowerCase();
		if (!lower || rootNames.has(lower) || lower === homeBase) {
			return finish("global");
		}
		const stripped = stripWorktreeSuffix(lower, worktreeSuffixes);
		if (stripped !== lower && !rootNames.has(stripped)) {
			return finish(disambiguateNonGitProjectKey(resolved, stripped, home, rootNames));
		}
		if (!isWinForeign) {
			let dash = origBase.lastIndexOf("-");
			while (dash > 0) {
				const prefixOrig = origBase.slice(0, dash);
				const prefix = prefixOrig.toLowerCase();
				if (existsSync(join(dirname(resolved), prefix)) || existsSync(join(dirname(resolved), prefixOrig))) {
					return finish(disambiguateNonGitProjectKey(resolved, prefix, home, rootNames));
				}
				dash = origBase.lastIndexOf("-", dash - 1);
			}
		}
		return finish(disambiguateNonGitProjectKey(resolved, lower, home, rootNames));
	}

	let seg = basename(raw.replace(/[/\\]+$/, ""));
	if (seg.startsWith("-") || /^[a-z]--/i.test(seg)) {
		for (const root of rootNames) {
			const marker = `-${root}-`;
			if (seg.toLowerCase().includes(marker)) {
				const idx = seg.toLowerCase().lastIndexOf(marker);
				seg = seg.slice(idx + marker.length);
				break;
			}
		}
	} else if (seg.startsWith("--") && seg.endsWith("--")) {
		seg = seg.slice(2, -2).split("-").pop() ?? seg;
	}
	const lower = seg.trim().toLowerCase();
	if (!lower || rootNames.has(lower) || lower === basename(home.replaceAll("\\", "/")).toLowerCase()) {
		return finish("global");
	}
	const stripped = stripWorktreeSuffix(lower, worktreeSuffixes);
	if (stripped !== lower && !rootNames.has(stripped)) {
		return finish(stripped);
	}
	return finish(lower);
}

/**
 * Infer the project from the workspace path a conversation mentions most (at least 3 times),
 * e.g. `/Users/me/workspace/clue/src/...` → `clue`.
 */
export function inferProjectFromMentions(
	messages: readonly ParsedMessage[],
	opts?: ProjectDerivationOptions,
): string {
	const workspaceRoots = opts?.workspaceRoots ?? DEFAULT_WORKSPACE_ROOTS;
	const rootAlt = workspaceRoots.map(r => r.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
	const re = new RegExp(`(?:(?:/Users|/home)/[^/\\s]+|[A-Za-z]:[/\\\\]Users[/\\\\][^/\\\\\\s]+)[/\\\\](?:${rootAlt})[/\\\\][^/\\\\\\s"'\`)<>]+`, "gi");
	const counts = new Map<string, number>();
	for (const msg of messages) {
		for (const m of msg.content.matchAll(re)) {
			// `~/workspace/resume.pdf` names a file, not a project directory.
			if (/\.[a-z0-9]{1,6}$/i.test(m[0])) continue;
			counts.set(m[0], (counts.get(m[0]) ?? 0) + 1);
		}
	}
	const byProject = new Map<string, number>();
	for (const [path, n] of counts) {
		const key = deriveProjectFromPath(
			path,
			opts?.worktreeSuffixes,
			opts?.workspaceRoots,
			opts?.projectAliases,
			opts?.projectCache,
			opts?.homeDir,
		);
		byProject.set(key, (byProject.get(key) ?? 0) + n);
	}
	const [best, n] = [...byProject].sort((a, b) => b[1] - a[1])[0] ?? ["global", 0];
	return n >= 3 ? best : "global";
}

export function extractTextFromContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (typeof block === "string") {
			parts.push(block);
		} else if (block && typeof block === "object") {
			const b = block as Record<string, unknown>;
			if ((b.type === "text" || b.type === "input_text" || b.type === "output_text") && typeof b.text === "string") {
				parts.push(b.text);
			}
		}
	}
	return parts.join("\n");
}

export function walkFiles(dir: string, matcher: (name: string) => boolean, maxDepth = 5, depth = 0): string[] {
	const out: string[] = [];
	if (depth > maxDepth) return out;
	let entries;
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return out;
	}
	for (const ent of entries) {
		// Session folders hold thousands of other artifacts; build a path only for entries that are used.
		if (ent.isDirectory()) {
			if (depth < maxDepth) out.push(...walkFiles(join(dir, ent.name), matcher, maxDepth, depth + 1));
		} else if (matcher(ent.name) && ent.isFile()) {
			out.push(join(dir, ent.name));
		}
	}
	return out;
}

export function readLinesFlexible(filePath: string): string[] {
	const buf = readFileSync(filePath);
	const raw = filePath.endsWith(".zst")
		? new TextDecoder().decode(zstdDecompressSync(buf))
		: buf.toString("utf8");
	return raw.split("\n");
}

export function scopedEnvDir(envName: string, homeDir: string): string | null {
	const raw = process.env[envName]?.trim();
	if (!raw) return null;
	return isSameOrSubPath(raw, homeDir, process.platform === "win32") ? raw : null;
}

export function editorGlobalStoragePaths(homeDir: string, apps: readonly string[] = ["Code", "Cursor"]): string[] {
	if (process.platform === "win32") {
		const appData = scopedEnvDir("APPDATA", homeDir) || join(homeDir, "AppData", "Roaming");
		return apps.map(app => join(appData, app, "User", "globalStorage"));
	}
	if (process.platform === "darwin") {
		return apps.map(app => join(homeDir, "Library", "Application Support", app, "User", "globalStorage"));
	}
	const configBase = scopedEnvDir("XDG_CONFIG_HOME", homeDir) || join(homeDir, ".config");
	return apps.map(app => join(configBase, app, "User", "globalStorage"));
}

export function normalizeIsoTimestamp(value: unknown, fallbackMs: number): string {
	if (typeof value === "number" && Number.isFinite(value)) {
		const ms = value > 1e12 ? value : value > 1e9 ? value * 1000 : value;
		const d = new Date(ms);
		return Number.isNaN(d.getTime()) ? new Date(fallbackMs).toISOString() : d.toISOString();
	}
	if (typeof value === "string") {
		const trimmed = value.trim();
		if (!trimmed) return new Date(fallbackMs).toISOString();
		if (/^\d+(?:\.\d+)?$/.test(trimmed)) return normalizeIsoTimestamp(Number(trimmed), fallbackMs);
		const d = Date.parse(trimmed);
		if (!Number.isNaN(d)) return new Date(d).toISOString();
	}
	return new Date(fallbackMs).toISOString();
}

export interface BuildParsedSessionInput {
	sourceKey: string;
	id: string;
	harness: RecallHarness;
	sourcePath: string;
	mtimeMs: number;
	sizeBytes: number;
	messages: ReadonlyArray<{ role: "user" | "assistant"; ts?: string; content: string }>;
	cwd?: string;
	project?: string;
	projectPath?: string;
	title?: string;
	fallbackTitle?: string;
	startedAt?: string;
	updatedAt?: string;
	isNoise?: boolean;
	opts?: ProjectDerivationOptions;
	inferFromMentionsWhenNoCwd?: boolean;
}

export function buildParsedSession(input: BuildParsedSessionInput): ParsedSession | null {
	const messages: ParsedMessage[] = [];
	let firstUserMsg = "";
	let lastUserMsg = "";
	let title = input.title ?? "";
	let startedAt = input.startedAt ?? "";
	let updatedAt = input.updatedAt ?? "";
	for (const raw of input.messages) {
		const content = cleanMessageText(raw.content ?? "");
		if (!content) continue;
		const ts = raw.ts ?? "";
		if (!startedAt && ts) startedAt = ts;
		if (ts) updatedAt = ts;
		if (raw.role === "user") {
			const excerpt = makeAnchorExcerpt(content);
			if (!firstUserMsg) firstUserMsg = excerpt;
			lastUserMsg = excerpt;
			if (!title) title = content.replace(/\s+/g, " ").slice(0, 90);
		}
		messages.push({ seq: messages.length + 1, role: raw.role, ts, content });
	}
	if (messages.length === 0) return null;
	const cwd = input.cwd ?? "";
	const fallbackIso = new Date(input.mtimeMs).toISOString();
	const project =
		input.project ??
		(input.inferFromMentionsWhenNoCwd && !cwd
			? inferProjectFromMentions(messages, input.opts)
			: deriveProjectFromPath(
					input.projectPath ?? cwd,
					input.opts?.worktreeSuffixes,
					input.opts?.workspaceRoots,
					input.opts?.projectAliases,
					input.opts?.projectCache,
					input.opts?.homeDir,
				));
	const isNoise = (input.isNoise ?? false) || isTempDirectory(cwd);
	return {
		sourceKey: input.sourceKey,
		id: input.id,
		harness: input.harness,
		project,
		cwd,
		title: title || input.fallbackTitle || basename(input.sourcePath),
		firstUserMsg,
		lastUserMsg,
		sourcePath: input.sourcePath,
		startedAt: startedAt || fallbackIso,
		updatedAt: updatedAt || startedAt || fallbackIso,
		isNoise,
		mtimeMs: input.mtimeMs,
		sizeBytes: input.sizeBytes,
		messages,
	};
}
