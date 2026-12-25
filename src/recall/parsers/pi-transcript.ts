import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { createPiCallReader, type PendingCallRef } from "../file-events.ts";
import type { RawToolCall } from "../observations.ts";
import { cleanMessageText, extractTextFromContent, makeAnchorExcerpt } from "./common.ts";
import type { ParsedMessage } from "./types.ts";

/** Session fields collected so far. Holds only text that is stored in the index anyway. */
export interface PiTranscriptState {
	sessionId: string;
	cwd: string;
	/** Title from the transcript's title line. */
	title: string;
	/** Opening of the first user message, used while the transcript has no title. */
	fallbackTitle: string;
	firstUserMsg: string;
	lastUserMsg: string;
	startedAt: string;
	updatedAt: string;
	msgCount: number;
}

/**
 * Where reading stopped, so the next pass reads only what was appended. Hosts mostly append, but they also
 * replace the file (branch cleanup, migration) and update the title line in place; `inode`, `headHash` and
 * `tailHash` detect the former, and the title line is read again every time.
 */
export interface TranscriptTail {
	offset: number;
	inode: number;
	headHash: string;
	tailHash: string;
	state: PiTranscriptState;
	/** Tool calls still waiting for their result. Only positions are kept: arguments may contain secrets. */
	pending: PendingCallRef[];
	/** Entry that the next one continues from. When it does not, the user went back and rewrote something. */
	leaf: string | null;
}

export interface PiTranscriptRead {
	state: PiTranscriptState;
	/** Messages and calls from this pass only. */
	messages: ParsedMessage[];
	calls: RawToolCall[];
	/** Undefined when the next pass has to start over. */
	tail?: TranscriptTail;
}

/** Below this size, reading the whole file again is cheaper than keeping track of a position. */
const MIN_RESUMABLE_BYTES = 256 * 1024;
const FINGERPRINT_BYTES = 4096;
const NEWLINE = 0x0a;
/** Log lines of these other kinds carry no messages or tool calls, so they need no JSON parsing. */
const SKIPPABLE_LINE = /^\{"type":"(?!(?:session|title|message)")[a-z_]+"/;

const titleFrom = (text: string): string => text.replace(/\s+/g, " ").slice(0, 90);

function hash(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function readRange(fd: number, start: number, length: number): Buffer {
	const buf = Buffer.alloc(length);
	let filled = 0;
	while (filled < length) {
		const n = readSync(fd, buf, filled, length - filled, start + filled);
		if (n === 0) break;
		filled += n;
	}
	return buf.subarray(0, filled);
}

function parseLine(text: string): Record<string, unknown> | null {
	if (!text.trim() || SKIPPABLE_LINE.test(text)) return null;
	try {
		return JSON.parse(text) as Record<string, unknown>;
	} catch {
		return null;
	}
}

interface EntryLink {
	id: string;
	parentId: string | null;
}

const LINK_AT_START = /^\{"type":"[a-z_]+","id":"([^"]+)","parentId":(?:null|"([^"]+)")/;
const LINK_AFTER_DATA = /,"id":"([^"]+)","parentId":(?:null|"([^"]+)")/;

/** Every entry names the one it continues from. Read without parsing: most lines are large and hold no messages. */
function entryLink(line: Buffer): EntryLink | null {
	let found = LINK_AT_START.exec(line.toString("latin1", 0, 200));
	if (!found) {
		const at = line.lastIndexOf('"parentId":');
		if (at < 0) return null;
		found = LINK_AFTER_DATA.exec(line.toString("latin1", Math.max(0, at - 100), at + 100));
	}
	return found && { id: found[1]!, parentId: found[2] ?? null };
}

/** Follows the entries of a transcript to tell the current conversation from what the user took back. */
class BranchTracker {
	private readonly parents = new Map<string, string | null>();
	branched = false;
	leaf: string | null;

	constructor(leaf: string | null = null) {
		this.leaf = leaf;
	}

	add({ id, parentId }: EntryLink): void {
		if (parentId !== this.leaf) this.branched = true;
		this.parents.set(id, parentId);
		this.leaf = id;
	}

	/** Ids of the current conversation. Null when nothing was taken back, or the chain cannot be followed. */
	current(): Set<string> | null {
		if (!this.branched) return null;
		const ids = new Set<string>();
		for (let id = this.leaf; id !== null; ) {
			const parentId = this.parents.get(id);
			if (parentId === undefined || ids.has(id)) return null;
			ids.add(id);
			id = parentId;
		}
		return ids;
	}
}

/** Whether a transcript holds messages outside the current conversation. */
export function hasWithdrawnMessages(path: string): boolean {
	const bytes = readFileSync(path);
	const branch = new BranchTracker();
	const messageIds: string[] = [];
	for (let pos = 0; pos < bytes.length; ) {
		const lineBreak = bytes.indexOf(NEWLINE, pos);
		if (lineBreak < 0) break;
		const line = bytes.subarray(pos, lineBreak);
		pos = lineBreak + 1;
		const link = entryLink(line);
		if (!link) continue;
		branch.add(link);
		if (line.toString("latin1", 0, 17) === '{"type":"message"') messageIds.push(link.id);
	}
	const current = branch.current();
	return current !== null && messageIds.some(id => !current.has(id));
}

/** Bytes following the title line, which is the only part of the file updated in place. */
function headHashOf(bytes: Buffer): string | null {
	const firstBreak = bytes.indexOf(NEWLINE);
	return firstBreak < 0 ? null : hash(bytes.subarray(firstBreak + 1, firstBreak + 1 + FINGERPRINT_BYTES));
}

/** Read an OMP or Pi transcript, continuing from `from` when the part already read is unchanged. Null: start over. */
export function readPiTranscript(path: string, initialSessionId: string, from?: TranscriptTail): PiTranscriptRead | null {
	const fd = openSync(path, "r");
	try {
		const { size, ino } = fstatSync(fd);
		let state: PiTranscriptState;
		let bytes: Buffer;
		/** File position of `bytes[0]`, and where new lines start. */
		let base = 0;
		let start = 0;
		let headHash: string | null;
		const callReader = createPiCallReader();

		if (from) {
			// Positions saved before v0.3.0 have no `leaf`.
			if (ino !== from.inode || size < from.offset || from.leaf === undefined) return null;
			// The title slot is a few hundred bytes; twice the window leaves room for it.
			const head = readRange(fd, 0, FINGERPRINT_BYTES * 2);
			headHash = headHashOf(head);
			if (headHash !== from.headHash) return null;
			base = from.offset - FINGERPRINT_BYTES;
			bytes = readRange(fd, base, size - base);
			start = FINGERPRINT_BYTES;
			if (hash(bytes.subarray(0, start)) !== from.tailHash) return null;
			state = { ...from.state };
			const first = parseLine(head.subarray(0, head.indexOf(NEWLINE)).toString("utf8"));
			if (first?.type === "title") state.title = typeof first.title === "string" ? first.title.trim() : "";
			for (const ref of from.pending) {
				const line = parseLine(readRange(fd, ref.offset, ref.length).toString("utf8"));
				if (!line || !callReader.restore(line, ref)) return null;
			}
		} else {
			bytes = readRange(fd, 0, size);
			headHash = headHashOf(bytes);
			state = {
				sessionId: initialSessionId, cwd: "", title: "", fallbackTitle: "", firstUserMsg: "", lastUserMsg: "",
				startedAt: "", updatedAt: "", msgCount: 0,
			};
		}

		const messages: ParsedMessage[] = [];
		const entryIds: Array<string | undefined> = [];
		const branch = new BranchTracker(from?.leaf);
		let resumable = true;
		let pos = start;
		let consumed = start;
		while (pos < bytes.length) {
			const lineBreak = bytes.indexOf(NEWLINE, pos);
			const end = lineBreak < 0 ? bytes.length : lineBreak;
			const obj = parseLine(bytes.toString("utf8", pos, end));
			// A complete last line without its line break would be read twice; a half-written one is picked up later.
			if (lineBreak < 0 && obj) resumable = false;
			if (lineBreak >= 0) consumed = lineBreak + 1;
			const offset = base + pos;
			const length = end - pos;
			pos = end + 1;
			const link = lineBreak >= 0 || obj ? entryLink(bytes.subarray(end - length, end)) : null;
			if (link) branch.add(link);
			// Which messages were taken back can only be told from the whole transcript.
			if (from && branch.branched) return null;
			if (!obj) continue;

			const type = String(obj.type ?? "");
			if (type === "session") {
				if (typeof obj.id === "string" && obj.id) state.sessionId = `${initialSessionId.split(":")[0]}:${obj.id}`;
				if (typeof obj.cwd === "string" && obj.cwd) state.cwd = obj.cwd;
				if (typeof obj.timestamp === "string" && obj.timestamp && !state.startedAt) state.startedAt = obj.timestamp;
			} else if (type === "title") {
				if (typeof obj.title === "string" && obj.title.trim()) state.title = obj.title.trim();
				if (offset > 0) resumable = false;
			} else if (type === "message") {
				const msg = (obj.message ?? {}) as Record<string, unknown>;
				const role = msg.role;
				if (role === "user" || role === "assistant") {
					const text = cleanMessageText(extractTextFromContent(msg.content));
					if (text) {
						const ts = String(obj.timestamp ?? "");
						if (!state.startedAt && ts) state.startedAt = ts;
						if (ts) state.updatedAt = ts;
						if (role === "user") {
							const excerpt = makeAnchorExcerpt(text);
							if (!state.firstUserMsg) state.firstUserMsg = excerpt;
							state.lastUserMsg = excerpt;
							if (!state.fallbackTitle) state.fallbackTitle = titleFrom(text);
						}
						messages.push({ seq: ++state.msgCount, role, ts, content: text });
						entryIds.push(link?.id);
					}
				}
				callReader.push(obj, state.msgCount, { offset, length });
			}
		}

		const current = branch.current();
		if (current) {
			messages.forEach((m, i) => {
				const id = entryIds[i];
				if (id !== undefined && !current.has(id)) m.withdrawn = true;
			});
			const asked = messages.filter(m => m.role === "user" && !m.withdrawn);
			if (asked.length > 0) {
				state.firstUserMsg = makeAnchorExcerpt(asked[0]!.content);
				state.lastUserMsg = makeAnchorExcerpt(asked.at(-1)!.content);
				state.fallbackTitle = titleFrom(asked[0]!.content);
			}
		}

		const pending = callReader.pendingRefs();
		const offset = base + consumed;
		const tail: TranscriptTail | undefined =
			resumable && pending && headHash !== null && offset >= MIN_RESUMABLE_BYTES
				? {
						offset, inode: ino, headHash, state, pending, leaf: branch.leaf,
						tailHash: hash(bytes.subarray(consumed - FINGERPRINT_BYTES, consumed)),
					}
				: undefined;
		return { state, messages, calls: callReader.finish(), ...(tail ? { tail } : {}) };
	} finally {
		closeSync(fd);
	}
}
