import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { openSqlite } from "../../core/sqlite.ts";
import { zstdDecompressSync } from "../../core/zstd.ts";
import {
	buildParsedSession,
	normalizeIsoTimestamp,
	scopedEnvDir,
	statSqliteWithWal,
} from "./common.ts";
import type {
	HarnessLogParser,
	ParsedSession,
	ProjectDerivationOptions,
	SourceUnit,
} from "./types.ts";

interface RawMessage {
	role: "user" | "assistant";
	ts: string;
	content: string;
}

function zedThreadsDbPath(homeDir: string): string {
	if (process.platform === "win32") {
		const localAppData = scopedEnvDir("LOCALAPPDATA", homeDir) || join(homeDir, "AppData", "Local");
		return join(localAppData, "Zed", "threads", "threads.db");
	}
	if (process.platform === "darwin") {
		return join(homeDir, "Library", "Application Support", "Zed", "threads", "threads.db");
	}
	const xdgData = scopedEnvDir("XDG_DATA_HOME", homeDir);
	return xdgData ? join(xdgData, "zed", "threads", "threads.db") : join(homeDir, ".local", "share", "zed", "threads", "threads.db");
}

function decodeText(value: unknown): string {
	if (typeof value === "string") return value;
	if (value instanceof Uint8Array) return new TextDecoder().decode(value);
	return "";
}

function extractMessageText(value: unknown): string {
	if (typeof value === "string") return value;
	if (Array.isArray(value)) {
		const parts: string[] = [];
		for (const block of value) {
			if (typeof block === "string") parts.push(block);
			else if (block && typeof block === "object" && "text" in block && typeof block.text === "string") parts.push(block.text);
		}
		return parts.join("\n");
	}
	if (value && typeof value === "object" && "text" in value && typeof value.text === "string") return value.text;
	return "";
}

function normalizeRole(value: unknown): "user" | "assistant" | null {
	const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
	if (raw === "user" || raw === "human" || raw === "me") return "user";
	if (raw === "assistant" || raw === "model" || raw === "ai" || raw === "gemini" || raw === "bot") return "assistant";
	return null;
}

function extractPathList(value: unknown): string[] {
	if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map(item => item.trim());
	if (typeof value === "string") {
		const trimmed = value.trim();
		if (!trimmed) return [];
		try {
			const parsed = JSON.parse(trimmed) as unknown;
			if (Array.isArray(parsed)) return parsed.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map(item => item.trim());
			if (typeof parsed === "string" && parsed.trim()) return [parsed.trim()];
		} catch {
			// Plain path string.
		}
		return [trimmed];
	}
	return [];
}

function parseThreadPayload(row: Record<string, unknown>, dataType: string): unknown {
	const raw = row.data ?? row.thread_data ?? row.payload ?? row.content;
	if (raw === undefined || raw === null) return null;
	const tryDecode = (text: string): unknown => JSON.parse(text) as unknown;
	if (dataType.includes("zstd") || (raw instanceof Uint8Array && raw.length >= 4 && raw[0] === 0x28 && raw[1] === 0xb5 && raw[2] === 0x2f && raw[3] === 0xfd)) {
		if (!(raw instanceof Uint8Array)) throw new Error("zstd thread payload is not binary");
		return tryDecode(new TextDecoder().decode(zstdDecompressSync(raw)));
	}
	const text = decodeText(raw);
	if (!text) return null;
	try {
		return tryDecode(text);
	} catch {
		if (raw instanceof Uint8Array) {
			try {
				return tryDecode(new TextDecoder().decode(zstdDecompressSync(raw)));
			} catch {
				return null;
			}
		}
		return null;
	}
}

function extractMessages(payload: unknown, fallbackTs: string): RawMessage[] {
	let list: unknown[] = [];
	if (Array.isArray(payload)) {
		list = payload;
	} else if (payload && typeof payload === "object") {
		if ("messages" in payload && Array.isArray(payload.messages)) list = payload.messages;
		else if ("conversation" in payload && Array.isArray(payload.conversation)) list = payload.conversation;
		else if ("turns" in payload && Array.isArray(payload.turns)) list = payload.turns;
	}
	const out: RawMessage[] = [];
	for (const item of list) {
		if (!item || typeof item !== "object") continue;
		const role = normalizeRole(
			"role" in item ? item.role : "author" in item ? item.author : "sender" in item ? item.sender : "type" in item ? item.type : undefined,
		);
		if (!role) continue;
		const rawContent =
			"content" in item ? item.content : "text" in item ? item.text : "message" in item ? item.message : "body" in item ? item.body : "parts" in item ? item.parts : "";
		const content = extractMessageText(rawContent);
		if (!content.trim()) continue;
		const rawTs =
			"timestamp" in item ? item.timestamp : "created_at" in item ? item.created_at : "createdAt" in item ? item.createdAt : "ts" in item ? item.ts : "";
		const ts = typeof rawTs === "string" || typeof rawTs === "number" ? normalizeIsoTimestamp(rawTs, Date.parse(fallbackTs) || 0) : "";
		out.push({ role, content, ts });
	}
	return out;
}

function parseUnit(
	unit: SourceUnit,
	existingUpdated?: Map<string, string>,
	opts?: ProjectDerivationOptions,
): { sessions: ParsedSession[]; skippedSessions: number } {
	const db = openSqlite(unit.path, { readonly: true });
	try {
		db.exec("PRAGMA busy_timeout = 3000;");
		const rows = db.query("SELECT * FROM threads").all() as Array<Record<string, unknown>>;
		const sessions: ParsedSession[] = [];
		let skippedSessions = 0;
		for (const row of rows) {
			try {
				const idRaw = row.id ?? row.thread_id ?? row.uuid;
				const id = typeof idRaw === "string" || typeof idRaw === "number" ? String(idRaw) : "";
				if (!id) continue;
				const dataType = typeof row.data_type === "string" ? row.data_type.toLowerCase() : typeof row.dataType === "string" ? row.dataType.toLowerCase() : "";
				const payload = parseThreadPayload(row, dataType);
				const payloadObj: Record<string, unknown> | null =
					payload && typeof payload === "object" && !Array.isArray(payload) ? (payload as Record<string, unknown>) : null;
				const rowUpdatedRaw =
					row.updated_at ?? row.updatedAt ?? row.updated_at_ms ?? (payloadObj && "updated_at" in payloadObj ? payloadObj.updated_at : undefined) ??
					(payloadObj && "updatedAt" in payloadObj ? payloadObj.updatedAt : undefined);
				const updatedIso = normalizeIsoTimestamp(rowUpdatedRaw, unit.mtimeMs);
				const hasExplicitUpdated = rowUpdatedRaw !== undefined && rowUpdatedRaw !== null && rowUpdatedRaw !== "";
				const prev = existingUpdated?.get(`zed:${id}`);
				if (prev && prev === updatedIso && hasExplicitUpdated) {
					skippedSessions++;
					continue;
				}
				const messages = extractMessages(payload, updatedIso);
				const folderPaths =
					extractPathList(row.folder_paths ?? row.folderPaths ?? row.folder_path ?? row.folderPath).slice(0, 1)[0] ??
					(payloadObj
						? extractPathList(
								payloadObj.folder_paths ?? payloadObj.folderPaths ?? payloadObj.cwd ?? payloadObj.workspace ?? payloadObj.path,
							).slice(0, 1)[0]
						: undefined) ??
					"";
				const titleRaw = [
					row.summary,
					row.title,
					row.name,
					payloadObj?.summary,
					payloadObj?.title,
					payloadObj?.name,
				].find((value): value is string => typeof value === "string" && value.trim().length > 0);
				const createdRaw =
					row.created_at ?? row.createdAt ?? (payloadObj ? payloadObj.created_at ?? payloadObj.createdAt : undefined);
				const startedAt = createdRaw !== undefined && createdRaw !== null && createdRaw !== ""
					? normalizeIsoTimestamp(createdRaw, unit.mtimeMs)
					: undefined;
				const session = buildParsedSession({
					sourceKey: `zed:${id}`,
					id: `zed:${id}`,
					harness: "zed",
					sourcePath: unit.path,
					mtimeMs: unit.mtimeMs,
					sizeBytes: unit.sizeBytes,
					messages,
					cwd: folderPaths,
					title: typeof titleRaw === "string" ? titleRaw : undefined,
					fallbackTitle: id,
					startedAt,
					updatedAt: hasExplicitUpdated ? updatedIso : undefined,
					inferFromMentionsWhenNoCwd: true,
					opts,
				});
				if (session) sessions.push(session);
			} catch {
				// Isolate malformed thread rows.
			}
		}
		return { sessions, skippedSessions };
	} finally {
		db.close();
	}
}

export const zedParser: HarnessLogParser = {
	name: "zed",
	discover(homeDir): SourceUnit[] {
		const dbPath = zedThreadsDbPath(homeDir);
		if (!existsSync(dbPath)) return [];
		try {
			const st = statSqliteWithWal(dbPath);
			return [{ sourceKey: `db:zed:${dbPath}`, harness: "zed", path: dbPath, mtimeMs: st.mtimeMs, sizeBytes: st.sizeBytes }];
		} catch {
			return [];
		}
	},
	parseUnit(unit, existingUpdatedMap, parseOpts) {
		return parseUnit(unit, existingUpdatedMap, parseOpts);
	},
};

export function zedThreadsPath(homeDir = homedir()): string {
	return zedThreadsDbPath(homeDir);
}
