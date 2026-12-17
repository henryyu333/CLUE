import { existsSync, readdirSync, readFileSync, statSync, type Stats } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
	buildParsedSession,
	editorGlobalStoragePaths,
	normalizeIsoTimestamp,
} from "./common.ts";
import type {
	HarnessLogParser,
	ParsedSession,
	ProjectDerivationOptions,
	SourceUnit,
} from "./types.ts";

const TASK_PACKAGES: Record<"cline" | "roo", string> = {
	cline: "saoudrizwan.claude-dev",
	roo: "rooveterinaryinc.roo-cline",
};

const ENV_DETAILS_RE = /<environment_details>[\s\S]*?<\/environment_details>/g;
const ENV_DETAILS_BLOCK_RE = /<environment_details>([\s\S]*?)<\/environment_details>/g;
const ENV_CWD_PAREN_RE = /# Current Working Directory \(([^)\r\n]+)\)/;
const ENV_CWD_COLON_RE = /Current Working Directory:\s*([^\r\n]+)/;

function extractEnvDetailsCwd(rawContent: string): string {
	for (const match of rawContent.matchAll(ENV_DETAILS_BLOCK_RE)) {
		const block = match[1] ?? "";
		const paren = block.match(ENV_CWD_PAREN_RE);
		if (paren?.[1]?.trim()) return paren[1].trim();
		const colon = block.match(ENV_CWD_COLON_RE);
		if (colon?.[1]?.trim()) return colon[1].trim();
	}
	return "";
}

function normalizeRole(value: unknown): "user" | "assistant" | null {
	if (typeof value !== "string") return null;
	const raw = value.trim().toLowerCase();
	if (raw === "user" || raw === "human") return "user";
	if (raw === "assistant" || raw === "ai" || raw === "model" || raw === "bot") return "assistant";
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

function parseTaskHistory(
	unit: SourceUnit,
	harness: "cline" | "roo",
	opts?: ProjectDerivationOptions,
): { sessions: ParsedSession[]; skippedSessions: number } {
	let history: unknown;
	try {
		history = JSON.parse(readFileSync(unit.path, "utf8")) as unknown;
	} catch {
		return { sessions: [], skippedSessions: 0 };
	}
	let metadata: Record<string, unknown> = {};
	const metadataPath = typeof unit.meta?.metadataPath === "string" ? unit.meta.metadataPath : undefined;
	if (metadataPath && existsSync(metadataPath)) {
		try {
			const parsed = JSON.parse(readFileSync(metadataPath, "utf8")) as unknown;
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) metadata = parsed as Record<string, unknown>;
		} catch {
			// Optional metadata may be malformed; keep parsing the transcript.
		}
	}
	let list: unknown = history;
	if (history && typeof history === "object" && !Array.isArray(history)) {
		const obj = history as Record<string, unknown>;
		list = pickField(obj, ["messages", "conversation", "history", "apiConversationHistory"]);
		if (!Array.isArray(list) && normalizeRole(pickField(obj, ["role", "type", "sender"]))) list = [history];
	}
	const messages: Array<{ role: "user" | "assistant"; ts?: string; content: string }> = [];
	let envDetailsCwd = "";
	if (Array.isArray(list)) {
		for (const item of list) {
			if (!item || typeof item !== "object") continue;
			const row = item as Record<string, unknown>;
			const role = normalizeRole(pickField(row, ["role", "type", "sender", "author"]));
			if (!role) continue;
			const rawContent = extractText(pickField(row, ["content", "text", "message", "body"]));
			if (!envDetailsCwd) envDetailsCwd = extractEnvDetailsCwd(rawContent);
			const content = rawContent.replace(ENV_DETAILS_RE, "").trim();
			if (!content) continue;
			const tsRaw = pickField(row, ["timestamp", "createdAt", "created_at", "ts"]);
			messages.push({
				role,
				content,
				ts: tsRaw !== undefined ? normalizeIsoTimestamp(tsRaw, unit.mtimeMs) : undefined,
			});
		}
	}
	const taskId = typeof unit.meta?.taskId === "string" && unit.meta.taskId.trim()
		? unit.meta.taskId.trim()
		: basename(dirname(unit.path));
	const id = `${harness}:${taskId}`;
	const cwdRaw = pickField(metadata, [
		"cwd",
		"workspace",
		"workspacePath",
		"workspace_path",
		"workingDirectory",
		"working_dir",
		"workspace_root",
		"projectPath",
		"folderPath",
		"directory",
	]);
	const titleRaw = pickField(metadata, ["title", "task", "name", "description"]);
	const createdRaw = pickField(metadata, ["createdAt", "created_at", "timestamp", "startTime"]);
	const updatedRaw = pickField(metadata, ["updatedAt", "updated_at", "lastUpdatedAt", "timestamp"]);
	const session = buildParsedSession({
		sourceKey: id,
		id,
		harness,
		sourcePath: unit.path,
		mtimeMs: unit.mtimeMs,
		sizeBytes: unit.sizeBytes,
		messages,
		cwd: typeof cwdRaw === "string" && cwdRaw.trim() ? cwdRaw : envDetailsCwd,
		title: typeof titleRaw === "string" ? titleRaw : undefined,
		fallbackTitle: taskId,
		startedAt: createdRaw !== undefined ? normalizeIsoTimestamp(createdRaw, unit.mtimeMs) : undefined,
		updatedAt: updatedRaw !== undefined ? normalizeIsoTimestamp(updatedRaw, unit.mtimeMs) : undefined,
		inferFromMentionsWhenNoCwd: true,
		opts,
	});
	return { sessions: session ? [session] : [], skippedSessions: 0 };
}

function createClineRooParser(harness: "cline" | "roo"): HarnessLogParser {
	const pkg = TASK_PACKAGES[harness];
	return {
		name: harness,
		discover(homeDir): SourceUnit[] {
			const units: SourceUnit[] = [];
			for (const storageRoot of editorGlobalStoragePaths(homeDir)) {
				const tasksDir = join(storageRoot, pkg, "tasks");
				if (!existsSync(tasksDir)) continue;
				let entries;
				try {
					entries = readdirSync(tasksDir, { withFileTypes: true });
				} catch {
					continue;
				}
				for (const entry of entries) {
					if (!entry.isDirectory()) continue;
					const taskDir = join(tasksDir, entry.name);
					const historyPath = join(taskDir, "api_conversation_history.json");
					if (!existsSync(historyPath)) continue;
					try {
						const historyStat = statSync(historyPath);
						if (!historyStat.isFile()) continue;
						const metadataPath = join(taskDir, "task_metadata.json");
						let metadataStat: Stats | null = null;
						if (existsSync(metadataPath)) {
							try {
								metadataStat = statSync(metadataPath);
							} catch {
								metadataStat = null;
							}
						}
						const mtimeMs = Math.max(Math.floor(historyStat.mtimeMs), metadataStat ? Math.floor(metadataStat.mtimeMs) : 0);
						const sizeBytes = historyStat.size + (metadataStat ? metadataStat.size : 0);
						if (sizeBytes === 0) continue;
						units.push({
							sourceKey: `${harness}:${historyPath}`,
							harness,
							path: historyPath,
							mtimeMs,
							sizeBytes,
							meta: {
								kind: "cline-roo-task",
								taskId: entry.name,
								...(metadataStat ? { metadataPath } : {}),
							},
						});
					} catch {
						// skip unreadable task
					}
				}
			}
			return units;
		},
		parseUnit(unit, _existingUpdatedMap, parseOpts) {
			try {
				return parseTaskHistory(unit, harness, parseOpts);
			} catch {
				return { sessions: [], skippedSessions: 0 };
			}
		},
	};
}

export const clineParser: HarnessLogParser = createClineRooParser("cline");
export const rooParser: HarnessLogParser = createClineRooParser("roo");
export { createClineRooParser };
