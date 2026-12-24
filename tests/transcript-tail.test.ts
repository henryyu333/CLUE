import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, openSync, closeSync, renameSync, rmSync, statSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { indexRecallSessions } from "../src/recall/index.ts";

let root: string;
let log: string;
let clock = 1_800_000_000;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "clue-tail-"));
	log = join(root, ".omp", "agent", "sessions", "demo", "2026-12-20T10-00-00-000Z_tail.jsonl");
	mkdirSync(dirname(log), { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const SECRET = `ghp_${"a1B2".repeat(9)}`;
const titleSlot = (title: string) => `${JSON.stringify({ type: "title", v: 1, title, pad: " ".repeat(120 - Buffer.byteLength(title)) })}\n`;
const line = (value: unknown) => `${JSON.stringify(value)}\n`;
const at = (n: number) => new Date(Date.UTC(2026, 11, 20, 10, 0, n)).toISOString();

/** A transcript above the size where positions are kept: chat, edits, commands, one late error, one call never answered. */
function transcript(turns: number, errorTurn: number): string {
	const out = [titleSlot(""), line({ type: "session", id: "tail", cwd: "/Users/sample/workspace/alpha", timestamp: at(0) })];
	for (let i = 1; i <= turns; i++) {
		const message = (role: string, rest: object) => line({ type: "message", timestamp: at(i), message: { role, ...rest } });
		out.push(message("user", { content: `第 ${i} 次提问 marker${i}` }));
		out.push(message("assistant", {
			content: [
				{ type: "text", text: `回答 ${i}，含多字节字符 🧪` },
				{ type: "toolCall", id: `sh${i}`, name: "bash", arguments: { command: `run step${i} --token ${SECRET}` } },
				{ type: "toolCall", id: `ed${i}`, name: "edit", arguments: { path: `src/file${i}.ts` } },
			],
		}));
		out.push(line({ type: "custom", data: "x".repeat(12_000) }));
		const failed = i === errorTurn;
		out.push(message("toolResult", { toolCallId: `ed${i}`, isError: false, content: [{ type: "text", text: "ok" }] }));
		if (i !== 3) {
			out.push(message("toolResult", { toolCallId: `sh${i}`, isError: failed, content: [{ type: "text", text: failed ? "Error: step failed" : "ok" }] }));
		}
	}
	return out.join("");
}

function index(db: string) {
	// Appends within one test run can share a millisecond; give every version of the file its own time.
	clock += 1;
	utimesSync(log, clock, clock);
	return indexRecallSessions(db, { homeDir: root });
}

function dump(path: string) {
	const db = new Database(path, { readonly: true });
	try {
		return {
			sessions: db.query<Record<string, unknown>>("SELECT id, harness, project, cwd, title, first_user_msg, last_user_msg, started_at, updated_at, is_noise, msg_count, tools_indexed FROM sessions").all(),
			messages: db.query("SELECT session_id, seq, role, ts, content FROM messages ORDER BY session_id, seq").all(),
			events: db.query("SELECT session_id, seq, ts, tool, command, exit_code, error, event_id, path, file_name FROM tool_events ORDER BY id").all(),
			hits: db.query("SELECT count(*) AS n FROM chunks_fts WHERE chunks_fts MATCH 'marker1'").all(),
		};
	} finally {
		db.close();
	}
}

const tailCount = (path: string) => {
	const db = new Database(path, { readonly: true });
	const row = db.query("SELECT count(*) AS n, group_concat(tail) AS text FROM transcript_tails").get() as { n: number; text: string | null };
	db.close();
	return row;
};

/** Index `log` from nothing, as the reference for whatever the incremental index holds. */
function expectSameAsFullRead(db: string, label: string) {
	const fresh = join(root, `fresh-${Math.random().toString(36).slice(2)}.db`);
	indexRecallSessions(fresh, { homeDir: root });
	expect({ label, ...dump(db) }).toEqual({ label, ...dump(fresh) });
}

test("a transcript cut at any byte and then continued is indexed exactly like the finished one", () => {
	for (const seed of [1, 2, 3, 4]) {
		const db = join(root, `inc-${seed}.db`);
		const bytes = Buffer.from(transcript(60, seed % 2 ? 45 : 5));
		let random = seed * 7919;
		const cuts = Array.from({ length: 9 }, () => {
			random = (random * 1103515245 + 12345) % 2147483648;
			return 280_000 + (random % (bytes.length - 280_000));
		}).sort((a, b) => a - b);
		let written = 0;
		rmSync(log, { force: true });
		writeFileSync(log, "");
		for (const cut of [...cuts, bytes.length]) {
			appendFileSync(log, bytes.subarray(written, cut));
			written = cut;
			index(db);
			expectSameAsFullRead(db, `seed ${seed}, cut at ${cut}`);
		}
	}
}, 60_000);

test("continuing stores only the new messages, and no unredacted arguments of open calls", () => {
	const db = join(root, "inc.db");
	const text = transcript(40, 2);
	writeFileSync(log, text);
	expect(index(db).indexedMessages).toBe(80);
	appendFileSync(log, line({
		type: "message", timestamp: at(41),
		message: { role: "assistant", content: [{ type: "toolCall", id: "open", name: "bash", arguments: { command: `deploy ${SECRET}` } }] },
	}));
	expect(index(db).indexedMessages).toBe(0);
	const tail = tailCount(db);
	expect(tail.n).toBe(1);
	expect(tail.text).toContain("open");
	expect(tail.text).not.toContain("deploy");
	appendFileSync(log, line({ type: "message", timestamp: at(42), message: { role: "user", content: "新增的一条" } }));
	expect(index(db).indexedMessages).toBe(1);
	expect(index(db).indexedMessages).toBe(0);
	expectSameAsFullRead(db, "after appends");
});

test("a changed title is picked up, and replaced or rewritten transcripts are read from the start", () => {
	const db = join(root, "inc.db");
	const text = transcript(40, 2);
	writeFileSync(log, text);
	index(db);

	// The host updates the title in place without touching the rest.
	const slot = titleSlot("新的会话标题");
	const fd = openSync(log, "r+");
	writeSync(fd, slot, 0, "utf8");
	closeSync(fd);
	expect(Buffer.byteLength(slot)).toBe(Buffer.byteLength(titleSlot("")));
	expect(index(db).indexedMessages).toBe(0);
	expect(dump(db).sessions[0]?.title).toBe("新的会话标题");
	expectSameAsFullRead(db, "after title change");

	// Rewritten in place with an earlier message removed.
	const shorter = text.replace(/^.*marker7".*\n/m, "") + transcript(4, 0).split("\n").slice(2).join("\n");
	writeFileSync(log, shorter);
	expect(index(db).indexedMessages).toBeGreaterThan(80);
	expectSameAsFullRead(db, "after rewrite in place");

	// Replaced by a file of the same length: only the file identity tells.
	const edited = shorter.replace("第 8 次提问", "第 X 次提问");
	expect(edited.length).toBe(shorter.length);
	writeFileSync(`${log}.tmp`, edited);
	renameSync(`${log}.tmp`, log);
	index(db);
	expectSameAsFullRead(db, "after replacement");

	// Truncated.
	writeFileSync(log, transcript(30, 2));
	index(db);
	expectSameAsFullRead(db, "after truncation");
});

test("a session another clue version indexed in between is read from the start", () => {
	const db = join(root, "inc.db");
	writeFileSync(log, transcript(40, 2));
	index(db);
	appendFileSync(log, line({ type: "message", timestamp: at(50), message: { role: "user", content: "旧版先读到这条" } }));
	clock += 1;
	utimesSync(log, clock, clock);
	// v0.2.7 stores the whole session and the file's new state, but knows nothing about positions.
	const old = new Database(db);
	old.query("INSERT INTO messages (session_id, seq, role, ts, content) VALUES ('omp:tail', 81, 'user', ?, '旧版先读到这条')").run(at(50));
	old.exec("UPDATE sessions SET msg_count = 81 WHERE id = 'omp:tail'");
	old.query("UPDATE index_sources SET mtime_ms = ?, size_bytes = ?").run(Math.floor(statSync(log).mtimeMs), statSync(log).size);
	old.close();
	appendFileSync(log, line({ type: "message", timestamp: at(51), message: { role: "user", content: "新版接着读" } }));
	expect(index(db).indexedMessages).toBe(82);
	expectSameAsFullRead(db, "after a mixed-version write");
});
