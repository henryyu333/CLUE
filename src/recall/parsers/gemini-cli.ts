import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import {
	buildParsedSession,
	normalizeIsoTimestamp,
} from "./common.ts";
import type {
	HarnessLogParser,
	ParsedSession,
	ProjectDerivationOptions,
	SourceUnit,
} from "./types.ts";

function geminiChatsRoot(homeDir: string): string {
	return join(homeDir, ".gemini", "tmp");
}

function discoverGeminiFiles(homeDir: string): string[] {
	const tmpRoot = geminiChatsRoot(homeDir);
	if (!existsSync(tmpRoot)) return [];
	const files: string[] = [];
	let projectDirs: string[] = [];
	try {
		projectDirs = readdirSync(tmpRoot, { withFileTypes: true })
			.filter(entry => entry.isDirectory())
			.map(entry => join(tmpRoot, entry.name));
	} catch {
		return [];
	}
	for (const projectDir of projectDirs) {
		const chatsDir = join(projectDir, "chats");
		if (!existsSync(chatsDir)) continue;
		let names: string[] = [];
		try {
			names = readdirSync(chatsDir).sort();
		} catch {
			continue;
		}
		for (const name of names) {
			const isJsonl = name.endsWith(".jsonl");
			const isSessionJson = name.startsWith("session-") && name.endsWith(".json");
			const isCheckpointJson = name.startsWith("checkpoint-") && name.endsWith(".json");
			if (!isJsonl && !isSessionJson && !isCheckpointJson) continue;
			files.push(join(chatsDir, name));
		}
	}
	return files;
}

function normalizeRole(value: unknown): "user" | "assistant" | null {
	if (typeof value !== "string") return null;
	const raw = value.trim().toLowerCase();
	if (raw === "user" || raw === "human") return "user";
	if (raw === "model" || raw === "gemini" || raw === "assistant" || raw === "ai" || raw === "bot") return "assistant";
	return null;
}

function extractText(value: unknown): string {
	if (typeof value === "string") return value;
	if (Array.isArray(value)) {
		const parts: string[] = [];
		for (const item of value) {
			const text = extractText(item);
			if (text.trim()) parts.push(text);
		}
		return parts.join("\n");
	}
	if (value && typeof value === "object") {
		if ("text" in value && typeof value.text === "string") return value.text;
		if ("content" in value) return extractText(value.content);
		if ("parts" in value) return extractText(value.parts);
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

function extractMessageList(list: unknown, fallbackMs: number): Array<{ role: "user" | "assistant"; ts?: string; content: string }> {
	if (!Array.isArray(list)) return [];
	const out: Array<{ role: "user" | "assistant"; ts?: string; content: string }> = [];
	for (const item of list) {
		if (!item || typeof item !== "object") continue;
		const row = item as Record<string, unknown>;
		const role = normalizeRole(pickField(row, ["role", "type", "author", "sender"]));
		if (!role) continue;
		const content = extractText(pickField(row, ["content", "text", "parts", "message", "body"]));
		if (!content.trim()) continue;
		const tsRaw = pickField(row, ["timestamp", "created_at", "createdAt", "ts", "time"]);
		out.push({
			role,
			content,
			ts: tsRaw !== undefined ? normalizeIsoTimestamp(tsRaw, fallbackMs) : undefined,
		});
	}
	return out;
}

function parseJsonlUnit(
	unit: SourceUnit,
	opts?: ProjectDerivationOptions,
): { sessions: ParsedSession[]; skippedSessions: number } {
	let raw: string;
	try {
		raw = readFileSync(unit.path, "utf8");
	} catch {
		return { sessions: [], skippedSessions: 0 };
	}
	const messages: Array<{ role: "user" | "assistant"; ts?: string; content: string }> = [];
	let rawId = basename(unit.path, ".jsonl");
	let cwd = "";
	let title = "";
	let startedRaw: unknown;
	let updatedRaw: unknown;

	for (const line of raw.split(/\r?\n/)) {
		if (!line.trim()) continue;
		let obj: Record<string, unknown>;
		try {
			obj = JSON.parse(line) as Record<string, unknown>;
		} catch {
			continue;
		}
		if (!obj || typeof obj !== "object" || Array.isArray(obj)) continue;
		const sid = pickField(obj, ["sessionId", "session_id"]);
		if (typeof sid === "string" && sid.trim()) rawId = sid.trim();
		const cwdValue = pickField(obj, ["cwd", "projectRoot", "project_root", "workspace", "directory"]);
		if (typeof cwdValue === "string" && cwdValue.trim()) cwd = cwdValue.trim();
		const titleValue = pickField(obj, ["title", "summary", "name"]);
		if (typeof titleValue === "string" && titleValue.trim() && !title) title = titleValue.trim();
		if (startedRaw === undefined) startedRaw = pickField(obj, ["startTime", "start_time", "createdAt", "created_at", "timestamp"]);
		const updated = pickField(obj, ["lastUpdated", "last_updated", "updatedAt", "timestamp", "created_at"]);
		if (updated !== undefined) updatedRaw = updated;
		const embeddedMessages = pickField(obj, ["messages", "history", "turns"]);
		if (Array.isArray(embeddedMessages)) {
			messages.push(...extractMessageList(embeddedMessages, unit.mtimeMs));
			continue;
		}
		const role = normalizeRole(pickField(obj, ["role", "type", "author", "sender"]));
		if (!role) continue;
		const content = extractText(pickField(obj, ["content", "text", "parts", "message", "body"]));
		if (!content.trim()) continue;
		const tsRaw = pickField(obj, ["timestamp", "created_at", "createdAt", "ts", "time"]);
		messages.push({
			role,
			content,
			ts: tsRaw !== undefined ? normalizeIsoTimestamp(tsRaw, unit.mtimeMs) : undefined,
		});
	}
	const cleanId = rawId.startsWith("gemini:") ? rawId : `gemini:${rawId}`;
	const session = buildParsedSession({
		sourceKey: cleanId,
		id: cleanId,
		harness: "gemini",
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

function parseJsonUnit(
	unit: SourceUnit,
	opts?: ProjectDerivationOptions,
): { sessions: ParsedSession[]; skippedSessions: number } {
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(unit.path, "utf8")) as unknown;
	} catch {
		return { sessions: [], skippedSessions: 0 };
	}
	let rawId = basename(unit.path, ".json");
	let cwd = "";
	let title = "";
	let startedRaw: unknown;
	let updatedRaw: unknown;
	let messages: Array<{ role: "user" | "assistant"; ts?: string; content: string }> = [];
	if (Array.isArray(parsed)) {
		messages = extractMessageList(parsed, unit.mtimeMs);
	} else if (parsed && typeof parsed === "object") {
		const obj = parsed as Record<string, unknown>;
		const sid = pickField(obj, ["sessionId", "session_id", "conversationId"]);
		if (typeof sid === "string" && sid.trim()) rawId = sid.trim();
		else if (typeof obj.id === "string" && obj.id.trim()) rawId = obj.id.trim();
		const cwdValue = pickField(obj, ["cwd", "projectRoot", "project_root", "workspace", "directory"]);
		if (typeof cwdValue === "string") cwd = cwdValue.trim();
		const titleValue = pickField(obj, ["title", "summary", "name"]);
		if (typeof titleValue === "string") title = titleValue.trim();
		startedRaw = pickField(obj, ["startTime", "start_time", "createdAt", "created_at", "timestamp"]);
		updatedRaw = pickField(obj, ["lastUpdated", "last_updated", "updatedAt", "endTime", "timestamp"]);
		const list = pickField(obj, ["messages", "history", "turns", "chat"]);
		if (Array.isArray(list)) {
			messages = extractMessageList(list, unit.mtimeMs);
		} else {
			const role = normalizeRole(pickField(obj, ["role", "type", "author", "sender"]));
			if (role) {
				const content = extractText(pickField(obj, ["content", "text", "parts", "message", "body"]));
				if (content.trim()) messages = [{ role, content }];
			}
		}
	}
	const cleanId = rawId.startsWith("gemini:") ? rawId : `gemini:${rawId}`;
	const session = buildParsedSession({
		sourceKey: cleanId,
		id: cleanId,
		harness: "gemini",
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

export const geminiParser: HarnessLogParser = {
	name: "gemini",
	discover(homeDir): SourceUnit[] {
		const units: SourceUnit[] = [];
		for (const filePath of discoverGeminiFiles(homeDir)) {
			try {
				const st = statSync(filePath);
				if (!st.isFile() || st.size === 0) continue;
				units.push({
					sourceKey: `gemini:${filePath}`,
					harness: "gemini",
					path: filePath,
					mtimeMs: Math.floor(st.mtimeMs),
					sizeBytes: st.size,
					meta: { kind: filePath.endsWith(".jsonl") ? "jsonl" : "json" },
				});
			} catch {
				// skip unreadable chat file
			}
		}
		return units;
	},
	parseUnit(unit, _existingUpdatedMap, parseOpts) {
		try {
			return unit.meta?.kind === "jsonl" ? parseJsonlUnit(unit, parseOpts) : parseJsonUnit(unit, parseOpts);
		} catch {
			return { sessions: [], skippedSessions: 0 };
		}
	},
};
