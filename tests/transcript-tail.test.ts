import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, openSync, closeSync, renameSync, rmSync, statSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { exportBundledSessions, importBundledSessions, indexRecallSessions, recallSessions, showSessionWindow } from "../src/recall/index.ts";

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
	let n = 0;
	const link = () => ({ id: `t${++n}`, parentId: n > 1 ? `t${n - 1}` : null });
	for (let i = 1; i <= turns; i++) {
		const message = (role: string, rest: object) => line({ type: "message", ...link(), timestamp: at(i), message: { role, ...rest } });
		out.push(message("user", { content: `第 ${i} 次提问 marker${i}` }));
		out.push(message("assistant", {
			content: [
				{ type: "text", text: `回答 ${i}，含多字节字符 🧪` },
				{ type: "toolCall", id: `sh${i}`, name: "bash", arguments: { command: `run step${i} --token ${SECRET}` } },
				{ type: "toolCall", id: `ed${i}`, name: "edit", arguments: { path: `src/file${i}.ts` } },
			],
		}));
		out.push(line({ type: "custom", customType: "state", data: "x".repeat(12_000), ...link(), timestamp: at(i) }));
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
			withdrawn: db.query<{ seq: number }>("SELECT m.seq FROM withdrawn_messages w JOIN messages m ON m.id = w.message_id ORDER BY m.seq").all().map(r => r.seq),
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

/** Entries that name the one they continue from, as OMP and Pi write them. */
function chain(padBytes = 0) {
	let leaf: string | null = null;
	let n = 0;
	const entry = (head: object, rest: object = {}) => {
		const id = `e${++n}`;
		const text = line({ ...head, id, parentId: leaf, timestamp: at(n), ...rest });
		leaf = id;
		return text;
	};
	return {
		head: () => titleSlot("") + line({ type: "session", id: "tail", cwd: "/Users/sample/workspace/alpha", timestamp: at(0) }),
		say: (role: "user" | "assistant", content: string) => entry({ type: "message" }, { message: { role, content } }),
		/** Large entry whose own ids come after data that holds ids of something else. */
		custom: () => entry({ type: "custom", customType: "state", data: { id: "x", parentId: "y", pad: "x".repeat(padBytes) } }),
		position: () => leaf,
		goBackTo: (id: string | null) => void (leaf = id),
	};
}

test("messages the user rewrote are marked, whether they were indexed before or after the rewrite", () => {
	const db = join(root, "inc.db");
	const c = chain(300_000);
	writeFileSync(log, c.head() + c.say("user", "先整理相册") + c.custom() + c.say("assistant", "好的"));
	index(db);
	expect(tailCount(db).n).toBe(1);

	const before = c.position();
	appendFileSync(log, c.say("user", "备份按你说的每天跑一次 marker1") + c.say("assistant", "改成每天"));
	expect(index(db).indexedMessages).toBe(2);
	expect(dump(db).withdrawn).toEqual([]);

	c.goBackTo(before);
	appendFileSync(log, c.say("user", "备份每天跑一次我还没想好 marker1"));
	index(db);
	expect(dump(db).withdrawn).toEqual([3, 4]);
	expectSameAsFullRead(db, "after the first rewrite");

	c.goBackTo(before);
	appendFileSync(log, c.say("user", "备份改成每周跑一次 marker1") + c.say("assistant", "改成每周"));
	index(db);
	expect(dump(db).withdrawn).toEqual([3, 4, 5]);
	expect(dump(db).sessions[0]).toMatchObject({ first_user_msg: "先整理相册", last_user_msg: "备份改成每周跑一次 marker1", msg_count: 7 });
	expectSameAsFullRead(db, "after the second rewrite");

	// Later turns are appended again without touching the marks.
	appendFileSync(log, c.say("user", "继续"));
	expect(index(db).indexedMessages).toBe(1);
	expectSameAsFullRead(db, "after going on");

	expect(recallSessions(db, { query: "备份 每天跑一次 marker1" })[0]).toMatchObject({ seq: 6, isWithdrawn: false });
	expect(recallSessions(db, { query: "按你说的每天" })[0]).toMatchObject({ seq: 3, isWithdrawn: true });
	const shown = showSessionWindow(db, { idPrefix: "omp:tail", around: 5, window: 1 });
	expect(shown.message).toContain("[#5 USER · 已撤回");
	expect(shown.message).toContain("[#6 USER @");
});

test("a rewritten opening message does not name the session", () => {
	const c = chain();
	const opening = c.head() + c.say("user", "写错的开头");
	c.goBackTo(null);
	writeFileSync(log, opening + c.say("user", "真正的开头") + c.say("assistant", "好的"));
	const db = join(root, "inc.db");
	index(db);
	expect(dump(db).withdrawn).toEqual([1]);
	expect(dump(db).sessions[0]).toMatchObject({ title: "真正的开头", first_user_msg: "真正的开头" });

	const other = join(root, "other.db");
	importBundledSessions(other, exportBundledSessions(db, { includeAll: true }));
	expect(dump(other).withdrawn).toEqual([1]);
});

test("side entries and transcripts that cannot be followed mark nothing", () => {
	const c = chain(10);
	let text = c.head() + c.say("user", "问题一") + c.say("assistant", "回答一");
	const spoken = c.position();
	text += c.custom();
	c.goBackTo(spoken);
	writeFileSync(log, text + c.say("user", "问题二"));
	const db = join(root, "inc.db");
	index(db);
	expect(dump(db).withdrawn).toEqual([]);

	c.goBackTo("missing");
	appendFileSync(log, c.say("user", "问题三"));
	index(db);
	expect(dump(db).withdrawn).toEqual([]);
	expect(dump(db).messages).toHaveLength(4);
});

test("an index built before v0.3.0 gets its marks once, when asked", () => {
	const c = chain();
	const start = c.head() + c.say("user", "旧稿");
	c.goBackTo(null);
	writeFileSync(log, start + c.say("user", "新稿"));
	const db = join(root, "inc.db");
	index(db);
	const old = new Database(db);
	old.exec("DROP TABLE withdrawn_messages; DROP TABLE withdrawn_scan");
	old.close();

	expect(recallSessions(db, { query: "旧稿" })[0]).toMatchObject({ isWithdrawn: false });
	expect(indexRecallSessions(db, { homeDir: root }).indexedSessions).toBe(0);
	expect(dump(db).withdrawn).toEqual([]);
	expect(indexRecallSessions(db, { homeDir: root, findWithdrawn: true }).indexedSessions).toBe(1);
	expect(dump(db).withdrawn).toEqual([1]);
	expect(indexRecallSessions(db, { homeDir: root, findWithdrawn: true }).indexedSessions).toBe(0);
});
