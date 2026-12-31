import { existsSync } from "node:fs";
import { posix } from "node:path";
import { t } from "../core/i18n.ts";
import { redactSecrets } from "../core/security.ts";
import { openSqlite, type SqlDatabase } from "../core/sqlite.ts";
import { sliceCodePoints } from "../core/text.ts";
import { extractCommits, type CommitRow } from "./commits.ts";
import { readFileToolCalls } from "./file-events.ts";
import { toObservations, type RawToolCall } from "./observations.ts";
import { loadAgyToolTraces } from "./parsers/agy.ts";
import { readLinesFlexible } from "./parsers/common.ts";
import type { ParsedSession, ToolTraceEntry } from "./parsers/types.ts";
import { readSqlToolCalls } from "./sql-events.ts";

export const SQL_HARNESSES: readonly string[] = ["opencode", "hermes"];
/** Harnesses whose logs record tool calls clue can read. */
export const TOOL_HARNESSES: readonly string[] = ["omp", "pi", "claude", "codex", "agy", ...SQL_HARNESSES];

const EDIT_TOOL_RE =
	/^(?:edit|write|multi_?edit|notebook_?edit|apply_?patch|patch|(?:write|edit|create|replace)_(?:to_|in_)?file(?:_content)?|multi_replace_file_content|str_replace(?:_editor|_based_edit_tool)?|search_replace)$/i;
const PATH_KEYS = ["path", "file_path", "filePath", "Path", "TargetFile", "target_file", "notebook_path", "file"];
const PATCH_KEYS = ["input", "patch", "patchText", "patch_text"];
const PATCH_FILE_RE = /^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/gm;
/** Section header of a hashline edit: `[src/app.ts#1A2B]`. */
const HASHLINE_FILE_RE = /^\[([^\]\r\n]+)#[0-9A-Za-z]{2,8}\]\s*$/gm;

/** One indexed row: either a scrubbed shell command or one successfully modified file. */
export interface ToolEventRow {
	seq: number;
	ts: string;
	tool: string;
	command: string | null;
	exitCode: number | null;
	error: string | null;
	eventId: string;
	path: string | null;
}

/** Everything one parse of a session's tool calls yields. */
export interface ToolRecordBatch {
	events: ToolEventRow[] | null;
	commits: CommitRow[];
}

function asRecord(value: unknown): Record<string, unknown> | null {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** Compact AGY transcripts store every argument as its own JSON string. */
function unquoted(value: string): string {
	const text = value.trim();
	if (text.length < 2 || !text.startsWith('"') || !text.endsWith('"')) return text;
	try {
		const parsed: unknown = JSON.parse(text);
		return typeof parsed === "string" ? parsed.trim() : text;
	} catch {
		return text;
	}
}

export function toPosixPath(path: string): string {
	return path.replaceAll("\\", "/");
}

function normalizeEditedPath(raw: string, cwd: string): string | null {
	const text = toPosixPath(unquoted(raw)).replace(/:\d+(?:[-+]\d+)?$/, "");
	if (!text || text.includes("://") || text.startsWith("/dev/")) return null;
	const absolute = text.startsWith("/") || text.startsWith("~/") || /^[A-Za-z]:\//.test(text);
	const base = toPosixPath(cwd);
	const rooted = absolute || !(base.startsWith("/") || /^[A-Za-z]:\//.test(base)) ? text : posix.join(base, text);
	return redactSecrets(posix.normalize(rooted));
}

/** Files a call modified. Reads, previews and edits made inside shell scripts are not reported. */
function editedPaths(call: RawToolCall, cwd: string): string[] {
	const raw: string[] = [];
	const patches: string[] = [];
	const args = asRecord(call.args);
	if (EDIT_TOOL_RE.test(call.tool) && args?.command !== "view") {
		if (typeof call.args === "string") patches.push(call.args);
		for (const key of PATH_KEYS) if (typeof args?.[key] === "string") raw.push(args[key]);
		for (const key of PATCH_KEYS) if (typeof args?.[key] === "string") patches.push(args[key]);
		const changes = asRecord(args?.changes);
		if (changes) raw.push(...Object.keys(changes));
	} else {
		const script = call.command || (typeof call.args === "string" ? call.args : "");
		if (script.includes("*** Begin Patch")) patches.push(script);
	}
	for (const patch of patches) {
		for (const re of [PATCH_FILE_RE, HASHLINE_FILE_RE]) for (const m of patch.matchAll(re)) raw.push(m[1]!);
	}
	const out = new Set<string>();
	for (const item of raw) {
		const path = normalizeEditedPath(item, cwd);
		if (path) out.add(path);
	}
	return [...out];
}

/** Commands only serve as follow-up evidence for an error, so callers keep them just for sessions with one. */
function toEventRows(calls: readonly RawToolCall[], cwd: string): ToolEventRow[] {
	const rows: ToolEventRow[] = [];
	for (const call of calls) {
		if (!call.resolved) continue;
		for (const item of toObservations([call])) rows.push({ ...item, tool: call.tool, path: null });
		if (call.failed) continue;
		const ts = Number.isFinite(Date.parse(call.ts)) ? new Date(call.ts).toISOString() : "";
		for (const path of editedPaths(call, cwd)) {
			rows.push({
				seq: Math.max(1, call.seq), ts, tool: call.tool, command: null, exitCode: null, error: null, eventId: call.eventId, path,
			});
		}
	}
	return rows;
}

/** Reads tool records while indexing, sharing one read-only connection per SQLite store. */
export function createToolReader() {
	const connections = new Map<string, SqlDatabase>();
	const sqlConnection = (path: string): SqlDatabase => {
		let db = connections.get(path);
		if (!db) {
			db = openSqlite(path, { readonly: true });
			connections.set(path, db);
			db.exec("PRAGMA busy_timeout = 3000;");
		}
		return db;
	};
	return {
		/** Null when this harness records no readable tool calls. */
		read(session: ParsedSession): ToolRecordBatch | null {
			if (!TOOL_HARNESSES.includes(session.harness)) return null;
			const calls = SQL_HARNESSES.includes(session.harness)
				? readSqlToolCalls(sqlConnection(session.sourcePath), session.harness, session.id)
				: (session.toolCalls ?? readFileToolCalls(session.harness, session.rawLines ?? []));
			const rows = toEventRows(calls, session.cwd);
			return {
				events: rows.some(row => row.error) ? rows : rows.filter(row => row.path),
				commits: extractCommits(calls),
			};
		},
		/**
		 * Rows for the calls a resumed session gained. Null when they contain the session's first error:
		 * its earlier commands were not stored, so the whole log has to be read again.
		 */
		readAppended(session: ParsedSession, hadError: boolean): ToolRecordBatch | null {
			const calls = session.toolCalls ?? [];
			const rows = toEventRows(calls, session.cwd);
			if (!hadError && rows.some(row => row.error)) return null;
			return {
				events: hadError ? rows : rows.filter(row => row.path),
				commits: extractCommits(calls),
			};
		},
		/** Commit rows from one stored SQL session, reusing this reader's connection. */
		readSqlCommits(harness: string, sessionId: string, sourcePath: string): CommitRow[] {
			if (!SQL_HARNESSES.includes(harness)) return [];
			return extractCommits(readSqlToolCalls(sqlConnection(sourcePath), harness, sessionId));
		},
		close(): void {
			for (const db of connections.values()) db.close();
			connections.clear();
		},
	};
}

function clip(raw: string, cap: number): string {
	const clean = redactSecrets(raw).trim();
	return clean.length <= cap ? clean : `${sliceCodePoints(clean, 0, cap)}…[truncated]`;
}

/** Tool calls and results for `clue show --include-tools`, read live from the original log and redacted. */
export function loadToolTraces(
	session: { harness: string; id: string; source_path: string },
	options: { full?: boolean } = {},
): { ok: boolean; reason?: string; traces: ToolTraceEntry[] } {
	const { harness, id, source_path: path } = session;
	if (!TOOL_HARNESSES.includes(harness)) {
		return {
			ok: false,
			reason: t(`${harness} 的日志没有可读的工具记录`, `${harness} logs have no readable tool records`),
			traces: [],
		};
	}
	if (!path || !existsSync(path)) {
		return { ok: false, reason: t("原始日志文件不存在或已被清理", "The original log file is missing or was removed"), traces: [] };
	}
	if (harness === "agy") return loadAgyToolTraces(path, options);
	let calls: RawToolCall[];
	try {
		if (SQL_HARNESSES.includes(harness)) {
			const db = openSqlite(path, { readonly: true });
			try {
				db.exec("PRAGMA busy_timeout = 3000;");
				calls = readSqlToolCalls(db, harness, id);
			} finally {
				db.close();
			}
		} else {
			calls = readFileToolCalls(harness, readLinesFlexible(path));
		}
	} catch (error) {
		return { ok: false, reason: error instanceof Error ? error.message : String(error), traces: [] };
	}
	const argsCap = options.full ? 1200 : 240;
	const outputCap = options.full ? 2000 : 400;
	const traces = calls.map((call, ordinal): ToolTraceEntry => {
		const args = typeof call.args === "string" ? call.args : (JSON.stringify(call.args) ?? "");
		return {
			afterSeq: call.seq,
			ordinal,
			toolName: call.tool,
			argsText: clip(args, argsCap),
			status: !call.resolved ? "PENDING" : call.failed ? "ERROR" : "DONE",
			isError: call.failed,
			errorText: call.failed ? clip(call.output, outputCap) : "",
			outputText: call.failed ? "" : clip(call.output, outputCap),
			ts: call.ts,
		};
	});
	return { ok: true, traces };
}
