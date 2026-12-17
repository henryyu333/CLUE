import { Database } from "../core/sqlite.ts";
import { zstdDecompressSync } from "../core/zstd.ts";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { DEFAULT_WORKSPACE_ROOTS, DEFAULT_WORKTREE_SUFFIXES } from "../core/config.ts";
import {
	disambiguateNonGitProjectKey,
	isHarnessInternalDir,
	isWindowsDrivePath,
	normalizePathForCompare,
	resolveProjectIdentity,
	stripWorktreeSuffix,
} from "../core/project.ts";
import { redactSecrets } from "../core/security.ts";
import { sliceCodePoints } from "../core/text.ts";

export interface ProjectDerivationOptions {
	worktreeSuffixes?: readonly string[];
	workspaceRoots?: readonly string[];
	projectAliases?: Readonly<Record<string, string>>;
	projectCache?: Map<string, string>;
	homeDir?: string;
}

export { redactSecrets };

export type RecallHarness = "agy" | "claude" | "codex" | "omp" | "pi" | "opencode" | "hermes";

export interface ParsedMessage {
	seq: number;
	role: "user" | "assistant";
	ts: string;
	content: string;
}

export interface ParsedSession {
	sourceKey: string;
	id: string;
	harness: RecallHarness;
	project: string;
	cwd: string;
	title: string;
	firstUserMsg: string;
	lastUserMsg: string;
	sourcePath: string;
	startedAt: string;
	updatedAt: string;
	isNoise: boolean;
	mtimeMs: number;
	sizeBytes: number;
	messages: ParsedMessage[];
}

export interface DiscoveredFile {
	sourceKey: string;
	harness: RecallHarness;
	path: string;
	mtimeMs: number;
	sizeBytes: number;
}

/**
 * High safety ceiling (256k code points) prevents pathological binary/dump OOM
 * while keeping real long plans, audits, and root-cause conclusions intact for
 * chunked indexing and `clue show --full`. Display layer still caps at 2,000 chars by default.
 */
const MAX_STORED_MSG_CHARS = 256_000;
const ANCHOR_MSG_CAP = 120;

function statSqliteWithWal(dbPath: string): { mtimeMs: number; sizeBytes: number } {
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

function cleanMessageText(raw: string): string {
	let text = raw
		.replace(/^<USER_REQUEST>\s*/i, "")
		.replace(/\s*<\/USER_REQUEST>$/i, "")
		.trim();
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

function makeAnchorExcerpt(text: string): string {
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

function isTempEncodedDirName(name: string): boolean {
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
 * AGY transcripts carry no cwd. Infer the project from the workspace path the conversation mentions
 * most (at least 3 times), e.g. `/Users/me/workspace/clue/src/...` → `clue`.
 */
function inferProjectFromMentions(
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

function extractTextFromContent(content: unknown): string {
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

function walkFiles(dir: string, matcher: (name: string) => boolean, maxDepth = 5, depth = 0): string[] {
	if (depth > maxDepth || !existsSync(dir)) return [];
	const out: string[] = [];
	let entries;
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return out;
	}
	for (const ent of entries) {
		const full = join(dir, ent.name);
		if (ent.isDirectory()) {
			out.push(...walkFiles(full, matcher, maxDepth, depth + 1));
		} else if (ent.isFile() && matcher(ent.name)) {
			out.push(full);
		}
	}
	return out;
}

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

function readLinesFlexible(filePath: string): string[] {
	const buf = readFileSync(filePath);
	const raw = filePath.endsWith(".zst")
		? new TextDecoder().decode(zstdDecompressSync(buf))
		: buf.toString("utf8");
	return raw.split("\n");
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

export function loadOpenCodeSessions(
	homeDir = homedir(),
	existingUpdated?: Map<string, string>,
	opts?: ProjectDerivationOptions,
): {
	dbPath: string;
	mtimeMs: number;
	sizeBytes: number;
	sessions: ParsedSession[];
	skippedSessions: number;
} | null {
	const dbPath = join(homeDir, ".local", "share", "opencode", "opencode.db");
	if (!existsSync(dbPath)) return null;
	const st = statSqliteWithWal(dbPath);
	const db = new Database(dbPath, { readonly: true });
	try {
		db.exec("PRAGMA busy_timeout = 3000;");
		const tables = new Set(
			(db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(row => row.name),
		);
		const hasV2 = tables.has("session_v2") && tables.has("session_message");
		const hasLegacy = tables.has("session") && tables.has("message");
		if (!hasV2 && !hasLegacy) {
			if (tables.size === 0) {
				return { dbPath, mtimeMs: st.mtimeMs, sizeBytes: st.sizeBytes, sessions: [], skippedSessions: 0 };
			}
			throw new Error("Unsupported OpenCode database: missing session_v2/session_message or legacy session/message tables");
		}
		const columns = "id, directory, title, time_created, time_updated, parent_id";
		type OpenCodeSession = {
			id: string;
			directory: string;
			title: string;
			time_created: number;
			time_updated: number;
			parent_id: string | null;
			v2: number;
		};
		const queries = [
			...(hasV2 ? [`SELECT ${columns}, 1 AS v2 FROM session_v2`] : []),
			...(hasLegacy ? [`SELECT ${columns}, 0 AS v2 FROM session${hasV2 ? " WHERE id NOT IN (SELECT id FROM session_v2)" : ""}`] : []),
		];
		const rawSessions = db.query(`${queries.join(" UNION ALL ")} ORDER BY time_updated DESC`).all() as OpenCodeSession[];

		const changedSessions: typeof rawSessions = [];
		let skippedSessions = 0;
		for (const s of rawSessions) {
			const updatedIso = s.time_updated ? new Date(s.time_updated).toISOString() : new Date(st.mtimeMs).toISOString();
			const prev = existingUpdated?.get(`opencode:${s.id}`);
			if (prev && prev === updatedIso) {
				skippedSessions++;
				continue;
			}
			changedSessions.push(s);
		}
		if (changedSessions.length === 0) {
			return { dbPath, mtimeMs: st.mtimeMs, sizeBytes: st.sizeBytes, sessions: [], skippedSessions };
		}

		const legacyMsgStmt = hasLegacy
			? db.query(
					tables.has("part")
						? `SELECT m.id, m.time_created, m.data as msg_data, p.data as part_data, NULL as msg_type
						   FROM message m
						   LEFT JOIN part p ON p.message_id = m.id
						   WHERE m.session_id = ?
						   ORDER BY m.time_created ASC, p.time_created ASC`
						: `SELECT id, time_created, data as msg_data, NULL as part_data, NULL as msg_type
						   FROM message
						   WHERE session_id = ?
						   ORDER BY time_created ASC`,
				)
			: null;
		const v2MsgStmt = hasV2
			? db.query(
					tables.has("session_part")
						? `SELECT m.id, m.time_created, m.data as msg_data, p.data as part_data, m.type as msg_type
						   FROM session_message m
						   LEFT JOIN session_part p ON p.message_id = m.id
						   WHERE m.session_id = ?
						   ORDER BY m.seq ASC, p.ordinal ASC`
						: `SELECT id, time_created, data as msg_data, NULL as part_data, type as msg_type
						   FROM session_message
						   WHERE session_id = ?
						   ORDER BY seq ASC`,
				)
			: null;

		const sessions: ParsedSession[] = [];
		for (const s of changedSessions) {
			const joinedRows = (s.v2 ? v2MsgStmt! : legacyMsgStmt!).all(s.id) as Array<{
				id: string;
				time_created: number;
				msg_data: string;
				part_data: string | null;
				msg_type: string | null;
			}>;
			const grouped = new Map<
				string,
				{ role: "user" | "assistant"; time_created: number; partTexts: string[]; inlineTexts: string[] }
			>();
			for (const row of joinedRows) {
				let entry = grouped.get(row.id);
				if (!entry) {
					let meta: Record<string, unknown>;
					try {
						meta = JSON.parse(row.msg_data) as Record<string, unknown>;
					} catch {
						continue;
					}
					const role = row.msg_type ?? meta.role;
					if (role !== "user" && role !== "assistant") continue;
					const inlineTexts: string[] = [];
					if (s.v2 && role === "user" && typeof meta.text === "string") {
						inlineTexts.push(meta.text);
					}
					if (s.v2 && role === "assistant" && Array.isArray(meta.content)) {
						for (const part of meta.content) {
							if (part && typeof part === "object" && (part as Record<string, unknown>).type === "text") {
								const t = (part as Record<string, unknown>).text;
								if (typeof t === "string") inlineTexts.push(t);
							}
						}
					}
					entry = { role, time_created: row.time_created, partTexts: [], inlineTexts };
					grouped.set(row.id, entry);
				}
				if (row.part_data) {
					try {
						const pd = JSON.parse(row.part_data) as Record<string, unknown>;
						if (pd.type === "text" && typeof pd.text === "string") entry.partTexts.push(pd.text);
					} catch {
						// ignore
					}
				}
			}

			const messages: ParsedMessage[] = [];
			let firstUserMsg = "";
			let lastUserMsg = "";
			for (const entry of grouped.values()) {
				const texts = entry.partTexts.length > 0 ? entry.partTexts : entry.inlineTexts;
				const cleaned = cleanMessageText(texts.join("\n"));
				if (!cleaned) continue;
				if (entry.role === "user") {
					const ex = makeAnchorExcerpt(cleaned);
					if (!firstUserMsg) firstUserMsg = ex;
					lastUserMsg = ex;
				}
				const ts = entry.time_created ? new Date(entry.time_created).toISOString() : "";
				messages.push({ seq: messages.length + 1, role: entry.role, ts, content: cleaned });
			}
			if (messages.length === 0) continue;
			sessions.push({
				sourceKey: `opencode:${s.id}`,
				id: `opencode:${s.id}`,
				harness: "opencode",
				project: deriveProjectFromPath(
					s.directory || "",
					opts?.worktreeSuffixes,
					opts?.workspaceRoots,
					opts?.projectAliases,
					opts?.projectCache,
					opts?.homeDir ?? homeDir,
				),
				cwd: s.directory || "",
				title: s.title || messages[0]!.content.slice(0, 80),
				firstUserMsg,
				lastUserMsg,
				sourcePath: dbPath,
				startedAt: s.time_created ? new Date(s.time_created).toISOString() : new Date(st.mtimeMs).toISOString(),
				updatedAt: s.time_updated ? new Date(s.time_updated).toISOString() : new Date(st.mtimeMs).toISOString(),
				isNoise: Boolean(s.parent_id) || isTempDirectory(s.directory || ""),
				mtimeMs: st.mtimeMs,
				sizeBytes: st.sizeBytes,
				messages,
			});
		}
		return { dbPath, mtimeMs: st.mtimeMs, sizeBytes: st.sizeBytes, sessions, skippedSessions };
	} finally {
		db.close();
	}
}

export function loadHermesSessions(
	homeDir = homedir(),
	existingUpdated?: Map<string, string>,
	opts?: ProjectDerivationOptions,
): {
	dbPath: string;
	mtimeMs: number;
	sizeBytes: number;
	sessions: ParsedSession[];
	skippedSessions: number;
} | null {
	const dbPath = join(homeDir, ".hermes", "state.db");
	if (!existsSync(dbPath)) return null;
	const st = statSqliteWithWal(dbPath);
	const db = new Database(dbPath, { readonly: true });
	try {
		db.exec("PRAGMA busy_timeout = 3000;");
		const rawSessions = db
			.query(
				`SELECT id, source, display_name, cwd, started_at, ended_at, parent_session_id
				 FROM sessions ORDER BY started_at DESC`,
			)
			.all() as Array<{
			id: string;
			source: string;
			display_name: string | null;
			cwd: string | null;
			started_at: number;
			ended_at: number | null;
			parent_session_id: string | null;
		}>;

		const changedSessions: Array<{ row: (typeof rawSessions)[number]; startedIso: string; updatedIso: string }> = [];
		let skippedSessions = 0;
		for (const s of rawSessions) {
			const startedIso = s.started_at ? new Date(s.started_at * 1000).toISOString() : new Date(st.mtimeMs).toISOString();
			const updatedIso = s.ended_at ? new Date(s.ended_at * 1000).toISOString() : startedIso;
			const prev = existingUpdated?.get(`hermes:${s.id}`);
			if (prev && prev === updatedIso && s.ended_at !== null) {
				skippedSessions++;
				continue;
			}
			changedSessions.push({ row: s, startedIso, updatedIso });
		}
		if (changedSessions.length === 0) {
			return { dbPath, mtimeMs: st.mtimeMs, sizeBytes: st.sizeBytes, sessions: [], skippedSessions };
		}

		const msgStmt = db.query(
			`SELECT role, content, timestamp FROM messages
			 WHERE session_id = ? AND role IN ('user', 'assistant') AND COALESCE(_compressed_summary, 0) = 0
			 ORDER BY id ASC`,
		);

		const noiseSources = new Set(["cron", "subagent", "kanban", "tool"]);
		const sessions: ParsedSession[] = [];
		for (const { row: s, startedIso, updatedIso } of changedSessions) {
			const rawMsgs = msgStmt.all(s.id) as Array<{ role: "user" | "assistant"; content: string | null; timestamp: number }>;
			const messages: ParsedMessage[] = [];
			let firstUserMsg = "";
			let lastUserMsg = "";
			for (const m of rawMsgs) {
				if (!m.content) continue;
				const cleaned = cleanMessageText(m.content);
				if (!cleaned) continue;
				if (m.role === "user") {
					const ex = makeAnchorExcerpt(cleaned);
					if (!firstUserMsg) firstUserMsg = ex;
					lastUserMsg = ex;
				}
				const ts = m.timestamp ? new Date(m.timestamp * 1000).toISOString() : "";
				messages.push({ seq: messages.length + 1, role: m.role, ts, content: cleaned });
			}
			if (messages.length === 0) continue;
			sessions.push({
				sourceKey: `hermes:${s.id}`,
				id: `hermes:${s.id}`,
				harness: "hermes",
				project: deriveProjectFromPath(
					s.cwd || "",
					opts?.worktreeSuffixes,
					opts?.workspaceRoots,
					opts?.projectAliases,
					opts?.projectCache,
					opts?.homeDir ?? homeDir,
				),
				cwd: s.cwd || "",
				title: s.display_name || messages[0]!.content.slice(0, 80),
				firstUserMsg,
				lastUserMsg,
				sourcePath: dbPath,
				startedAt: startedIso,
				updatedAt: updatedIso,
				isNoise: noiseSources.has(String(s.source || "").toLowerCase()) || Boolean(s.parent_session_id) || isTempDirectory(s.cwd || ""),
				mtimeMs: st.mtimeMs,
				sizeBytes: st.sizeBytes,
				messages,
			});
		}
		return { dbPath, mtimeMs: st.mtimeMs, sizeBytes: st.sizeBytes, sessions, skippedSessions };
	} finally {
		db.close();
	}
}
