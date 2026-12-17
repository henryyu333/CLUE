import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { openSqlite } from "../../core/sqlite.ts";
import {
	cleanMessageText,
	deriveProjectFromPath,
	isTempDirectory,
	makeAnchorExcerpt,
	statSqliteWithWal,
} from "./common.ts";
import type {
	HarnessLogParser,
	ParsedMessage,
	ParsedSession,
	ProjectDerivationOptions,
	SourceUnit,
} from "./types.ts";

function opencodeDbPath(homeDir: string): string {
	return join(homeDir, ".local", "share", "opencode", "opencode.db");
}

function parseUnit(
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
		const hasV2 = tables.has("session_v2") && tables.has("session_message");
		const hasLegacy = tables.has("session") && tables.has("message");
		if (!hasV2 && !hasLegacy) {
			if (tables.size === 0) {
				return { sessions: [], skippedSessions: 0 };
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
			const updatedIso = s.time_updated ? new Date(s.time_updated).toISOString() : new Date(unit.mtimeMs).toISOString();
			const prev = existingUpdated?.get(`opencode:${s.id}`);
			if (prev && prev === updatedIso) {
				skippedSessions++;
				continue;
			}
			changedSessions.push(s);
		}
		if (changedSessions.length === 0) {
			return { sessions: [], skippedSessions };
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
		const projectOpts = opts?.homeDir ? opts : { ...opts, homeDir: opts?.homeDir ?? homedir() };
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
					projectOpts.worktreeSuffixes,
					projectOpts.workspaceRoots,
					projectOpts.projectAliases,
					projectOpts.projectCache,
					projectOpts.homeDir,
				),
				cwd: s.directory || "",
				title: s.title || messages[0]!.content.slice(0, 80),
				firstUserMsg,
				lastUserMsg,
				sourcePath: unit.path,
				startedAt: s.time_created ? new Date(s.time_created).toISOString() : new Date(unit.mtimeMs).toISOString(),
				updatedAt: s.time_updated ? new Date(s.time_updated).toISOString() : new Date(unit.mtimeMs).toISOString(),
				isNoise: Boolean(s.parent_id) || isTempDirectory(s.directory || ""),
				mtimeMs: unit.mtimeMs,
				sizeBytes: unit.sizeBytes,
				messages,
			});
		}
		return { sessions, skippedSessions };
	} finally {
		db.close();
	}
}

export const opencodeParser: HarnessLogParser = {
	name: "opencode",
	discover(homeDir): SourceUnit[] {
		const dbPath = opencodeDbPath(homeDir);
		if (!existsSync(dbPath)) return [];
		try {
			const st = statSqliteWithWal(dbPath);
			return [{ sourceKey: "db:opencode", harness: "opencode", path: dbPath, mtimeMs: st.mtimeMs, sizeBytes: st.sizeBytes }];
		} catch {
			return [];
		}
	},
	parseUnit(unit, existingUpdatedMap, parseOpts) {
		return parseUnit(unit, existingUpdatedMap, parseOpts);
	},
};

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
	const dbPath = opencodeDbPath(homeDir);
	if (!existsSync(dbPath)) return null;
	const st = statSqliteWithWal(dbPath);
	const unit: SourceUnit = { sourceKey: "db:opencode", harness: "opencode", path: dbPath, mtimeMs: st.mtimeMs, sizeBytes: st.sizeBytes };
	const res = parseUnit(unit, existingUpdated ?? new Map(), { ...opts, homeDir: opts?.homeDir ?? homeDir });
	return { dbPath, mtimeMs: st.mtimeMs, sizeBytes: st.sizeBytes, sessions: res.sessions, skippedSessions: res.skippedSessions };
}
