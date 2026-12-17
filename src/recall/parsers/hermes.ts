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

function hermesDbPath(homeDir: string): string {
	return join(homeDir, ".hermes", "state.db");
}

function parseUnit(
	unit: SourceUnit,
	existingUpdated?: Map<string, string>,
	opts?: ProjectDerivationOptions,
): { sessions: ParsedSession[]; skippedSessions: number } {
	const db = openSqlite(unit.path, { readonly: true });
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
			const startedIso = s.started_at ? new Date(s.started_at * 1000).toISOString() : new Date(unit.mtimeMs).toISOString();
			const updatedIso = s.ended_at ? new Date(s.ended_at * 1000).toISOString() : startedIso;
			const prev = existingUpdated?.get(`hermes:${s.id}`);
			if (prev && prev === updatedIso && s.ended_at !== null) {
				skippedSessions++;
				continue;
			}
			changedSessions.push({ row: s, startedIso, updatedIso });
		}
		if (changedSessions.length === 0) {
			return { sessions: [], skippedSessions };
		}

		const msgStmt = db.query(
			`SELECT role, content, timestamp FROM messages
			 WHERE session_id = ? AND role IN ('user', 'assistant') AND COALESCE(_compressed_summary, 0) = 0
			 ORDER BY id ASC`,
		);

		const noiseSources = new Set(["cron", "subagent", "kanban", "tool"]);
		const sessions: ParsedSession[] = [];
		const projectOpts = opts?.homeDir ? opts : { ...opts, homeDir: opts?.homeDir ?? homedir() };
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
					projectOpts.worktreeSuffixes,
					projectOpts.workspaceRoots,
					projectOpts.projectAliases,
					projectOpts.projectCache,
					projectOpts.homeDir,
				),
				cwd: s.cwd || "",
				title: s.display_name || messages[0]!.content.slice(0, 80),
				firstUserMsg,
				lastUserMsg,
				sourcePath: unit.path,
				startedAt: startedIso,
				updatedAt: updatedIso,
				isNoise: noiseSources.has(String(s.source || "").toLowerCase()) || Boolean(s.parent_session_id) || isTempDirectory(s.cwd || ""),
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

export const hermesParser: HarnessLogParser = {
	name: "hermes",
	discover(homeDir): SourceUnit[] {
		const dbPath = hermesDbPath(homeDir);
		if (!existsSync(dbPath)) return [];
		try {
			const st = statSqliteWithWal(dbPath);
			return [{ sourceKey: "db:hermes", harness: "hermes", path: dbPath, mtimeMs: st.mtimeMs, sizeBytes: st.sizeBytes }];
		} catch {
			return [];
		}
	},
	parseUnit(unit, existingUpdatedMap, parseOpts) {
		return parseUnit(unit, existingUpdatedMap, parseOpts);
	},
};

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
	const dbPath = hermesDbPath(homeDir);
	if (!existsSync(dbPath)) return null;
	const st = statSqliteWithWal(dbPath);
	const unit: SourceUnit = { sourceKey: "db:hermes", harness: "hermes", path: dbPath, mtimeMs: st.mtimeMs, sizeBytes: st.sizeBytes };
	const res = parseUnit(unit, existingUpdated ?? new Map(), { ...opts, homeDir: opts?.homeDir ?? homeDir });
	return { dbPath, mtimeMs: st.mtimeMs, sizeBytes: st.sizeBytes, sessions: res.sessions, skippedSessions: res.skippedSessions };
}
