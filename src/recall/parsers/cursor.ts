import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { openSqlite } from "../../core/sqlite.ts";
import {
	buildParsedSession,
	editorGlobalStoragePaths,
	normalizeIsoTimestamp,
	statSqliteWithWal,
	walkFiles,
} from "./common.ts";
import type {
	HarnessLogParser,
	ParsedSession,
	ProjectDerivationOptions,
	SourceUnit,
} from "./types.ts";

type RawMsg = { role: "user" | "assistant"; ts?: string; content: string };

function cursorProjectsRoot(homeDir: string): string {
	return join(homeDir, ".cursor", "projects");
}

function cursorVscdbPaths(homeDir: string): string[] {
	const paths = editorGlobalStoragePaths(homeDir, ["Cursor"]).map(root => join(root, "state.vscdb"));
	return [...new Set(paths)];
}

function normalizeRole(value: unknown): "user" | "assistant" | null {
	if (typeof value === "string") {
		const raw = value.trim().toLowerCase();
		if (raw === "user" || raw === "human") return "user";
		if (raw === "assistant" || raw === "ai" || raw === "model" || raw === "bot") return "assistant";
		return null;
	}
	if (typeof value === "number") {
		if (value === 1) return "user";
		if (value === 2) return "assistant";
	}
	return null;
}

function extractContent(value: unknown): string {
	if (typeof value === "string") return value;
	if (Array.isArray(value)) {
		const parts: string[] = [];
		for (const item of value) {
			const text = extractContent(item);
			if (text.trim()) parts.push(text);
		}
		return parts.join("\n");
	}
	if (value && typeof value === "object") {
		if ("text" in value && typeof value.text === "string") return value.text;
		if ("content" in value) return extractContent(value.content);
		if ("parts" in value) return extractContent(value.parts);
		if ("message" in value && typeof value.message === "string") return value.message;
	}
	return "";
}

function pickField(row: Record<string, unknown>, names: readonly string[]): unknown {
	for (const name of names) {
		if (name in row && row[name] !== undefined && row[name] !== null && row[name] !== "") return row[name];
	}
	return undefined;
}

function decodeValue(value: unknown): string {
	if (typeof value === "string") return value;
	if (value instanceof Uint8Array) return new TextDecoder().decode(value);
	if (typeof value === "number" || typeof value === "bigint") return String(value);
	return "";
}

function parseJsonText(value: unknown): unknown {
	const text = decodeValue(value);
	if (!text.trim()) return null;
	try {
		return JSON.parse(text) as unknown;
	} catch {
		return null;
	}
}

function parseJsonlUnit(
	unit: SourceUnit,
	opts?: ProjectDerivationOptions,
): { sessions: ParsedSession[]; skippedSessions: number } {
	let rawText: string;
	try {
		rawText = readFileSync(unit.path, "utf8");
	} catch {
		return { sessions: [], skippedSessions: 0 };
	}
	const projectDirName = typeof unit.meta?.projectDirName === "string" ? unit.meta.projectDirName : "";
	const messages: RawMsg[] = [];
	let rawId = basename(unit.path, ".jsonl");
	let cwd = "";
	let title = "";
	let startedRaw: unknown;
	let updatedRaw: unknown;

	const addMessage = (obj: Record<string, unknown>) => {
		const role = normalizeRole(pickField(obj, ["role", "type", "sender", "author"]));
		if (!role) return;
		const content = extractContent(pickField(obj, ["content", "text", "message", "body", "parts"]));
		if (!content.trim()) return;
		const tsRaw = pickField(obj, ["timestamp", "createdAt", "created_at", "ts", "time"]);
		messages.push({
			role,
			content,
			ts: tsRaw !== undefined ? normalizeIsoTimestamp(tsRaw, unit.mtimeMs) : undefined,
		});
	};

	for (const line of rawText.split(/\r?\n/)) {
		if (!line.trim()) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line) as unknown;
		} catch {
			continue;
		}
		if (!parsed || typeof parsed !== "object") continue;
		if (Array.isArray(parsed)) {
			for (const item of parsed) {
				if (item && typeof item === "object" && !Array.isArray(item)) addMessage(item as Record<string, unknown>);
			}
			continue;
		}
		const obj = parsed as Record<string, unknown>;
		const sid = pickField(obj, ["sessionId", "session_id", "conversationId", "composerId"]);
		if (typeof sid === "string" && sid.trim()) rawId = sid.trim();
		const cwdValue = pickField(obj, ["cwd", "workspace", "projectPath", "workingDirectory"]);
		if (typeof cwdValue === "string" && cwdValue.trim()) cwd = cwdValue.trim();
		const titleValue = pickField(obj, ["title", "name", "summary"]);
		if (typeof titleValue === "string" && titleValue.trim() && !title) title = titleValue.trim();
		if (startedRaw === undefined) startedRaw = pickField(obj, ["createdAt", "created_at", "startTime", "timestamp"]);
		const updatedValue = pickField(obj, ["updatedAt", "updated_at", "lastUpdatedAt", "timestamp"]);
		if (updatedValue !== undefined) updatedRaw = updatedValue;
		if ("messages" in obj && Array.isArray(obj.messages)) {
			for (const item of obj.messages) {
				if (item && typeof item === "object" && !Array.isArray(item)) addMessage(item as Record<string, unknown>);
			}
			continue;
		}
		const nested = pickField(obj, ["message"]);
		if (nested && typeof nested === "object" && !Array.isArray(nested)) {
			const msgObj = nested as Record<string, unknown>;
			if (!pickField(obj, ["role", "type", "sender"])) {
				addMessage({
					...msgObj,
					role: pickField(msgObj, ["role", "type", "sender"]),
					timestamp: pickField(msgObj, ["timestamp", "createdAt", "created_at"]) ?? pickField(obj, ["timestamp", "createdAt", "created_at"]),
				});
				continue;
			}
		}
		addMessage(obj);
	}
	const cleanId = rawId.startsWith("cursor:") ? rawId : `cursor:${rawId}`;
	const session = buildParsedSession({
		sourceKey: cleanId,
		id: cleanId,
		harness: "cursor",
		sourcePath: unit.path,
		mtimeMs: unit.mtimeMs,
		sizeBytes: unit.sizeBytes,
		messages,
		cwd,
		projectPath: cwd || projectDirName || undefined,
		title: title || undefined,
		fallbackTitle: rawId,
		startedAt: startedRaw !== undefined ? normalizeIsoTimestamp(startedRaw, unit.mtimeMs) : undefined,
		updatedAt: updatedRaw !== undefined ? normalizeIsoTimestamp(updatedRaw, unit.mtimeMs) : undefined,
		inferFromMentionsWhenNoCwd: !projectDirName,
		opts,
	});
	return { sessions: session ? [session] : [], skippedSessions: 0 };
}

interface BubbleEntry {
	key: string;
	bubbleId: string;
	composerId: string;
	text: string;
	role: "user" | "assistant" | null;
	ts: string;
	order: number;
}

interface HeaderInfo {
	orderIds: string[];
	roleHints: Map<string, "user" | "assistant">;
	inlineMessages: Array<{ key?: string; role?: "user" | "assistant"; ts?: string; content: string }>;
	title?: string;
	cwd?: string;
}

function scanHeaderValue(value: unknown, info: HeaderInfo, fallbackKey?: string): void {
	if (typeof value === "string") {
		const trimmed = value.trim();
		if (trimmed && !trimmed.includes(" ") && !info.orderIds.includes(trimmed)) info.orderIds.push(trimmed);
		return;
	}
	if (Array.isArray(value)) {
		for (const item of value) scanHeaderValue(item, info);
		return;
	}
	if (!value || typeof value !== "object") return;
	const obj = value as Record<string, unknown>;
	const idValue = pickField(obj, ["bubbleId", "bubble_id"]);
	const resolvedKey = typeof idValue === "string" ? idValue : fallbackKey ?? (typeof obj.id === "string" && !("messages" in obj) ? obj.id : undefined);
	const role = normalizeRole(pickField(obj, ["role", "type", "sender", "author"]));
	const text = extractContent(pickField(obj, ["text", "rawText", "content", "message", "body"]));
	const tsRaw = pickField(obj, ["timestamp", "createdAt", "created_at", "ts"]);
	const ts = tsRaw !== undefined ? normalizeIsoTimestamp(tsRaw, 0) : undefined;
	if (resolvedKey) {
		if (!info.orderIds.includes(resolvedKey)) info.orderIds.push(resolvedKey);
		if (role) info.roleHints.set(resolvedKey, role);
		if (text.trim()) {
			info.inlineMessages.push({ key: resolvedKey, role: role ?? undefined, content: text, ts });
		}
	} else if (role && text.trim()) {
		info.inlineMessages.push({ role, content: text, ts });
	}
	const titleValue = pickField(obj, ["title", "name"]);
	if (typeof titleValue === "string" && titleValue.trim() && !info.title) info.title = titleValue.trim();
	const cwdValue = pickField(obj, ["cwd", "workspace", "projectPath", "workingDirectory"]);
	if (typeof cwdValue === "string" && cwdValue.trim() && !info.cwd) info.cwd = cwdValue.trim();
	const containerKeys = ["headers", "messages", "conversation", "bubbles", "bubbleIds", "bubble_ids", "order", "items", "conversationHeaders"];
	for (const key of containerKeys) {
		if (key in obj) scanHeaderValue(obj[key], info);
	}
	if (!role && !text.trim()) {
		for (const [key, nested] of Object.entries(obj)) {
			if (containerKeys.includes(key) || key === "bubbleId" || key === "bubble_id" || key === "id") continue;
			if (nested && typeof nested === "object" && !Array.isArray(nested)) scanHeaderValue(nested, info, key);
		}
	}
}

function buildHeaderInfo(value: unknown): HeaderInfo {
	const info: HeaderInfo = { orderIds: [], roleHints: new Map(), inlineMessages: [] };
	if (!value) return info;
	scanHeaderValue(value, info);
	return info;
}

function bubbleText(bubble: Record<string, unknown>): string {
	return extractContent(pickField(bubble, ["text", "rawText", "raw_text", "markdown", "content", "message", "body"]));
}

function bubbleRole(bubble: Record<string, unknown>): "user" | "assistant" | null {
	const explicit = normalizeRole(pickField(bubble, ["role", "sender", "author"]));
	if (explicit) return explicit;
	if (bubble.isUser === true) return "user";
	if (bubble.isAssistant === true) return "assistant";
	const byType = normalizeRole(pickField(bubble, ["type"]));
	if (byType) return byType;
	if (bubble.isUser === false) return "assistant";
	return null;
}

function parseVscdbUnit(
	unit: SourceUnit,
	existingUpdated?: Map<string, string>,
	opts?: ProjectDerivationOptions,
): { sessions: ParsedSession[]; skippedSessions: number } {
	const db = openSqlite(unit.path, { readonly: true });
	try {
		db.exec("PRAGMA busy_timeout = 3000;");
		const tables = new Set(
			(db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(row => row.name),
		);
		if (!tables.has("cursorDiskKV")) return { sessions: [], skippedSessions: 0 };

		const composerRows = db.query("SELECT key, value FROM cursorDiskKV WHERE key LIKE 'composerData:%'").all() as Array<{
			key: string;
			value: unknown;
		}>;
		const headerRows = db.query("SELECT key, value FROM cursorDiskKV WHERE key LIKE 'composerConvHeaders:%'").all() as Array<{
			key: string;
			value: unknown;
		}>;
		const bubbleRows = db.query("SELECT key, value FROM cursorDiskKV WHERE key LIKE 'bubbleId:%'").all() as Array<{
			key: string;
			value: unknown;
		}>;

		const headersByComposer = new Map<string, HeaderInfo>();
		for (const row of headerRows) {
			const key = String(row.key ?? "");
			const composerId = key.slice("composerConvHeaders:".length);
			if (!composerId) continue;
			headersByComposer.set(composerId, buildHeaderInfo(parseJsonText(row.value)));
		}

		const bubbles: BubbleEntry[] = [];
		for (let idx = 0; idx < bubbleRows.length; idx++) {
			const row = bubbleRows[idx]!;
			const key = String(row.key ?? "");
			const rest = key.startsWith("bubbleId:") ? key.slice("bubbleId:".length) : key;
			const parts = rest.split(":");
			const parsed = parseJsonText(row.value);
			const bubbleObj = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
			if (!bubbleObj) continue;
			const keyComposer = parts.length >= 2 ? parts[0]! : "";
			const keyBubbleId = parts.length >= 2 ? parts.slice(1).join(":") : parts[0] ?? "";
			const bubbleId = (() => {
				const v = pickField(bubbleObj, ["bubbleId", "bubble_id", "id"]);
				return typeof v === "string" && v ? v : keyBubbleId;
			})();
			const composerIdRaw = pickField(bubbleObj, ["composerId", "composer_id", "conversationId", "conversation_id"]);
			const composerId = typeof composerIdRaw === "string" && composerIdRaw ? composerIdRaw : keyComposer;
			const text = bubbleText(bubbleObj);
			if (!text.trim()) continue;
			const tsRaw = pickField(bubbleObj, ["createdAt", "created_at", "timestamp", "time", "ts"]);
			const ts = tsRaw !== undefined ? normalizeIsoTimestamp(tsRaw, unit.mtimeMs) : "";
			const orderRaw = pickField(bubbleObj, ["order", "index", "seq"]);
			bubbles.push({
				key,
				bubbleId,
				composerId,
				text,
				role: bubbleRole(bubbleObj),
				ts,
				order: typeof orderRaw === "number" ? orderRaw : idx,
			});
		}

		const composers = new Map<string, { key: string; data: Record<string, unknown> | null }>();
		for (const row of composerRows) {
			const key = String(row.key ?? "");
			const suffix = key.slice("composerData:".length);
			const parsed = parseJsonText(row.value);
			const obj = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
			const composerIdRaw = obj ? pickField(obj, ["composerId", "composer_id", "id"]) : undefined;
			const composerId = typeof composerIdRaw === "string" && composerIdRaw ? composerIdRaw : suffix;
			if (!composerId) continue;
			composers.set(composerId, { key, data: obj });
		}
		// Keep bubbles whose composer metadata row is absent but still identifiable.
		for (const bubble of bubbles) {
			if (bubble.composerId && !composers.has(bubble.composerId)) {
				composers.set(bubble.composerId, { key: `composerData:${bubble.composerId}`, data: null });
			}
		}

		const sessions: ParsedSession[] = [];
		let skippedSessions = 0;
		for (const [composerId, composer] of composers) {
			try {
				const obj = composer.data ?? {};
				const header = headersByComposer.get(composerId);
				const orderIds: string[] = [];
				const addOrderId = (id: string) => {
					if (id && !orderIds.includes(id)) orderIds.push(id);
				};
				const inlineMessages: Array<{ key?: string; role?: "user" | "assistant"; ts?: string; content: string }> = [];

				const conversation = obj.conversation;
				if (Array.isArray(conversation)) {
					for (const item of conversation) {
						if (typeof item === "string") {
							addOrderId(item);
						} else if (item && typeof item === "object" && !Array.isArray(item)) {
							const entry = item as Record<string, unknown>;
							const bid = pickField(entry, ["bubbleId", "bubble_id", "id"]);
							if (typeof bid === "string") addOrderId(bid);
							const role = normalizeRole(pickField(entry, ["role", "type", "sender", "author"]));
							const content = extractContent(pickField(entry, ["text", "rawText", "content", "message", "body"]));
							if (role && content.trim()) {
								const tsRaw = pickField(entry, ["timestamp", "createdAt", "created_at", "ts"]);
								inlineMessages.push({
									key: typeof bid === "string" ? bid : undefined,
									role,
									content,
									ts: tsRaw !== undefined ? normalizeIsoTimestamp(tsRaw, unit.mtimeMs) : undefined,
								});
							}
						}
					}
				}
				const embeddedMessages = pickField(obj, ["messages", "chatMessages", "allBubbles", "bubbles"]);
				if (Array.isArray(embeddedMessages)) {
					for (const item of embeddedMessages) {
						if (typeof item === "string") {
							addOrderId(item);
							continue;
						}
						if (!item || typeof item !== "object" || Array.isArray(item)) continue;
						const entry = item as Record<string, unknown>;
						const bid = pickField(entry, ["bubbleId", "bubble_id", "id"]);
						if (typeof bid === "string") addOrderId(bid);
						const role = normalizeRole(pickField(entry, ["role", "type", "sender", "author"]));
						const content = extractContent(pickField(entry, ["text", "rawText", "content", "message", "body"]));
						if (role && content.trim()) {
							const tsRaw = pickField(entry, ["timestamp", "createdAt", "created_at", "ts"]);
							inlineMessages.push({
								key: typeof bid === "string" ? bid : undefined,
								role,
								content,
								ts: tsRaw !== undefined ? normalizeIsoTimestamp(tsRaw, unit.mtimeMs) : undefined,
							});
						}
					}
				}
				const embeddedHeaders = obj.fullConversationHeadersOnly !== undefined ? buildHeaderInfo(obj.fullConversationHeadersOnly) : null;
				if (embeddedHeaders) {
					for (const id of embeddedHeaders.orderIds) addOrderId(id);
					inlineMessages.push(...embeddedHeaders.inlineMessages);
				}
				if (header) {
					for (const id of header.orderIds) addOrderId(id);
					inlineMessages.push(...header.inlineMessages);
				}

				const bubbleByKey = new Map<string, BubbleEntry>();
				for (const bubble of bubbles) {
					if (!bubbleByKey.has(bubble.bubbleId)) bubbleByKey.set(bubble.bubbleId, bubble);
					bubbleByKey.set(bubble.key, bubble);
				}
				const chosenBubbles: BubbleEntry[] = [];
				const usedBubbleIds = new Set<string>();
				for (const id of orderIds) {
					const bubble = bubbleByKey.get(id) ?? bubbleByKey.get(`bubbleId:${composerId}:${id}`) ?? bubbleByKey.get(`bubbleId:${id}`);
					if (bubble && !usedBubbleIds.has(bubble.bubbleId)) {
						chosenBubbles.push(bubble);
						usedBubbleIds.add(bubble.bubbleId);
					}
				}
				const composerBubbles = bubbles
					.filter(bubble => bubble.composerId === composerId && !usedBubbleIds.has(bubble.bubbleId))
					.sort((a, b) => a.order - b.order);
				for (const bubble of composerBubbles) {
					chosenBubbles.push(bubble);
					usedBubbleIds.add(bubble.bubbleId);
				}

				const messages: RawMsg[] = [];
				if (chosenBubbles.length > 0) {
					for (const bubble of chosenBubbles) {
						const role = bubble.role ?? header?.roleHints.get(bubble.bubbleId) ?? embeddedHeaders?.roleHints.get(bubble.bubbleId) ?? null;
						if (!role) continue;
						messages.push({ role, content: bubble.text, ts: bubble.ts || undefined });
					}
				}
				if (messages.length === 0) {
					for (const inline of inlineMessages) {
						const role = inline.role ?? (inline.key ? header?.roleHints.get(inline.key) : undefined);
						if (!role) continue;
						messages.push({ role, content: inline.content, ts: inline.ts });
					}
				}

				const updatedRaw = pickField(obj, ["lastUpdatedAt", "updatedAt", "updated_at", "last_updated_at"]);
				const updatedIso = normalizeIsoTimestamp(updatedRaw, unit.mtimeMs);
				const hasExplicitUpdated = updatedRaw !== undefined;
				const prev = existingUpdated?.get(`cursor:${composerId}`);
				if (prev && prev === updatedIso && hasExplicitUpdated) {
					skippedSessions++;
					continue;
				}
				const createdRaw = pickField(obj, ["createdAt", "created_at", "created_time"]);
				const titleRaw = pickField(obj, ["name", "title", "summary"]);
				const cwdRaw = pickField(obj, ["cwd", "workspacePath", "rootPath", "projectPath", "folderPath", "workspace"]);
				const cwd = typeof cwdRaw === "string"
					? cwdRaw
					: typeof header?.cwd === "string"
						? header.cwd
						: "";
				const title = typeof titleRaw === "string" ? titleRaw : header?.title;
				const cleanId = composerId.startsWith("cursor:") ? composerId : `cursor:${composerId}`;
				const session = buildParsedSession({
					sourceKey: cleanId,
					id: cleanId,
					harness: "cursor",
					sourcePath: unit.path,
					mtimeMs: unit.mtimeMs,
					sizeBytes: unit.sizeBytes,
					messages,
					cwd,
					title,
					fallbackTitle: composerId,
					startedAt: createdRaw !== undefined ? normalizeIsoTimestamp(createdRaw, unit.mtimeMs) : undefined,
					updatedAt: hasExplicitUpdated ? updatedIso : undefined,
					inferFromMentionsWhenNoCwd: true,
					opts,
				});
				if (session) sessions.push(session);
			} catch {
				// Isolate malformed composer rows.
			}
		}
		return { sessions, skippedSessions };
	} finally {
		db.close();
	}
}

export const cursorParser: HarnessLogParser = {
	name: "cursor",
	discover(homeDir): SourceUnit[] {
		const units: SourceUnit[] = [];
		const projectsRoot = cursorProjectsRoot(homeDir);
		if (existsSync(projectsRoot)) {
			let projectDirs: string[] = [];
			try {
				projectDirs = readdirSync(projectsRoot, { withFileTypes: true })
					.filter(entry => entry.isDirectory())
					.map(entry => entry.name)
					.sort();
			} catch {
				projectDirs = [];
			}
			for (const projectDirName of projectDirs) {
				const transcriptsDir = join(projectsRoot, projectDirName, "agent-transcripts");
				if (!existsSync(transcriptsDir)) continue;
				for (const filePath of walkFiles(transcriptsDir, name => name.endsWith(".jsonl"), 2)) {
					try {
						const st = statSync(filePath);
						if (!st.isFile() || st.size === 0) continue;
						units.push({
							sourceKey: `cursor:${filePath}`,
							harness: "cursor",
							path: filePath,
							mtimeMs: Math.floor(st.mtimeMs),
							sizeBytes: st.size,
							meta: { kind: "jsonl", projectDirName },
						});
					} catch {
						// skip unreadable transcript
					}
				}
			}
		}
		for (const dbPath of cursorVscdbPaths(homeDir)) {
			if (!existsSync(dbPath)) continue;
			try {
				const st = statSqliteWithWal(dbPath);
				units.push({
					sourceKey: `db:cursor:${dbPath}`,
					harness: "cursor",
					path: dbPath,
					mtimeMs: st.mtimeMs,
					sizeBytes: st.sizeBytes,
					meta: { kind: "vscdb" },
				});
			} catch {
				// skip unreadable state database
			}
		}
		return units;
	},
	parseUnit(unit, existingUpdatedMap, parseOpts) {
		if (unit.meta?.kind === "jsonl") return parseJsonlUnit(unit, parseOpts);
		return parseVscdbUnit(unit, existingUpdatedMap, parseOpts);
	},
};
