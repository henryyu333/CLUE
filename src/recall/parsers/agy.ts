import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { t } from "../../core/i18n.ts";
import { isSameOrSubPath, isWindowsDrivePath, normalizePathForCompare } from "../../core/project.ts";
import { redactSecrets } from "../../core/security.ts";
import { openSqliteReadOnlySafe } from "../../core/sqlite.ts";
import { sliceCodePoints } from "../../core/text.ts";
import {
	cleanMessageText,
	deriveProjectFromPath,
	extractAgyUserText,
	inferProjectFromMentions,
	isTempDirectory,
	makeAnchorExcerpt,
	normalizeIsoTimestamp,
	readLinesFlexible,
} from "./common.ts";
export { extractAgyUserText };
import type {
	HarnessLogParser,
	ParsedMessage,
	ParsedSession,
	ProjectDerivationOptions,
	SourceUnit,
	ToolTraceEntry,
} from "./types.ts";

const AGY_MODE_DIRS = ["antigravity-cli", "antigravity-acp", "antigravity", "antigravity-ide"] as const;
const FULL_TRANSCRIPT = "transcript_full.jsonl";
const COMPACT_TRANSCRIPT = "transcript.jsonl";
const ANNOTATION_TITLE_RE = /^title:\s*"((?:[^"\\]|\\.)*)"/m;
const AGY_BOOKKEEPING_HEADER_RE = /^(?:(?:Step Id: \d+\r?\n)?Created At: [^\r\n]*\r?\n(?:Completed At: [^\r\n]*\r?\n)?)+/;
const AGY_ERROR_STATUSES: Record<string, true> = {
	ERROR: true,
	INVALID: true,
	CANCELED: true,
	INTERRUPTED: true,
};

export interface AgyRootSource {
	root: string;
	modeName: string;
	priority: number;
}

export interface AgySummaryMetadata {
	conversationId: string;
	title: string;
	workspaceUrisRaw: string;
	lastModifiedMs: number;
	parentConversationId: string;
	stepCount: number;
	appDataDir: string;
}

export interface AgyTranscriptStat {
	path: string;
	tier: 1 | 2 | 3;
	mtimeMs: number;
	sizeBytes: number;
	isDirectory: boolean;
}

type JsonObject = Record<string, unknown>;

function asObject(value: unknown): JsonObject | null {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : null;
}

function cleanSingleLine(value: string | undefined): string {
	return (value ?? "").replace(/\s+/g, " ").trim();
}

/**
 * Strip AGY's repeated bookkeeping headers (`Step Id:`, `Created At:`, `Completed At:`)
 * from a tool output payload.
 */
export function stripAgyToolOutputHeader(text: string): string {
	return text.replace(AGY_BOOKKEEPING_HEADER_RE, "");
}

/**
 * Pure cross-platform parser for `file://` workspace URIs stored in AGY's `conversation_summaries.db`.
 * Correctly handles Windows drive letters (including `%3A` encoded colons), UNC shares,
 * `file://localhost/...`, UTF-8 CJK percent-encoding, and spaces on both macOS and Windows.
 */
export function parseAgyFileUri(rawUri: string, platform: string = process.platform): string | null {
	const trimmed = rawUri.trim();
	if (!trimmed || !/^file:/i.test(trimmed)) return null;

	let host = "";
	let rawPath = "";
	try {
		const url = new URL(trimmed);
		if (url.protocol.toLowerCase() !== "file:") return null;
		host = url.hostname;
		rawPath = url.pathname;
	} catch {
		const m = /^file:\/\/([^/?#]*)(\/[^?#]*)?/i.exec(trimmed);
		if (!m) return null;
		host = m[1] ?? "";
		rawPath = m[2] ?? "";
	}

	let decoded: string;
	try {
		decoded = decodeURIComponent(rawPath);
	} catch {
		// Safe fallback for malformed percent-encoding: decode valid UTF-8 sequences only.
		decoded = rawPath.replace(/(?:%[0-9A-Fa-f]{2})+/g, seq => {
			try {
				return decodeURIComponent(seq);
			} catch {
				return seq;
			}
		});
	}

	if (!decoded) return null;

	// Windows UNC share: `file://server/share/path`
	if (host && host.toLowerCase() !== "localhost") {
		const cleanPath = decoded.replace(/^\/+/, "");
		const unc = platform === "win32" ? `\\\\${host}\\${cleanPath.replaceAll("/", "\\")}` : `//${host}/${cleanPath}`;
		return unc.replace(/[/\\]+$/, "") || unc;
	}

	// Windows drive path: `/C:/Users/...` or `/c:/Users/...` (including after `%3A` decode)
	const winDrive = /^\/([a-zA-Z]:)(?:\/(.*))?$/.exec(decoded);
	if (winDrive) {
		const drive = winDrive[1]!.toUpperCase();
		const rest = (winDrive[2] ?? "").replace(/\/+$/, "");
		if (platform === "win32") {
			return rest ? `${drive}\\${rest.replaceAll("/", "\\")}` : `${drive}\\`;
		}
		return rest ? `${drive}/${rest}` : `${drive}/`;
	}

	// POSIX path
	const cleanPosix = decoded.replace(/\/+$/, "") || "/";
	return cleanPosix;
}

function hasHiddenPathSegment(p: string): boolean {
	const segs = p.replaceAll("\\", "/").split("/").filter(Boolean);
	return segs.some(seg => seg.startsWith("."));
}

/**
 * Select the best local workspace `cwd` from AGY's `workspace_uris` column (JSON array of URIs).
 * Prefers the first URI; if the first URI maps to `"global"` (e.g., `$HOME` or `~/workspace`),
 * checks subsequent URIs for a concrete non-hidden project workspace.
 */
export function selectAgyWorkspaceCwd(rawWorkspaceUris: string, opts?: ProjectDerivationOptions): string {
	const trimmed = rawWorkspaceUris.trim();
	if (!trimmed) return "";
	let uris: string[] = [];
	if (trimmed.startsWith("[")) {
		try {
			const parsed = JSON.parse(trimmed) as unknown;
			if (Array.isArray(parsed)) {
				uris = parsed.filter((u): u is string => typeof u === "string" && u.trim().length > 0);
			}
		} catch {
			return "";
		}
	} else if (/^file:/i.test(trimmed)) {
		uris = [trimmed];
	}

	const paths: string[] = [];
	for (const uri of uris) {
		const localPath = parseAgyFileUri(uri);
		if (localPath) paths.push(localPath);
	}
	if (paths.length === 0) return "";
	if (paths.length === 1) return paths[0]!;

	const derive = (p: string) =>
		deriveProjectFromPath(
			p,
			opts?.worktreeSuffixes,
			opts?.workspaceRoots,
			opts?.projectAliases,
			opts?.projectCache,
			opts?.homeDir,
		);

	const first = paths[0]!;
	if (isTempDirectory(first)) return first;
	const firstKey = derive(first);
	if (firstKey !== "global") return first;

	for (let i = 1; i < paths.length; i++) {
		const candidate = paths[i]!;
		if (isTempDirectory(candidate) || hasHiddenPathSegment(candidate)) continue;
		if (derive(candidate) !== "global") return candidate;
	}
	return first;
}

function resolveOptionalAgyEnvDir(envName: string, homeDir: string): string | null {
	const raw = process.env[envName]?.trim();
	if (!raw) return null;
	if (isSameOrSubPath(raw, homeDir, process.platform === "win32")) return raw;
	// Allow intentional custom data directories outside $HOME (e.g. D:\agy-data) during normal
	// runtime, while blocking leaked host env vars in isolated temp/fake-home tests.
	const sameAsRealHome = normalizePathForCompare(homeDir) === normalizePathForCompare(homedir());
	if (sameAsRealHome && !isTempDirectory(homeDir)) return raw;
	return null;
}

/**
 * Discover all Antigravity app data roots for CLI, Desktop, ACP, IDE, and custom env overrides.
 */
export function discoverAgyRoots(homeDir = homedir()): AgyRootSource[] {
	const roots: AgyRootSource[] = [];
	const seen = new Set<string>();
	const addRoot = (rootPath: string, modeName: string, priority: number) => {
		const resolved = isWindowsDrivePath(rootPath) && process.platform !== "win32" ? rootPath : resolve(rootPath);
		const normKey = normalizePathForCompare(resolved);
		if (seen.has(normKey)) return;
		if (!existsSync(resolved)) return;
		seen.add(normKey);
		roots.push({ root: resolved, modeName, priority });
	};

	const customAppData = resolveOptionalAgyEnvDir("ANTIGRAVITY_APP_DATA_DIR", homeDir);
	if (customAppData) {
		const modeName = basename(customAppData.replaceAll("\\", "/")) || "antigravity";
		const idx = (AGY_MODE_DIRS as readonly string[]).indexOf(modeName);
		addRoot(customAppData, modeName, idx >= 0 ? idx : 0);
	}

	const geminiDirs: string[] = [];
	const customGeminiDir = resolveOptionalAgyEnvDir("ANTIGRAVITY_GEMINI_DIR", homeDir);
	if (customGeminiDir) geminiDirs.push(customGeminiDir);
	geminiDirs.push(join(homeDir, ".gemini"));

	for (const geminiDir of geminiDirs) {
		for (const [priority, mode] of AGY_MODE_DIRS.entries()) {
			addRoot(join(geminiDir, mode), mode, priority);
		}
	}

	return roots;
}

function parseTimestampMs(raw: unknown): number {
	if (typeof raw === "number" && Number.isFinite(raw)) {
		return raw > 1e12 ? Math.floor(raw) : raw > 1e9 ? Math.floor(raw * 1000) : 0;
	}
	if (typeof raw === "string" && raw.trim()) {
		const trimmed = raw.trim();
		// AGY SQLite often stores `2026-12-20 20:28:57.931867+00:00`
		const normalized = trimmed.includes(" ") && !trimmed.includes("T") ? trimmed.replace(" ", "T") : trimmed;
		const parsed = Date.parse(normalized);
		if (Number.isFinite(parsed)) return parsed;
	}
	return 0;
}

function readSummariesFromRoot(rootSource: AgyRootSource): AgySummaryMetadata[] {
	const dbPath = join(rootSource.root, "conversation_summaries.db");
	if (!existsSync(dbPath)) return [];
	let db;
	try {
		db = openSqliteReadOnlySafe(dbPath);
	} catch {
		return [];
	}
	try {
		const cols = new Set(
			(db.query("PRAGMA table_info(conversation_summaries)").all() as Array<{ name?: unknown }>).map(c =>
				String(c.name ?? "").toLowerCase(),
			),
		);
		if (!cols.has("conversation_id")) return [];

		const sel = (col: string, fallbackSql: string) => (cols.has(col) ? col : `${fallbackSql} AS ${col}`);
		const sql = `SELECT
			conversation_id,
			${sel("title", "''")},
			${sel("workspace_uris", "''")},
			${sel("last_modified_time", "''")},
			${sel("parent_conversation_id", "''")},
			${sel("step_count", "0")},
			${sel("app_data_dir", "''")}
		FROM conversation_summaries`;

		const rows = db.query(sql).all() as Array<{
			conversation_id: unknown;
			title: unknown;
			workspace_uris: unknown;
			last_modified_time: unknown;
			parent_conversation_id: unknown;
			step_count: unknown;
			app_data_dir: unknown;
		}>;

		const out: AgySummaryMetadata[] = [];
		for (const row of rows) {
			const conversationId = typeof row.conversation_id === "string" ? row.conversation_id.trim() : "";
			if (!conversationId) continue;
			out.push({
				conversationId,
				title: cleanSingleLine(typeof row.title === "string" ? row.title : ""),
				workspaceUrisRaw: typeof row.workspace_uris === "string" ? row.workspace_uris.trim() : "",
				lastModifiedMs: parseTimestampMs(row.last_modified_time),
				parentConversationId:
					typeof row.parent_conversation_id === "string" ? row.parent_conversation_id.trim() : "",
				stepCount: typeof row.step_count === "number" && Number.isFinite(row.step_count) ? row.step_count : 0,
				appDataDir: typeof row.app_data_dir === "string" ? row.app_data_dir.trim() : "",
			});
		}
		return out;
	} catch {
		// Gracefully degrade if database is locked, malformed, or incompatible.
		return [];
	} finally {
		db.close();
	}
}

function mergeSummaryRows(roots: readonly AgyRootSource[]): Map<string, AgySummaryMetadata> {
	const merged = new Map<string, { meta: AgySummaryMetadata; nativeOwner: boolean; rootPriority: number }>();

	for (const rootSource of roots) {
		const rows = readSummariesFromRoot(rootSource);
		for (const row of rows) {
			const nativeOwner = row.appDataDir !== "" && row.appDataDir.toLowerCase() === rootSource.modeName.toLowerCase();
			const existing = merged.get(row.conversationId);
			if (!existing) {
				merged.set(row.conversationId, { meta: { ...row }, nativeOwner, rootPriority: rootSource.priority });
				continue;
			}
			const prev = existing.meta;
			const incomingFresher =
				row.lastModifiedMs > prev.lastModifiedMs ||
				(row.lastModifiedMs === prev.lastModifiedMs &&
					((nativeOwner && !existing.nativeOwner) ||
						(nativeOwner === existing.nativeOwner &&
							(row.stepCount > prev.stepCount ||
								(row.stepCount === prev.stepCount && rootSource.priority < existing.rootPriority)))));

			if (incomingFresher) {
				merged.set(row.conversationId, {
					meta: {
						conversationId: row.conversationId,
						title: row.title || prev.title,
						workspaceUrisRaw: row.workspaceUrisRaw || prev.workspaceUrisRaw,
						lastModifiedMs: Math.max(row.lastModifiedMs, prev.lastModifiedMs),
						parentConversationId: row.parentConversationId || prev.parentConversationId,
						stepCount: Math.max(row.stepCount, prev.stepCount),
						appDataDir: row.appDataDir || prev.appDataDir,
					},
					nativeOwner: nativeOwner || existing.nativeOwner,
					rootPriority: Math.min(rootSource.priority, existing.rootPriority),
				});
			} else {
				// Backfill missing fields from secondary cross-indexed DB.
				if (!prev.title && row.title) prev.title = row.title;
				if (!prev.workspaceUrisRaw && row.workspaceUrisRaw) prev.workspaceUrisRaw = row.workspaceUrisRaw;
				if (!prev.parentConversationId && row.parentConversationId) prev.parentConversationId = row.parentConversationId;
				if (row.stepCount > prev.stepCount) prev.stepCount = row.stepCount;
			}
		}
	}

	const result = new Map<string, AgySummaryMetadata>();
	for (const [id, entry] of merged) result.set(id, entry.meta);
	return result;
}

function readAnnotationTitle(root: string, conversationId: string): string {
	const annPath = join(root, "annotations", `${conversationId}.pbtxt`);
	if (!existsSync(annPath)) return "";
	try {
		const text = readFileSync(annPath, "utf8");
		const quoted = ANNOTATION_TITLE_RE.exec(text)?.[1];
		if (quoted === undefined) return "";
		try {
			return cleanSingleLine(JSON.parse(`"${quoted}"`) as string);
		} catch {
			return cleanSingleLine(quoted);
		}
	} catch {
		return "";
	}
}

function readHistoryWorkspaces(root: string): Map<string, string> {
	const out = new Map<string, string>();
	const histPath = join(root, "history.jsonl");
	if (!existsSync(histPath)) return out;
	try {
		for (const line of readFileSync(histPath, "utf8").split(/\r?\n/)) {
			if (!line.trim()) continue;
			let obj: JsonObject | null;
			try {
				obj = asObject(JSON.parse(line));
			} catch {
				continue;
			}
			if (!obj) continue;
			const id = typeof obj.conversationId === "string" ? obj.conversationId.trim() : "";
			const ws = typeof obj.workspace === "string" ? obj.workspace.trim() : "";
			if (id && ws && !out.has(id)) out.set(id, ws);
		}
	} catch {
		// ignore unreadable history.jsonl
	}
	return out;
}

function listChunkJsonlFiles(chunksDir: string): string[] {
	if (!existsSync(chunksDir)) return [];
	try {
		return readdirSync(chunksDir, { withFileTypes: true })
			.filter(ent => ent.isFile() && ent.name.endsWith(".jsonl"))
			.map(ent => ent.name)
			.sort()
			.map(name => join(chunksDir, name));
	} catch {
		return [];
	}
}

/**
 * Stat either a single AGY transcript file or a `chunks/transcript_full` directory.
 * Returns null if empty or unreadable.
 */
export function statAgyTranscriptTarget(targetPath: string): { mtimeMs: number; sizeBytes: number; isDirectory: boolean } | null {
	try {
		const st = statSync(targetPath);
		if (st.isFile()) {
			if (st.size === 0) return null;
			return { mtimeMs: Math.floor(st.mtimeMs), sizeBytes: st.size, isDirectory: false };
		}
		if (st.isDirectory()) {
			const files = listChunkJsonlFiles(targetPath);
			let maxMtime = 0;
			let totalSize = 0;
			for (const file of files) {
				try {
					const fst = statSync(file);
					if (!fst.isFile() || fst.size === 0) continue;
					maxMtime = Math.max(maxMtime, Math.floor(fst.mtimeMs));
					totalSize += fst.size;
				} catch {
					// skip vanished chunk
				}
			}
			if (totalSize === 0) return null;
			return { mtimeMs: maxMtime, sizeBytes: totalSize, isDirectory: true };
		}
		return null;
	} catch {
		return null;
	}
}

function agyTranscriptCandidatePaths(logsDir: string): Array<{ path: string; tier: 1 | 2 | 3 }> {
	return [
		{ path: join(logsDir, FULL_TRANSCRIPT), tier: 3 },
		{ path: join(logsDir, "chunks", "transcript_full"), tier: 2 },
		{ path: join(logsDir, COMPACT_TRANSCRIPT), tier: 1 },
	];
}

function resolveBestTranscriptInLogsDir(logsDir: string): AgyTranscriptStat | null {
	for (const candidate of agyTranscriptCandidatePaths(logsDir)) {
		const st = statAgyTranscriptTarget(candidate.path);
		if (!st) continue;
		return {
			path: candidate.path,
			tier: candidate.tier,
			mtimeMs: st.mtimeMs,
			sizeBytes: st.sizeBytes,
			isDirectory: st.isDirectory,
		};
	}
	return null;
}

/**
 * Read raw JSONL lines from an AGY transcript file or chunk directory (never both).
 */
export function readAgyTranscriptLines(targetPath: string): string[] {
	try {
		const st = statSync(targetPath);
		if (st.isDirectory()) {
			const lines: string[] = [];
			for (const file of listChunkJsonlFiles(targetPath)) {
				try {
					lines.push(...readLinesFlexible(file));
				} catch {
					// skip unreadable chunk
				}
			}
			return lines;
		}
		if (st.isFile()) {
			return readLinesFlexible(targetPath);
		}
		return [];
	} catch {
		return [];
	}
}

/**
 * Parse JSONL lines into AGY step objects, ordering by `step_index` and keeping the latest
 * record when the same `step_index` appears multiple times (parallel/re-logged completions).
 */
export function parseAndOrderAgySteps(lines: readonly string[]): JsonObject[] {
	const parsed: JsonObject[] = [];
	for (const line of lines) {
		if (!line.trim()) continue;
		try {
			const obj = asObject(JSON.parse(line));
			if (obj) parsed.push(obj);
		} catch {
			// Ignore partially written / truncated trailing JSON lines.
		}
	}
	if (parsed.length === 0) return parsed;

	const allIndexed = parsed.every(step => typeof step.step_index === "number" && Number.isInteger(step.step_index));
	if (allIndexed) {
		const byIndex = new Map<number, JsonObject>();
		for (const step of parsed) {
			byIndex.set(step.step_index as number, step);
		}
		return [...byIndex.values()].sort((a, b) => (a.step_index as number) - (b.step_index as number));
	}

	// Mixed fallback: deduplicate steps that carry an integer `step_index` (keep last), preserving relative order.
	const lastPosByIndex = new Map<number, number>();
	for (let i = 0; i < parsed.length; i++) {
		const idx = parsed[i]!.step_index;
		if (typeof idx === "number" && Number.isInteger(idx)) lastPosByIndex.set(idx, i);
	}
	return parsed.filter((step, i) => {
		const idx = step.step_index;
		if (typeof idx !== "number" || !Number.isInteger(idx)) return true;
		return lastPosByIndex.get(idx) === i;
	});
}

function loadStepsWithFallback(primaryPath: string, logsDir?: string): { steps: JsonObject[]; usedPath: string } {
	const candidates = [primaryPath];
	if (logsDir) {
		for (const c of agyTranscriptCandidatePaths(logsDir)) {
			if (c.path !== primaryPath) candidates.push(c.path);
		}
	}
	for (const candidate of candidates) {
		const lines = readAgyTranscriptLines(candidate);
		if (lines.length === 0) continue;
		const steps = parseAndOrderAgySteps(lines);
		if (steps.length > 0) return { steps, usedPath: candidate };
	}
	return { steps: [], usedPath: primaryPath };
}

function metadataFingerprint(meta: {
	title: string;
	workspaceUrisRaw: string;
	parentConversationId: string;
	historyWorkspace: string;
}): string {
	const payload = `${meta.title}\0${meta.workspaceUrisRaw}\0${meta.parentConversationId}\0${meta.historyWorkspace}`;
	if (payload === "\0\0\0") return "";
	return createHash("sha1").update(payload).digest("hex").slice(0, 10);
}

function shouldReplaceCandidate(
	current: { transcript: AgyTranscriptStat; rootPriority: number },
	incoming: { transcript: AgyTranscriptStat; rootPriority: number },
): boolean {
	if (incoming.transcript.tier !== current.transcript.tier) {
		return incoming.transcript.tier > current.transcript.tier;
	}
	// If one copy was genuinely updated more recently (>1s gap), prefer the fresher transcript.
	if (Math.abs(incoming.transcript.mtimeMs - current.transcript.mtimeMs) > 1000) {
		return incoming.transcript.mtimeMs > current.transcript.mtimeMs;
	}
	return incoming.rootPriority < current.rootPriority;
}

interface AgyUnitMeta {
	conversationId: string;
	logsDir: string;
	title: string;
	workspaceUrisRaw: string;
	parentConversationId: string;
	historyWorkspace: string;
	summaryLastModifiedMs: number;
}

export function discoverAgyUnits(homeDir = homedir()): SourceUnit[] {
	const roots = discoverAgyRoots(homeDir);
	if (roots.length === 0) return [];

	const summaries = mergeSummaryRows(roots);
	const historyByRoot = new Map<string, Map<string, string>>();
	const getHistory = (root: string): Map<string, string> => {
		let m = historyByRoot.get(root);
		if (!m) {
			m = readHistoryWorkspaces(root);
			historyByRoot.set(root, m);
		}
		return m;
	};

	const bestByConversation = new Map<
		string,
		{
			rootSource: AgyRootSource;
			logsDir: string;
			transcript: AgyTranscriptStat;
		}
	>();

	for (const rootSource of roots) {
		const brainDir = join(rootSource.root, "brain");
		if (!existsSync(brainDir)) continue;
		let entries;
		try {
			entries = readdirSync(brainDir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const ent of entries) {
			if (!ent.isDirectory()) continue;
			const conversationId = ent.name;
			const logsDir = join(brainDir, conversationId, ".system_generated", "logs");
			const transcript = resolveBestTranscriptInLogsDir(logsDir);
			if (!transcript) continue;
			const existing = bestByConversation.get(conversationId);
			if (
				!existing ||
				shouldReplaceCandidate(
					{ transcript: existing.transcript, rootPriority: existing.rootSource.priority },
					{ transcript, rootPriority: rootSource.priority },
				)
			) {
				bestByConversation.set(conversationId, { rootSource, logsDir, transcript });
			}
		}
	}

	const units: SourceUnit[] = [];
	for (const [conversationId, chosen] of bestByConversation) {
		const summary = summaries.get(conversationId);
		let title = summary?.title ?? "";
		if (!title) {
			title = readAnnotationTitle(chosen.rootSource.root, conversationId);
			if (!title) {
				for (const r of roots) {
					if (r.root === chosen.rootSource.root) continue;
					title = readAnnotationTitle(r.root, conversationId);
					if (title) break;
				}
			}
		}
		const workspaceUrisRaw = summary?.workspaceUrisRaw ?? "";
		let historyWorkspace = "";
		if (!workspaceUrisRaw) {
			historyWorkspace = getHistory(chosen.rootSource.root).get(conversationId) ?? "";
			if (!historyWorkspace) {
				for (const r of roots) {
					if (r.root === chosen.rootSource.root) continue;
					const ws = getHistory(r.root).get(conversationId);
					if (ws) {
						historyWorkspace = ws;
						break;
					}
				}
			}
		}
		const parentConversationId = summary?.parentConversationId ?? "";
		const sig = metadataFingerprint({ title, workspaceUrisRaw, parentConversationId, historyWorkspace });
		const sourceKey = sig ? `agy:${chosen.transcript.path}#${sig}` : `agy:${chosen.transcript.path}`;

		const meta: AgyUnitMeta = {
			conversationId,
			logsDir: chosen.logsDir,
			title,
			workspaceUrisRaw,
			parentConversationId,
			historyWorkspace,
			summaryLastModifiedMs: summary?.lastModifiedMs ?? 0,
		};

		units.push({
			sourceKey,
			harness: "agy",
			path: chosen.transcript.path,
			mtimeMs: chosen.transcript.mtimeMs,
			sizeBytes: chosen.transcript.sizeBytes,
			meta: meta as unknown as Record<string, unknown>,
		});
	}

	return units;
}

export function parseAgyUnit(
	unit: SourceUnit,
	opts?: ProjectDerivationOptions,
): { sessions: ParsedSession[]; skippedSessions: number } {
	const meta = (unit.meta ?? {}) as Partial<AgyUnitMeta>;
	let conversationId = typeof meta.conversationId === "string" && meta.conversationId ? meta.conversationId : "";
	if (!conversationId) {
		const parts = unit.path.split(/[/\\]+/);
		const brainIdx = parts.lastIndexOf("brain");
		conversationId = brainIdx >= 0 && parts[brainIdx + 1] ? parts[brainIdx + 1]! : basename(unit.path);
	}

	const { steps, usedPath } = loadStepsWithFallback(unit.path, typeof meta.logsDir === "string" ? meta.logsDir : undefined);
	if (steps.length === 0) return { sessions: [], skippedSessions: 0 };

	const messages: ParsedMessage[] = [];
	let firstUserMsg = "";
	let lastUserMsg = "";
	let fallbackTitle = "";
	let startedAt = "";
	let updatedAt = "";

	const recordMsg = (role: "user" | "assistant", rawText: string, ts: string) => {
		const normalized = role === "user" ? extractAgyUserText(rawText) : rawText;
		const text = cleanMessageText(normalized);
		if (!text) return;
		if (!startedAt && ts) startedAt = ts;
		if (ts) updatedAt = ts;
		if (role === "user") {
			const excerpt = makeAnchorExcerpt(text);
			if (!firstUserMsg) firstUserMsg = excerpt;
			lastUserMsg = excerpt;
			if (!fallbackTitle) fallbackTitle = text.replace(/\s+/g, " ").slice(0, 90);
		}
		messages.push({ seq: messages.length + 1, role, ts: ts || "", content: text });
	};

	for (const step of steps) {
		const type = String(step.type ?? "");
		const ts = typeof step.created_at === "string" ? step.created_at : "";
		if (type === "USER_INPUT" && step.source === "USER_EXPLICIT") {
			recordMsg("user", String(step.content ?? ""), ts);
		} else if (type === "PLANNER_RESPONSE" && typeof step.content === "string" && step.content.trim()) {
			recordMsg("assistant", step.content, ts);
		}
	}

	if (messages.length === 0) return { sessions: [], skippedSessions: 0 };

	const workspaceUrisRaw = typeof meta.workspaceUrisRaw === "string" ? meta.workspaceUrisRaw : "";
	const historyWorkspace = typeof meta.historyWorkspace === "string" ? meta.historyWorkspace : "";
	let cwd = selectAgyWorkspaceCwd(workspaceUrisRaw, opts);
	if (!cwd && historyWorkspace) {
		cwd = /^file:/i.test(historyWorkspace) ? (parseAgyFileUri(historyWorkspace) ?? "") : historyWorkspace;
	}

	const project = cwd
		? deriveProjectFromPath(
				cwd,
				opts?.worktreeSuffixes,
				opts?.workspaceRoots,
				opts?.projectAliases,
				opts?.projectCache,
				opts?.homeDir,
			)
		: inferProjectFromMentions(messages, opts);

	const parentConversationId = typeof meta.parentConversationId === "string" ? meta.parentConversationId : "";
	const isNoise = Boolean(parentConversationId) || isTempDirectory(cwd);

	const title = cleanSingleLine(typeof meta.title === "string" ? meta.title : "") || fallbackTitle || basename(usedPath);
	const fallbackIso = new Date(unit.mtimeMs).toISOString();
	const summaryUpdatedIso =
		typeof meta.summaryLastModifiedMs === "number" && meta.summaryLastModifiedMs > 0
			? normalizeIsoTimestamp(meta.summaryLastModifiedMs, unit.mtimeMs)
			: "";
	const finalUpdatedAt =
		updatedAt && summaryUpdatedIso
			? Date.parse(summaryUpdatedIso) > Date.parse(updatedAt)
				? summaryUpdatedIso
				: updatedAt
			: updatedAt || summaryUpdatedIso || fallbackIso;

	const session: ParsedSession = {
		sourceKey: unit.sourceKey,
		id: `agy:${conversationId}`,
		harness: "agy",
		project,
		cwd,
		title,
		firstUserMsg,
		lastUserMsg,
		sourcePath: usedPath,
		startedAt: startedAt || fallbackIso,
		updatedAt: finalUpdatedAt,
		isNoise,
		mtimeMs: unit.mtimeMs,
		sizeBytes: unit.sizeBytes,
		messages,
		rawLines: steps,
	};

	return { sessions: [session], skippedSessions: 0 };
}

function decodeCompactToolArgs(value: unknown, compact: boolean): unknown {
	if (!compact) return value;
	const obj = asObject(value);
	if (!obj) return value;
	const out: JsonObject = {};
	for (const [key, raw] of Object.entries(obj)) {
		if (typeof raw !== "string") {
			out[key] = raw;
			continue;
		}
		try {
			out[key] = JSON.parse(raw);
		} catch {
			out[key] = raw;
		}
	}
	return out;
}

function truncateRedacted(raw: string, cap: number): string {
	const clean = redactSecrets(raw).trim();
	if (!clean) return "";
	if (clean.length <= cap) return clean;
	const cpLen = [...clean].length;
	if (cpLen <= cap) return clean;
	return `${sliceCodePoints(clean, 0, cap)}…[truncated]`;
}

/**
 * On-demand extraction of paired AGY tool calls & results directly from raw transcript logs.
 * Never reads or returns internal `thinking`, and redacts secrets from all args/outputs/errors.
 */
export function loadAgyToolTraces(
	sourcePath: string,
	options: { full?: boolean } = {},
): { ok: boolean; reason?: string; traces: ToolTraceEntry[] } {
	if (!sourcePath || !existsSync(sourcePath)) {
		return { ok: false, reason: t("原始日志文件不存在或已被清理", "The original log file is missing or was removed"), traces: [] };
	}
	const lines = readAgyTranscriptLines(sourcePath);
	if (lines.length === 0) {
		return { ok: false, reason: t("原始日志为空或不可读", "The original log is empty or unreadable"), traces: [] };
	}
	const steps = parseAndOrderAgySteps(lines);
	if (steps.length === 0) {
		return { ok: false, reason: t("原始日志中未解析到有效步骤", "No valid steps were parsed from the original log"), traces: [] };
	}

	const compact = basename(sourcePath) === COMPACT_TRANSCRIPT;
	const argsCap = options.full ? 1200 : 240;
	const outputCap = options.full ? 2000 : 400;

	interface PendingCall {
		ordinal: number;
		afterSeq: number;
		toolName: string;
		argsText: string;
		ts: string;
		resolved: boolean;
		traceIndex: number;
	}

	const traces: ToolTraceEntry[] = [];
	let msgSeq = 0;
	let plannerStep: number | undefined;
	let pending: PendingCall[] = [];
	let resultOrdinal = 0;

	for (const step of steps) {
		const type = String(step.type ?? "");
		const source = typeof step.source === "string" ? step.source : "";
		const ts = typeof step.created_at === "string" ? step.created_at : "";

		if (type === "USER_INPUT" && source === "USER_EXPLICIT") {
			if (cleanMessageText(extractAgyUserText(String(step.content ?? "")))) msgSeq++;
			pending = [];
			plannerStep = undefined;
			continue;
		}

		if (type === "PLANNER_RESPONSE") {
			if (typeof step.content === "string" && step.content.trim() && cleanMessageText(step.content)) {
				msgSeq++;
			}
			const rawCalls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
			pending = [];
			for (let idx = 0; idx < rawCalls.length; idx++) {
				const rawCall = asObject(rawCalls[idx]);
				const name = rawCall && typeof rawCall.name === "string" ? rawCall.name.trim() : "";
				if (!name) continue;
				const decodedArgs = decodeCompactToolArgs(rawCall?.args, compact);
				let serializedArgs = "";
				if (decodedArgs !== undefined && decodedArgs !== null) {
					try {
						serializedArgs = typeof decodedArgs === "string" ? decodedArgs : JSON.stringify(decodedArgs);
					} catch {
						serializedArgs = String(decodedArgs);
					}
				}
				const entry: ToolTraceEntry = {
					afterSeq: msgSeq,
					ordinal: idx,
					toolName: name,
					argsText: truncateRedacted(serializedArgs, argsCap),
					status: "PENDING",
					isError: false,
					errorText: "",
					outputText: "",
					ts,
				};
				const traceIndex = traces.length;
				traces.push(entry);
				pending.push({
					ordinal: idx,
					afterSeq: msgSeq,
					toolName: name,
					argsText: entry.argsText,
					ts,
					resolved: false,
					traceIndex,
				});
			}
			plannerStep = typeof step.step_index === "number" && Number.isInteger(step.step_index) ? step.step_index : undefined;
			resultOrdinal = 0;
			continue;
		}

		if (type === "CHECKPOINT" || type === "ERROR_MESSAGE" || pending.length === 0) continue;

		const isToolResult =
			type === "GENERIC" ||
			(source === "MODEL" && !["USER_INPUT", "PLANNER_RESPONSE", "ERROR_MESSAGE", "SYSTEM_MESSAGE", "CHECKPOINT"].includes(type));
		if (!isToolResult) continue;

		const stepIdx = typeof step.step_index === "number" && Number.isInteger(step.step_index) ? step.step_index : undefined;
		const callOrdinal = stepIdx !== undefined && plannerStep !== undefined ? stepIdx - plannerStep - 1 : resultOrdinal;
		resultOrdinal++;

		const match = pending.find(p => p.ordinal === callOrdinal && !p.resolved);
		if (!match) continue;
		match.resolved = true;

		const status = typeof step.status === "string" && step.status.trim() ? step.status.trim() : "DONE";
		const rawError = typeof step.error === "string" ? step.error.trim() : "";
		const rawContent = typeof step.content === "string" ? stripAgyToolOutputHeader(step.content) : "";
		const isError = AGY_ERROR_STATUSES[status] === true || rawError.length > 0;
		const outputSource = rawContent || (status === "CLEARED" ? "(output cleared by Antigravity)" : "");

		const trace = traces[match.traceIndex]!;
		trace.status = status;
		trace.isError = isError;
		trace.errorText = truncateRedacted(rawError, outputCap);
		trace.outputText = truncateRedacted(outputSource, outputCap);
		if (ts) trace.ts = ts;
	}

	return { ok: true, traces };
}

export const agyParser: HarnessLogParser = {
	name: "agy",
	discover(homeDir, opts) {
		return discoverAgyUnits(opts?.homeDir ?? homeDir);
	},
	parseUnit(unit, _existingUpdatedMap, parseOpts) {
		return parseAgyUnit(unit, parseOpts);
	},
};
