import { statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { discoverAgyUnits, parseAgyUnit } from "./agy.ts";
import {
	cleanMessageText,
	deriveProjectFromPath,
	extractTextFromContent,
	isTempDirectory,
	isTempEncodedDirName,
	makeAnchorExcerpt,
	readLinesFlexible,
	walkFiles,
} from "./common.ts";
import { hasWithdrawnMessages, readPiTranscript, type PiTranscriptRead, type TranscriptTail } from "./pi-transcript.ts";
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
		for (const unit of discoverAgyUnits(homeDir)) {
			files.push({
				sourceKey: unit.sourceKey,
				harness: unit.harness,
				path: unit.path,
				mtimeMs: unit.mtimeMs,
				sizeBytes: unit.sizeBytes,
			});
		}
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
	if (file.harness === "agy") {
		return parseAgyUnit(file, opts).sessions[0] ?? null;
	}
	if (file.harness === "omp" || file.harness === "pi") {
		let read: PiTranscriptRead | null;
		try {
			read = readPiTranscript(file.path, `${file.harness}:${basename(file.path, ".jsonl")}`);
		} catch {
			return null;
		}
		return read && piSession(file, read, opts);
	}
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

	if (file.harness === "claude") {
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
	}

	if (messages.length === 0) return null;

	if (!isNoise && (isTempDirectory(cwd) || (file.harness === "claude" && isTempEncodedDirName(basename(dirname(file.path)))))) {
		isNoise = true;
	}

	const fallbackIso = new Date(file.mtimeMs).toISOString();
	return {
		...fileSessionBase(file, cwd, opts),
		id: sessionId,
		title: title || basename(file.path),
		firstUserMsg,
		lastUserMsg,
		startedAt: startedAt || fallbackIso,
		updatedAt: updatedAt || fallbackIso,
		isNoise,
		messages,
		rawLines: lines,
	};
}

function fileSessionBase(file: DiscoveredFile, cwd: string, opts?: ProjectDerivationOptions) {
	return {
		sourceKey: file.sourceKey,
		harness: file.harness,
		project: deriveProjectFromPath(
			cwd || basename(join(file.path, "..")),
			opts?.worktreeSuffixes,
			opts?.workspaceRoots,
			opts?.projectAliases,
			opts?.projectCache,
			opts?.homeDir,
		),
		cwd,
		sourcePath: file.path,
		mtimeMs: file.mtimeMs,
		sizeBytes: file.sizeBytes,
	};
}

function piSession(file: DiscoveredFile, read: PiTranscriptRead, opts?: ProjectDerivationOptions): ParsedSession | null {
	const { state } = read;
	if (state.msgCount === 0) return null;
	const fallbackIso = new Date(file.mtimeMs).toISOString();
	return {
		...fileSessionBase(file, state.cwd, opts),
		id: state.sessionId,
		title: state.title || state.fallbackTitle || basename(file.path),
		firstUserMsg: state.firstUserMsg,
		lastUserMsg: state.lastUserMsg,
		startedAt: state.startedAt || fallbackIso,
		updatedAt: state.updatedAt || fallbackIso,
		// OMP names its own conversations by timestamp; other files belong to subagents.
		isNoise: (file.harness === "omp" && !/^\d{4}-\d{2}-\d{2}T/.test(basename(file.path))) || isTempDirectory(state.cwd),
		messages: read.messages,
		toolCalls: read.calls,
		...(read.tail ? { tail: read.tail } : {}),
	};
}

function legacyFileParser(harness: "claude" | "codex" | "omp" | "pi"): HarnessLogParser {
	return {
		name: harness,
		discover(homeDir, opts) {
			return discoverFileSources(opts?.homeDir ?? homeDir, harness);
		},
		parseUnit(unit, _existingUpdatedMap, parseOpts) {
			const parsed = parseFileSession(unit, parseOpts);
			return { sessions: parsed ? [parsed] : [], skippedSessions: 0 };
		},
		...(harness === "omp" || harness === "pi"
			? {
					hasWithdrawn: (unit: DiscoveredFile) => hasWithdrawnMessages(unit.path),
					resumeUnit(unit: DiscoveredFile, tail: TranscriptTail, parseOpts?: ProjectDerivationOptions) {
						const read = readPiTranscript(unit.path, `${harness}:${basename(unit.path, ".jsonl")}`, tail);
						return read && piSession(unit, read, parseOpts);
					},
				}
			: {}),
	};
}

export const legacyFileParsers: readonly HarnessLogParser[] = [
	legacyFileParser("claude"),
	legacyFileParser("codex"),
	legacyFileParser("omp"),
	legacyFileParser("pi"),
];
