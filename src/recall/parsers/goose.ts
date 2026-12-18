import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { openSqlite, type SqlDatabase } from "../../core/sqlite.ts";
import { buildParsedSession, normalizeIsoTimestamp, scopedEnvDir, statSqliteWithWal, walkFiles } from "./common.ts";
import type {
	HarnessLogParser,
	ParsedSession,
	ProjectDerivationOptions,
	SourceUnit,
} from "./types.ts";

function gooseSqlitePaths(homeDir: string): string[] {
	if (process.platform === "win32") {
		const appData = scopedEnvDir("APPDATA", homeDir) || join(homeDir, "AppData", "Roaming");
		return [join(appData, "Block", "goose", "data", "sessions", "sessions.db")];
	}
	const out: string[] = [];
	const xdgData = scopedEnvDir("XDG_DATA_HOME", homeDir);
	if (xdgData) out.push(join(xdgData, "goose", "sessions", "sessions.db"));
	out.push(join(homeDir, ".local", "share", "goose", "sessions", "sessions.db"));
	out.push(join(homeDir, ".config", "goose", "sessions", "sessions.db"));
	return [...new Set(out)];
}

function gooseJsonlDirs(homeDir: string): string[] {
	const dirs = gooseSqlitePaths(homeDir).map(dbPath => dirname(dbPath));
	return [...new Set(dirs)];
}

function normalizeRole(value: unknown): "user" | "assistant" | null {
	if (typeof value !== "string") return null;
	const raw = value.trim().toLowerCase();
	if (raw === "user" || raw === "human") return "user";
	if (raw === "assistant" || raw === "ai" || raw === "model" || raw === "goose" || raw === "bot") return "assistant";
	return null;
}

function extractContent(value: unknown): string {
	if (typeof value === "string") {
		const trimmed = value.trim();
		if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
			try {
				const parsed = JSON.parse(trimmed) as unknown;
				const extracted = extractContent(parsed);
				if (extracted.trim()) return extracted;
			} catch {
				// treat as plain text
			}
		}
		return value;
	}
	if (typeof value === "number" || typeof value === "boolean") return String(value);
	if (Array.isArray(value)) {
		return value
			.map(item => extractContent(item))
			.filter(part => part.trim().length > 0)
			.join("\n");
	}
	if (value && typeof value === "object") {
		if ("text" in value && typeof value.text === "string") return value.text;
		if ("content" in value) return extractContent(value.content);
		if ("parts" in value) return extractContent(value.parts);
		if ("message" in value && typeof value.message === "string") return value.message;
	}
	return "";
}

function roleFromContent(value: unknown): "user" | "assistant" | null {
	if (typeof value !== "string") {
		if (value && typeof value === "object" && "role" in value) return normalizeRole(value.role);
		return null;
	}
	const trimmed = value.trim();
	if (!trimmed.startsWith("{")) return null;
	try {
		const parsed = JSON.parse(trimmed) as unknown;
		if (parsed && typeof parsed === "object" && "role" in parsed) return normalizeRole(parsed.role);
	} catch {
		// ignore
	}
	return null;
}

function pickField(row: Record<string, unknown>, names: readonly string[]): unknown {
	for (const name of names) {
		if (name in row && row[name] !== undefined && row[name] !== null && row[name] !== "") return row[name];
	}
	return undefined;
}

function quoteIdentifier(name: string): string {
	return `"${name.replaceAll('"', '""')}"`;
}

function sessionIdFor(rawId: string): string {
	return rawId.startsWith("goose:") ? rawId : `goose:${rawId}`;
}

function listTables(db: SqlDatabase): string[] {
	return (db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(row => row.name);
}

function findSessionsTable(tables: readonly string[]): string | null {
	if (tables.includes("sessions")) return "sessions";
	return tables.find(name => /session/i.test(name)) ?? null;
}

function findMessagesTable(tables: readonly string[]): string | null {
	if (tables.includes("messages")) return "messages";
	return tables.find(name => /message/i.test(name)) ?? null;
}

function gooseSqliteSessionIds(homeDir: string): Set<string> {
	const ids = new Set<string>();
	for (const dbPath of gooseSqlitePaths(homeDir)) {
		if (!existsSync(dbPath)) continue;
		try {
			const db = openSqlite(dbPath, { readonly: true });
			try {
				db.exec("PRAGMA busy_timeout = 1000;");
				const tables = listTables(db);
				const sessionsTable = findSessionsTable(tables);
				if (!sessionsTable) continue;
				const rows = db.query(`SELECT * FROM ${quoteIdentifier(sessionsTable)}`).all() as Array<Record<string, unknown>>;
				for (const row of rows) {
					const rawId = pickField(row, ["id", "session_id", "uuid"]);
					if (typeof rawId === "string" || typeof rawId === "number") ids.add(sessionIdFor(String(rawId)));
				}
			} finally {
				db.close();
			}
		} catch {
			// SQLite is authoritative when readable; ignore unreadable databases here.
		}
	}
	return ids;
}

function parseSqliteUnit(
	unit: SourceUnit,
	existingUpdated?: Map<string, string>,
	opts?: ProjectDerivationOptions,
): { sessions: ParsedSession[]; skippedSessions: number } {
	const db = openSqlite(unit.path, { readonly: true });
	try {
		db.exec("PRAGMA busy_timeout = 3000;");
		const tables = listTables(db);
		const sessionsTable = findSessionsTable(tables);
		if (!sessionsTable) throw new Error("Unsupported Goose database: missing sessions table");
		const sessionsRows = db.query(`SELECT * FROM ${quoteIdentifier(sessionsTable)}`).all() as Array<Record<string, unknown>>;
		const messagesTable = findMessagesTable(tables);
		const messagesBySession = new Map<string, Array<Record<string, unknown>>>();
		if (messagesTable) {
			const rows = db.query(`SELECT * FROM ${quoteIdentifier(messagesTable)}`).all() as Array<Record<string, unknown>>;
			for (const row of rows) {
				const sid = pickField(row, ["session_id", "sessionId", "session", "conversation_id"]);
				if (typeof sid !== "string" && typeof sid !== "number") continue;
				const key = String(sid);
				const bucket = messagesBySession.get(key);
				if (bucket) bucket.push(row);
				else messagesBySession.set(key, [row]);
			}
		}
		const sessions: ParsedSession[] = [];
		let skippedSessions = 0;
		for (const row of sessionsRows) {
			try {
				const rawId = pickField(row, ["id", "session_id", "uuid"]);
				if (typeof rawId !== "string" && typeof rawId !== "number") continue;
				const id = sessionIdFor(String(rawId));
				const updatedRaw = pickField(row, [
					"updated_at",
					"updatedAt",
					"last_updated_at",
					"time_updated",
					"updated_timestamp",
					"ended_at",
					"created_at",
					"createdAt",
					"created_timestamp",
				]);
				const updatedIso = normalizeIsoTimestamp(updatedRaw, unit.mtimeMs);
				const hasExplicitUpdated = updatedRaw !== undefined;
				const prev = existingUpdated?.get(id);
				if (prev && prev === updatedIso && hasExplicitUpdated) {
					skippedSessions++;
					continue;
				}
				const rawMessages = messagesBySession.get(String(rawId)) ?? [];
				const messages: Array<{ role: "user" | "assistant"; ts?: string; content: string }> = [];
				for (const m of rawMessages) {
					const contentValue = pickField(m, ["content", "text", "message", "body", "data", "content_json"]);
					const role = normalizeRole(pickField(m, ["role", "sender", "author", "type"])) ?? roleFromContent(contentValue);
					if (!role) continue;
					const content = extractContent(contentValue);
					if (!content.trim()) continue;
					const tsRaw = pickField(m, ["created_at", "createdAt", "timestamp", "time_created", "created_timestamp", "ts"]);
					const ts = tsRaw !== undefined ? normalizeIsoTimestamp(tsRaw, Date.parse(updatedIso) || unit.mtimeMs) : undefined;
					messages.push({ role, content, ts });
				}
				if (messages.length === 0) {
					const inlineMessages = pickField(row, ["messages", "conversation"]);
					if (inlineMessages !== undefined) {
						let parsed: unknown = inlineMessages;
						if (typeof inlineMessages === "string") {
							try {
								parsed = JSON.parse(inlineMessages) as unknown;
							} catch {
								parsed = [];
							}
						}
						if (Array.isArray(parsed)) {
							for (const item of parsed) {
								if (!item || typeof item !== "object") continue;
								const m = item as Record<string, unknown>;
								const role = normalizeRole(pickField(m, ["role", "sender", "author", "type"]));
								const content = extractContent(pickField(m, ["content", "text", "message", "body"]));
								if (!role || !content.trim()) continue;
								const tsRaw = pickField(m, ["created_at", "createdAt", "timestamp", "ts"]);
								messages.push({
									role,
									content,
									ts: tsRaw !== undefined ? normalizeIsoTimestamp(tsRaw, Date.parse(updatedIso) || unit.mtimeMs) : undefined,
								});
							}
						}
					}
				}
				const cwdRaw = pickField(row, ["working_dir", "working_directory", "cwd", "directory", "path", "workspace"]);
				const titleRaw = pickField(row, ["description", "title", "name", "summary"]);
				const createdRaw = pickField(row, ["created_at", "createdAt", "started_at", "time_created", "created_timestamp"]);
				const session = buildParsedSession({
					sourceKey: id,
					id,
					harness: "goose",
					sourcePath: unit.path,
					mtimeMs: unit.mtimeMs,
					sizeBytes: unit.sizeBytes,
					messages,
					cwd: typeof cwdRaw === "string" ? cwdRaw : "",
					title: typeof titleRaw === "string" ? titleRaw : undefined,
					fallbackTitle: String(rawId),
					startedAt: createdRaw !== undefined ? normalizeIsoTimestamp(createdRaw, unit.mtimeMs) : undefined,
					updatedAt: hasExplicitUpdated ? updatedIso : undefined,
					inferFromMentionsWhenNoCwd: true,
					opts,
				});
				if (session) sessions.push(session);
			} catch {
				// Isolate malformed session rows.
			}
		}
		return { sessions, skippedSessions };
	} finally {
		db.close();
	}
}

function parseJsonlUnit(
	unit: SourceUnit,
	opts?: ProjectDerivationOptions,
	sqliteIds?: Set<string>,
): { sessions: ParsedSession[]; skippedSessions: number } {
	let raw: string;
	try {
		raw = readFileSync(unit.path, "utf8");
	} catch {
		return { sessions: [], skippedSessions: 0 };
	}
	const lines = raw.split(/\r?\n/);
	const messages: Array<{ role: "user" | "assistant"; ts?: string; content: string }> = [];
	let rawId = basename(unit.path, ".jsonl");
	let cwd = "";
	let title = "";
	let startedRaw: unknown;
	let updatedRaw: unknown;

	const addMessage = (roleValue: unknown, contentValue: unknown, tsValue: unknown) => {
		const role = normalizeRole(roleValue) ?? roleFromContent(contentValue);
		if (!role) return;
		const content = extractContent(contentValue);
		if (!content.trim()) return;
		const ts = tsValue !== undefined && tsValue !== null && tsValue !== ""
			? normalizeIsoTimestamp(tsValue, unit.mtimeMs)
			: undefined;
		messages.push({ role, content, ts });
	};

	for (const line of lines) {
		if (!line.trim()) continue;
		let obj: Record<string, unknown>;
		try {
			obj = JSON.parse(line) as Record<string, unknown>;
		} catch {
			continue;
		}
		if (!obj || typeof obj !== "object" || Array.isArray(obj)) continue;
		const idValue = pickField(obj, ["sessionId", "session_id", "id"]);
		if (typeof idValue === "string" && idValue.trim() && (!("role" in obj) && !("type" in obj))) {
			rawId = idValue.trim();
		} else if (typeof obj.sessionId === "string" && obj.sessionId.trim()) {
			rawId = obj.sessionId.trim();
		} else if (typeof obj.session_id === "string" && obj.session_id.trim()) {
			rawId = obj.session_id.trim();
		}
		const cwdValue = pickField(obj, ["working_dir", "working_directory", "cwd", "directory"]);
		if (typeof cwdValue === "string" && cwdValue.trim()) cwd = cwdValue.trim();
		const titleValue = pickField(obj, ["title", "name", "description"]);
		if (typeof titleValue === "string" && titleValue.trim() && !title) title = titleValue.trim();
		if (startedRaw === undefined) startedRaw = pickField(obj, ["created_at", "createdAt", "started_at", "timestamp"]);
		const updatedValue = pickField(obj, ["updated_at", "updatedAt", "timestamp", "created_at", "createdAt"]);
		if (updatedValue !== undefined) updatedRaw = updatedValue;
		if ("messages" in obj && Array.isArray(obj.messages)) {
			for (const item of obj.messages) {
				if (!item || typeof item !== "object") continue;
				const m = item as Record<string, unknown>;
				addMessage(
					pickField(m, ["role", "sender", "author", "type"]),
					pickField(m, ["content", "text", "message", "body"]),
					pickField(m, ["created_at", "createdAt", "timestamp", "ts"]),
				);
			}
			continue;
		}
		const roleValue = pickField(obj, ["role", "sender", "author", "type"]);
		const contentValue = pickField(obj, ["content", "text", "message", "body"]);
		if (contentValue !== undefined) {
			addMessage(roleValue, contentValue, pickField(obj, ["created_at", "createdAt", "timestamp", "ts"]));
		}
	}
	const id = sessionIdFor(rawId);
	if (sqliteIds?.has(id)) return { sessions: [], skippedSessions: 0 };
	const session = buildParsedSession({
		sourceKey: id,
		id,
		harness: "goose",
		sourcePath: unit.path,
		mtimeMs: unit.mtimeMs,
		sizeBytes: unit.sizeBytes,
		messages,
		cwd,
		title: title || undefined,
		fallbackTitle: rawId,
		startedAt: startedRaw !== undefined ? normalizeIsoTimestamp(startedRaw, unit.mtimeMs) : undefined,
		updatedAt: updatedRaw !== undefined ? normalizeIsoTimestamp(updatedRaw, unit.mtimeMs) : undefined,
		inferFromMentionsWhenNoCwd: true,
		opts,
	});
	return { sessions: session ? [session] : [], skippedSessions: 0 };
}

function parseUnit(
	unit: SourceUnit,
	existingUpdated?: Map<string, string>,
	opts?: ProjectDerivationOptions,
): { sessions: ParsedSession[]; skippedSessions: number } {
	if (unit.meta?.kind === "jsonl") {
		return parseJsonlUnit(unit, opts, gooseSqliteSessionIds(opts?.homeDir ?? homedir()));
	}
	return parseSqliteUnit(unit, existingUpdated, opts);
}

export const gooseParser: HarnessLogParser = {
	name: "goose",
	discover(homeDir): SourceUnit[] {
		const units: SourceUnit[] = [];
		const seenFiles = new Set<string>();
		for (const dir of gooseJsonlDirs(homeDir)) {
			for (const filePath of walkFiles(dir, name => name.endsWith(".jsonl"), 2)) {
				if (seenFiles.has(filePath)) continue;
				seenFiles.add(filePath);
				try {
					const st = statSync(filePath);
					if (!st.isFile() || st.size === 0) continue;
					units.push({
						sourceKey: `goose-jsonl:${filePath}`,
						harness: "goose",
						path: filePath,
						mtimeMs: Math.floor(st.mtimeMs),
						sizeBytes: st.size,
						meta: { kind: "jsonl" },
					});
				} catch {
					// skip unreadable legacy file
				}
			}
		}
		for (const dbPath of gooseSqlitePaths(homeDir)) {
			if (!existsSync(dbPath)) continue;
			try {
				const st = statSqliteWithWal(dbPath);
				units.push({
					sourceKey: `db:goose:${dbPath}`,
					harness: "goose",
					path: dbPath,
					mtimeMs: st.mtimeMs,
					sizeBytes: st.sizeBytes,
					meta: { kind: "sqlite" },
				});
			} catch {
				// skip unreadable sqlite file
			}
		}
		return units;
	},
	parseUnit(unit, existingUpdatedMap, parseOpts) {
		return parseUnit(unit, existingUpdatedMap, parseOpts);
	},
};

export { gooseSqlitePaths };
