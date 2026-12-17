import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
	cleanMessageText,
	deriveProjectFromPath,
	extractTextFromContent,
	inferProjectFromMentions,
	isTempDirectory,
	isTempEncodedDirName,
	makeAnchorExcerpt,
	readLinesFlexible,
	walkFiles,
} from "./common.ts";
import type {
	DiscoveredFile,
	HarnessLogParser,
	ParsedMessage,
	ParsedSession,
	ProjectDerivationOptions,
	RecallHarness,
} from "./types.ts";

export function discoverFileSources(homeDir = homedir(), filterHarness?: RecallHarness): DiscoveredFile[] {
	const files: DiscoveredFile[] = [];
	const pushFile = (harness: RecallHarness, filePath: string) => {
		try {
			const st = statSync(filePath);
			if (!st.isFile() || st.size === 0) return;
			files.push({
				sourceKey: `${harness}:${filePath}`,
				harness,
				path: filePath,
				mtimeMs: Math.floor(st.mtimeMs),
				sizeBytes: st.size,
			});
		} catch {
			// skip unreadable
		}
	};

	if (!filterHarness || filterHarness === "agy") {
		// AGY isolates storage by client mode. Prefer the full transcript and the current
		// CLI/ACP copies when the same conversation UUID exists in more than one mode.
		const sessions = new Map<string, { path: string; priority: number }>();
		for (const [priority, mode] of ["antigravity-cli", "antigravity-acp", "antigravity"].entries()) {
			const brainDir = join(homeDir, ".gemini", mode, "brain");
			if (!existsSync(brainDir)) continue;
			try {
				for (const ent of readdirSync(brainDir, { withFileTypes: true })) {
					if (!ent.isDirectory()) continue;
					const logsDir = join(brainDir, ent.name, ".system_generated", "logs");
					const full = join(logsDir, "transcript_full.jsonl");
					const path = existsSync(full) ? full : join(logsDir, "transcript.jsonl");
					if (!existsSync(path)) continue;
					const current = sessions.get(ent.name);
					if (!current || priority < current.priority) sessions.set(ent.name, { path, priority });
				}
			} catch {
				// ignore unreadable mode directories
			}
		}
		for (const { path } of sessions.values()) pushFile("agy", path);
	}

	if (!filterHarness || filterHarness === "claude") {
		for (const f of walkFiles(join(homeDir, ".claude", "projects"), n => n.endsWith(".jsonl"), 3)) {
			pushFile("claude", f);
		}
	}

	if (!filterHarness || filterHarness === "codex") {
		const isCodexFile = (n: string) => n.endsWith(".jsonl") || n.endsWith(".jsonl.zst");
		for (const f of walkFiles(join(homeDir, ".codex", "sessions"), isCodexFile, 5)) {
			pushFile("codex", f);
		}
		for (const f of walkFiles(join(homeDir, ".codex", "archived_sessions"), isCodexFile, 2)) {
			pushFile("codex", f);
		}
	}

	if (!filterHarness || filterHarness === "omp") {
		for (const f of walkFiles(join(homeDir, ".omp", "agent", "sessions"), n => n.endsWith(".jsonl"), 4)) {
			pushFile("omp", f);
		}
	}

	if (!filterHarness || filterHarness === "pi") {
		for (const f of walkFiles(join(homeDir, ".pi", "agent", "sessions"), n => n.endsWith(".jsonl"), 4)) {
			pushFile("pi", f);
		}
	}

	return files;
}

export function parseFileSession(
	file: DiscoveredFile,
	opts?: ProjectDerivationOptions,
): ParsedSession | null {
	let lines: string[];
	try {
		lines = readLinesFlexible(file.path);
	} catch {
		return null;
	}

	const messages: ParsedMessage[] = [];
	let sessionId = "";
	let cwd = "";
	let title = "";
	let firstUserMsg = "";
	let lastUserMsg = "";
	let startedAt = "";
	let updatedAt = "";
	let isNoise = false;

	const recordMsg = (role: "user" | "assistant", rawText: string, ts: string) => {
		const text = cleanMessageText(rawText);
		if (!text) return;
		if (!startedAt && ts) startedAt = ts;
		if (ts) updatedAt = ts;
		if (role === "user") {
			const excerpt = makeAnchorExcerpt(text);
			if (!firstUserMsg) firstUserMsg = excerpt;
			lastUserMsg = excerpt;
			if (!title) title = text.replace(/\s+/g, " ").slice(0, 90);
		}
		messages.push({ seq: messages.length + 1, role, ts: ts || "", content: text });
	};

	if (file.harness === "agy") {
		const parts = file.path.split(/[/\\]+/);
		const brainIdx = parts.lastIndexOf("brain");
		sessionId = `agy:${brainIdx >= 0 && parts[brainIdx + 1] ? parts[brainIdx + 1] : basename(file.path)}`;
		for (const line of lines) {
			if (!line.trim()) continue;
			let obj: Record<string, unknown>;
			try {
				obj = JSON.parse(line) as Record<string, unknown>;
			} catch {
				continue;
			}
			const type = String(obj.type ?? "");
			const ts = String(obj.created_at ?? "");
			if (type === "USER_INPUT" && obj.source === "USER_EXPLICIT") {
				recordMsg("user", String(obj.content ?? ""), ts);
			} else if (type === "PLANNER_RESPONSE" && typeof obj.content === "string" && obj.content.trim()) {
				recordMsg("assistant", obj.content, ts);
			}
		}
	} else if (file.harness === "claude") {
		sessionId = `claude:${basename(file.path, ".jsonl")}`;
		cwd = basename(join(file.path, ".."));
		for (const line of lines) {
			if (!line.trim()) continue;
			let obj: Record<string, unknown>;
			try {
				obj = JSON.parse(line) as Record<string, unknown>;
			} catch {
				continue;
			}
			if (obj.isSidechain === true) isNoise = true;
			if (typeof obj.cwd === "string" && obj.cwd) cwd = obj.cwd;
			const type = String(obj.type ?? "");
			if (type !== "user" && type !== "assistant") continue;
			const msg = (obj.message ?? {}) as Record<string, unknown>;
			const role = msg.role === "user" || type === "user" ? "user" : "assistant";
			const text = extractTextFromContent(msg.content);
			recordMsg(role, text, String(obj.timestamp ?? ""));
		}
	} else if (file.harness === "codex") {
		sessionId = `codex:${basename(file.path).replace(/\.jsonl(\.zst)?$/, "")}`;
		for (const line of lines) {
			if (!line.trim()) continue;
			let obj: Record<string, unknown>;
			try {
				obj = JSON.parse(line) as Record<string, unknown>;
			} catch {
				continue;
			}
			const type = String(obj.type ?? "");
			const ts = String(obj.timestamp ?? "");
			const payload = (obj.payload ?? {}) as Record<string, unknown>;
			if (type === "session_meta") {
				if (typeof payload.session_id === "string" && payload.session_id) {
					sessionId = `codex:${payload.session_id}`;
				}
				if (typeof payload.cwd === "string" && payload.cwd) cwd = payload.cwd;
			} else if (type === "response_item" && payload.type === "message") {
				const role = payload.role;
				if (role !== "user" && role !== "assistant") continue;
				const text = extractTextFromContent(payload.content);
				recordMsg(role, text, ts);
			}
		}
	} else if (file.harness === "omp" || file.harness === "pi") {
		const baseId = basename(file.path, ".jsonl");
		sessionId = `${file.harness}:${baseId}`;
		if (file.harness === "omp" && !/^\d{4}-\d{2}-\d{2}T/.test(baseId)) {
			isNoise = true;
		}
		for (const line of lines) {
			if (!line.trim()) continue;
			let obj: Record<string, unknown>;
			try {
				obj = JSON.parse(line) as Record<string, unknown>;
			} catch {
				continue;
			}
			const type = String(obj.type ?? "");
			if (type === "session") {
				if (typeof obj.id === "string" && obj.id) sessionId = `${file.harness}:${obj.id}`;
				if (typeof obj.cwd === "string" && obj.cwd) cwd = obj.cwd;
				if (typeof obj.timestamp === "string" && obj.timestamp && !startedAt) startedAt = obj.timestamp;
			} else if (type === "title" && typeof obj.title === "string" && obj.title.trim()) {
				title = obj.title.trim();
			} else if (type === "message") {
				const msg = (obj.message ?? {}) as Record<string, unknown>;
				const role = msg.role;
				if (role !== "user" && role !== "assistant") continue;
				const text = extractTextFromContent(msg.content);
				recordMsg(role, text, String(obj.timestamp ?? ""));
			}
		}
	}

	if (messages.length === 0) return null;

	if (!isNoise && (isTempDirectory(cwd) || (file.harness === "claude" && isTempEncodedDirName(basename(dirname(file.path)))))) {
		isNoise = true;
	}

	const fallbackIso = new Date(file.mtimeMs).toISOString();
	return {
		sourceKey: file.sourceKey,
		id: sessionId,
		harness: file.harness,
		project:
			file.harness === "agy" && !cwd
				? inferProjectFromMentions(messages, opts)
				: deriveProjectFromPath(
						cwd || basename(join(file.path, "..")),
						opts?.worktreeSuffixes,
						opts?.workspaceRoots,
						opts?.projectAliases,
						opts?.projectCache,
						opts?.homeDir,
					),
		cwd,
		title: title || basename(file.path),
		firstUserMsg,
		lastUserMsg,
		sourcePath: file.path,
		startedAt: startedAt || fallbackIso,
		updatedAt: updatedAt || fallbackIso,
		isNoise,
		mtimeMs: file.mtimeMs,
		sizeBytes: file.sizeBytes,
		messages,
	};
}

function legacyFileParser(harness: "agy" | "claude" | "codex" | "omp" | "pi"): HarnessLogParser {
	return {
		name: harness,
		discover(homeDir, opts) {
			return discoverFileSources(opts?.homeDir ?? homeDir, harness);
		},
		parseUnit(unit, _existingUpdatedMap, parseOpts) {
			const parsed = parseFileSession(unit, parseOpts);
			return { sessions: parsed ? [parsed] : [], skippedSessions: 0 };
		},
	};
}

export const legacyFileParsers: readonly HarnessLogParser[] = [
	legacyFileParser("agy"),
	legacyFileParser("claude"),
	legacyFileParser("codex"),
	legacyFileParser("omp"),
	legacyFileParser("pi"),
];
