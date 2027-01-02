import type { CluePaths } from "../core/config.ts";
import { traceSessionKey } from "../core/boot-record.ts";
import { queryMemoryCommits } from "../core/git.ts";
import { t } from "../core/i18n.ts";
import { isMergedEntry, readMemories } from "../core/memory-store.ts";
import type { SqlDatabase } from "../core/sqlite.ts";
import { textSimilarity } from "../core/text.ts";
import { openRecallDbForRead, withdrawnMessageIds } from "./db.ts";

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
	quoteSavedAt?: string;
	/** The memory body at the time `quote` was saved, used to spot major later rewrites. */
	quoteBody?: string;
}

/**
 * The newest write that quotes the user wins; an explicit clear removes the quote while keeping the source
 * conversation. Otherwise the write that created the memory wins. Some tools do not say which conversation
 * they write from; such a write leads nowhere on its own, but quote updates/clears still apply.
 */
function writesById(paths: CluePaths, withoutSession = false): Map<number, Write> {
	const out = new Map<number, Write>();
	for (const c of queryMemoryCommits(paths.home, { limit: 0 })) {
		if (c.id === undefined || (c.action !== "added" && c.action !== "updated")) continue;
		const existing = out.get(c.id);
		if (c.clearQuote) {
			if (existing) {
				out.set(c.id, {
					session: existing.session,
					harness: existing.harness,
					recordedAt: existing.recordedAt,
				});
			}
			continue;
		}
		if (!c.session && !withoutSession) {
			if (existing && c.quote) {
				out.set(c.id, {
					...existing,
					quote: c.quote,
					quoteSavedAt: c.date,
					quoteBody: c.contentBody ?? existing.quoteBody,
				});
			}
			continue;
		}
		if (existing && !c.quote) continue;
		const session = c.session ? traceSessionKey(c.harness, c.session) : (existing?.session ?? "");
		const harness = c.session ? c.harness : (existing?.harness ?? c.harness);
		out.set(c.id, {
			session,
			harness,
			recordedAt: c.session || !existing ? c.date : existing.recordedAt,
			...(c.quote ? { quote: c.quote, quoteSavedAt: c.date, quoteBody: c.contentBody } : {}),
		});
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

export interface MemoryQuote {
	text: string;
	savedAt: string;
}

/** The user's own words saved with each memory. */
export function listMemoryQuotes(paths: CluePaths): Map<number, MemoryQuote> {
	return new Map(
		[...writesById(paths, true)].flatMap(([id, w]) =>
			w.quote ? [[id, { text: w.quote, savedAt: w.quoteSavedAt ?? w.recordedAt }] as const] : [],
		),
	);
}

export interface QuoteProblem {
	id: number;
	/**
	 * withdrawn: said only in a message the user took back.
	 * missing: not found verbatim in the conversation.
	 * stale_body: the memory body changed substantially after this quote was saved.
	 */
	problem: "withdrawn" | "missing" | "stale_body";
}

const STALE_BODY_SIMILARITY = 0.72;
const ELLIPSIS_SPLIT_RE = /…+|\.{3,}/;

/**
 * Match a saved quote against a user message. Plain quotes match verbatim (ignoring whitespace/NFKC);
 * quotes using an ellipsis (`…`, `……`, `...`) split into ordered segments that must all appear in order.
 */
export function messageMatchesQuote(content: string, quote: string): boolean {
	const haystack = squash(content);
	if (!haystack) return false;
	if (!ELLIPSIS_SPLIT_RE.test(quote)) {
		const wanted = squash(quote);
		return wanted.length > 0 && haystack.includes(wanted);
	}
	const parts = quote.split(ELLIPSIS_SPLIT_RE).map(squash).filter(Boolean);
	if (parts.length === 0) return false;
	const totalChars = parts.reduce((sum, p) => sum + [...p].length, 0);
	const longest = parts.reduce((max, p) => Math.max(max, [...p].length), 0);
	if (totalChars < 6 || longest < 3) return false;
	let cursor = 0;
	for (const part of parts) {
		const idx = haystack.indexOf(part, cursor);
		if (idx === -1) return false;
		cursor = idx + part.length;
	}
	return true;
}

/** Saved quotes that their conversation does not back up, or whose memory body changed substantially since. */
export function findQuoteProblems(paths: CluePaths, ids: ReadonlySet<number>): QuoteProblem[] {
	const writes = writesById(paths, true);
	const rowsById = new Map(readMemories(paths).map(r => [r.id, r]));
	const db = openRecallDbForRead(paths.recallDbPath);
	const out: QuoteProblem[] = [];
	try {
		const sessionOf = db ? db.query<{ updated_at: string }>("SELECT updated_at FROM sessions WHERE id = ?") : null;
		for (const [id, w] of writes) {
			if (!w.quote || !ids.has(id)) continue;
			let conversationChecked = false;
			if (db && sessionOf && w.session) {
				const session = sessionOf.get(w.session);
				// The index may not have reached the message yet.
				if (session && Date.parse(session.updated_at) >= Date.parse(w.quoteSavedAt ?? w.recordedAt)) {
					conversationChecked = true;
					const hits = userMessages(db, w.session).filter(m => messageMatchesQuote(m.content, w.quote!));
					if (!hits.some(m => !m.withdrawn)) {
						out.push({ id, problem: hits.length > 0 ? "withdrawn" : "missing" });
						continue;
					}
				}
			}
			const row = rowsById.get(id);
			if (
				row &&
				row.status === "active" &&
				!isMergedEntry(row) &&
				w.quoteBody &&
				row.body !== w.quoteBody &&
				textSimilarity(w.quoteBody, row.body) < STALE_BODY_SIMILARITY
			) {
				out.push({ id, problem: "stale_body" });
			} else if (!conversationChecked) {
				continue;
			}
		}
		return out.sort((a, b) => a.id - b.id);
	} finally {
		db?.close();
	}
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

/** What the user said in a session, newest first. */
function userMessages(db: SqlDatabase, sessionId: string): Array<{ seq: number; ts: string; content: string; withdrawn: boolean }> {
	const withdrawn = withdrawnMessageIds(db, sessionId);
	return db
		.query<{ id: number; seq: number; ts: string; content: string }>(
			"SELECT id, seq, ts, content FROM messages WHERE session_id = ? AND role = 'user' ORDER BY seq DESC",
		)
		.all(sessionId)
		.map(({ id, ...m }) => ({ ...m, withdrawn: withdrawn.has(id) }));
}

function locate(db: SqlDatabase, sessionId: string, w: Write): { status: "quote" | "moment" | "session"; seq: number | null } {
	const recordedMs = Date.parse(w.recordedAt);
	// Commit times have whole-second precision, so allow the message to land within the same second.
	const said = userMessages(db, sessionId).filter(m => !m.withdrawn && (!m.ts || Date.parse(m.ts) < recordedMs + 1000));
	if (w.quote) {
		const hit = said.find(m => messageMatchesQuote(m.content, w.quote!));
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
	if (!source.origin) return t(`记忆 #${source.id} 没有可以定位的来源对话。`, `Memory #${source.id} has no source conversation to locate.`);
	const where = {
		quote: t(`原话在第 ${source.anchorSeq} 条`, `The quote is at message #${source.anchorSeq}`),
		moment: t(
			`写下时最近的一条用户消息是第 ${source.anchorSeq} 条`,
			`The last user message before it was written is #${source.anchorSeq}`,
		),
		session: t("会话没有时间记录，无法定位到具体消息", "The conversation has no timestamps, so the exact message cannot be located"),
		none: "",
	}[source.status];
	const head = t(
		`记忆 #${source.id} 写于 ${source.origin.recordedAt.slice(0, 16).replace("T", " ")}，会话 ${source.origin.sessionId}（${source.origin.project}）；${where}。`,
		`Memory #${source.id} written at ${source.origin.recordedAt.slice(0, 16).replace("T", " ")} in session ${source.origin.sessionId} (${source.origin.project}); ${where}.`,
	);
	const body = source.messages.map(m => `${m.seq === source.anchorSeq ? "▶ " : ""}[#${m.seq} ${m.role.toUpperCase()}]\n${m.content}`);
	return [head, ...body].join("\n\n");
}
