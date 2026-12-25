import type { CluePaths } from "../core/config.ts";
import { traceSessionKey } from "../core/boot-record.ts";
import { queryMemoryCommits } from "../core/git.ts";
import { isMergedEntry, readMemories } from "../core/memory-store.ts";
import type { SqlDatabase } from "../core/sqlite.ts";
import { openRecallDbForRead } from "./db.ts";

/** Which conversation a memory was written in, taken from the commit that wrote it. */
export interface MemoryOrigin {
	sessionId: string;
	harness: string;
	project: string;
	recordedAt: string;
	quote?: string;
}

export interface MemorySourceMessage {
	seq: number;
	role: string;
	ts: string;
	content: string;
}

export interface MemorySource {
	schemaVersion: 2;
	id: number;
	/**
	 * quote: `anchorSeq` is the user message containing the saved words.
	 * moment: `anchorSeq` is the last user message before the memory was written.
	 * session: only the conversation is known. none: no indexed conversation.
	 */
	status: "quote" | "moment" | "session" | "none";
	origin: MemoryOrigin | null;
	anchorSeq: number | null;
	messages: MemorySourceMessage[];
}

interface Write {
	session: string;
	harness: string;
	recordedAt: string;
	quote?: string;
}

/** The newest write that quotes the user wins; otherwise the write that created the memory. */
function writesById(paths: CluePaths): Map<number, Write> {
	const out = new Map<number, Write>();
	for (const c of queryMemoryCommits(paths.home, { limit: 0 })) {
		if (c.id === undefined || !c.session || (c.action !== "added" && c.action !== "updated")) continue;
		if (out.has(c.id) && !c.quote) continue;
		out.set(c.id, { session: traceSessionKey(c.harness, c.session), harness: c.harness, recordedAt: c.date, quote: c.quote });
	}
	// A merged entry was not written in a conversation of its own; it leads back to those of its originals.
	const rows = readMemories(paths);
	const merged = new Set(rows.filter(isMergedEntry).map(m => m.id));
	const direct = new Set(out.keys());
	for (const m of rows) {
		const into = m.superseded_by;
		const from = out.get(m.id);
		if (into === undefined || !from || !merged.has(into) || direct.has(into)) continue;
		const known = out.get(into);
		if (!known || (from.quote && !known.quote) || (Boolean(from.quote) === Boolean(known.quote) && from.recordedAt > known.recordedAt)) out.set(into, from);
	}
	return out;
}

/** The user's own words saved with each memory. */
export function listMemoryQuotes(paths: CluePaths): Map<number, string> {
	return new Map([...writesById(paths)].flatMap(([id, w]) => (w.quote ? [[id, w.quote] as const] : [])));
}

function toOrigin(w: Write, session: { id: string; project: string }): MemoryOrigin {
	return {
		sessionId: session.id,
		harness: w.harness,
		project: session.project,
		recordedAt: w.recordedAt,
		...(w.quote ? { quote: w.quote } : {}),
	};
}

/** Origins of all memories whose conversation is still in the index. */
export function listMemoryOrigins(paths: CluePaths): Map<number, MemoryOrigin> {
	const out = new Map<number, MemoryOrigin>();
	const db = openRecallDbForRead(paths.recallDbPath);
	if (!db) return out;
	try {
		const find = db.query<{ id: string; project: string }>("SELECT id, project FROM sessions WHERE id = ?");
		for (const [id, w] of writesById(paths)) {
			const session = find.get(w.session);
			if (session) out.set(id, toOrigin(w, session));
		}
	} finally {
		db.close();
	}
	return out;
}

const squash = (text: string): string => text.normalize("NFKC").replace(/\s+/g, "");

function locate(db: SqlDatabase, sessionId: string, w: Write): { status: "quote" | "moment" | "session"; seq: number | null } {
	const recordedMs = Date.parse(w.recordedAt);
	// Commit times have whole-second precision, so allow the message to land within the same second.
	const said = db
		.query<{ seq: number; ts: string; content: string }>(
			"SELECT seq, ts, content FROM messages WHERE session_id = ? AND role = 'user' ORDER BY seq DESC",
		)
		.all(sessionId)
		.filter(m => !m.ts || Date.parse(m.ts) < recordedMs + 1000);
	if (w.quote) {
		const wanted = squash(w.quote);
		const hit = said.find(m => squash(m.content).includes(wanted));
		if (hit) return { status: "quote", seq: hit.seq };
	}
	const last = said.find(m => m.ts);
	return last ? { status: "moment", seq: last.seq } : { status: "session", seq: null };
}

export function readMemorySource(paths: CluePaths, id: number, opts: { window?: number } = {}): MemorySource {
	const none: MemorySource = { schemaVersion: 2, id, status: "none", origin: null, anchorSeq: null, messages: [] };
	const w = writesById(paths).get(id);
	const db = w ? openRecallDbForRead(paths.recallDbPath) : null;
	if (!w || !db) return none;
	try {
		const session = db.query<{ id: string; project: string }>("SELECT id, project FROM sessions WHERE id = ?").get(w.session);
		if (!session) return none;
		const { status, seq } = locate(db, session.id, w);
		const window = Math.max(1, Math.min(25, opts.window ?? 6));
		const center = seq ?? 1;
		const messages = db
			.query<MemorySourceMessage>(
				"SELECT seq, role, ts, content FROM messages WHERE session_id = ? AND seq BETWEEN ? AND ? ORDER BY seq",
			)
			.all(session.id, center - window, center + window);
		return { schemaVersion: 2, id, status, origin: toOrigin(w, session), anchorSeq: seq, messages };
	} finally {
		db.close();
	}
}

export function formatMemorySource(source: MemorySource): string {
	if (!source.origin) return `记忆 #${source.id} 没有可以定位的来源对话。`;
	const where = {
		quote: `原话在第 ${source.anchorSeq} 条`,
		moment: `写下时最近的一条用户消息是第 ${source.anchorSeq} 条`,
		session: "会话没有时间记录，无法定位到具体消息",
		none: "",
	}[source.status];
	const head = `记忆 #${source.id} 写于 ${source.origin.recordedAt.slice(0, 16).replace("T", " ")}，会话 ${source.origin.sessionId}（${source.origin.project}）；${where}。`;
	const body = source.messages.map(m => `${m.seq === source.anchorSeq ? "▶ " : ""}[#${m.seq} ${m.role.toUpperCase()}]\n${m.content}`);
	return [head, ...body].join("\n\n");
}
