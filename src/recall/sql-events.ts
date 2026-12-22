import type { SqlDatabase } from "../core/sqlite.ts";
import { toObservations, type RawToolCall, type ToolObservation } from "./observations.ts";
import { cleanMessageText } from "./parsers/common.ts";

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | null {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : null;
}

function parseJsonRecord(raw: unknown): JsonRecord | null {
	if (typeof raw !== "string" || !raw.trim()) return null;
	try {
		return asRecord(JSON.parse(raw));
	} catch {
		return null;
	}
}

function nonEmptyString(value: unknown): string | null {
	return typeof value === "string" && value.trim() ? value : null;
}

function numericExitCode(value: unknown): number | null {
	return typeof value === "number" && Number.isSafeInteger(value) ? value : null;
}

function isoTime(value: unknown, seconds = false): string {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return "";
	const date = new Date(seconds ? value * 1000 : value);
	return Number.isNaN(date.getTime()) ? "" : date.toISOString();
}

function tableNames(db: SqlDatabase): Set<string> {
	const rows = db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: unknown }>;
	return new Set(rows.map(row => String(row.name)));
}

function sessionExists(db: SqlDatabase, table: string, sessionId: string): boolean {
	const row = db.query(`SELECT 1 AS found FROM ${table} WHERE id = ? LIMIT 1`).get(sessionId);
	return row !== null && row !== undefined;
}

interface OpenCodeContext {
	seq: number;
	msgTime: unknown;
	partTime?: unknown;
	partUpdated?: unknown;
	rowCallId?: unknown;
	allowIdAsCall: boolean;
}

function openCodeCall(raw: JsonRecord, ctx: OpenCodeContext): RawToolCall | null {
	const state = asRecord(raw.state);
	if (!state || (state.status !== "completed" && state.status !== "error")) return null;
	const toolName = nonEmptyString(raw.tool) ?? nonEmptyString(raw.name);
	const isShell = toolName === "bash" || toolName === "shell";

	const eventId =
		nonEmptyString(raw.callID) ??
		nonEmptyString(raw.call_id) ??
		(ctx.allowIdAsCall ? nonEmptyString(raw.id) : null) ??
		nonEmptyString(ctx.rowCallId);
	const command = isShell ? nonEmptyString(asRecord(state.input)?.command) : null;
	if (!toolName || !eventId || (isShell && !command)) return null;

	const outputParts: string[] = [];
	if (Array.isArray(state.content)) {
		for (const item of state.content) {
			const block = asRecord(item);
			if (block?.type === "text" && typeof block.text === "string") outputParts.push(block.text);
		}
	}
	if (typeof state.output === "string") outputParts.push(state.output);
	if (typeof state.error === "string") outputParts.push(state.error);
	else {
		const message = nonEmptyString(asRecord(state.error)?.message);
		if (message) outputParts.push(message);
	}

	const exitCode = numericExitCode(asRecord(state.metadata)?.exit);
	const stateTime = asRecord(state.time);
	const partTime = asRecord(raw.time);
	const ts =
		isoTime(stateTime?.end) ||
		isoTime(partTime?.completed) ||
		isoTime(ctx.partUpdated) ||
		isoTime(stateTime?.start) ||
		isoTime(ctx.partTime) ||
		isoTime(ctx.msgTime);

	return {
		seq: ctx.seq,
		ts,
		tool: toolName,
		args: state.input,
		command: command ?? "",
		output: outputParts.join("\n"),
		exitCode,
		failed: state.status === "error" || (exitCode !== null && exitCode !== 0),
		resolved: true,
		eventId,
	};
}

function readOpenCodeCalls(db: SqlDatabase, sessionId: string): RawToolCall[] {
	const tables = tableNames(db);
	const v2 = tables.has("session_v2") && tables.has("session_message") && sessionExists(db, "session_v2", sessionId);
	const legacy = tables.has("session") && tables.has("message") && sessionExists(db, "session", sessionId);
	if (!v2 && !legacy) return [];
	const isV2 = v2;
	const hasParts = tables.has(isV2 ? "session_part" : "part");
	const partTable = isV2 ? "session_part" : "part";
	const query = isV2
		? `SELECT m.id AS id, m.time_created AS time, m.type AS type, m.data AS data,
		          ${hasParts ? "p.call_id AS call_id, p.time_created AS created, p.time_updated AS updated, p.data AS part" : "NULL AS call_id, NULL AS created, NULL AS updated, NULL AS part"}
		   FROM session_message m
		   ${hasParts ? `LEFT JOIN ${partTable} p ON p.message_id = m.id` : ""}
		   WHERE m.session_id = ?
		   ORDER BY m.seq ASC${hasParts ? ", p.ordinal ASC" : ""}`
		: `SELECT m.id AS id, m.time_created AS time, NULL AS type, m.data AS data,
		          ${hasParts ? "NULL AS call_id, p.time_created AS created, NULL AS updated, p.data AS part" : "NULL AS call_id, NULL AS created, NULL AS updated, NULL AS part"}
		   FROM message m
		   ${hasParts ? `LEFT JOIN ${partTable} p ON p.message_id = m.id` : ""}
		   WHERE m.session_id = ?
		   ORDER BY m.time_created ASC${hasParts ? ", p.time_created ASC" : ""}`;
	const rows = db.query(query).all(sessionId) as Array<{
		id: string;
		time: unknown;
		type: unknown;
		data: unknown;
		call_id: unknown;
		created: unknown;
		updated: unknown;
		part: unknown;
	}>;

	type Group = {
		time: unknown;
		type: unknown;
		data: unknown;
		parts: Array<{ callId: unknown; created: unknown; updated: unknown; data: JsonRecord }>;
	};
	const groups = new Map<string, Group>();
	for (const row of rows) {
		let group = groups.get(row.id);
		if (!group) {
			group = { time: row.time, type: row.type, data: row.data, parts: [] };
			groups.set(row.id, group);
		}
		const partData = hasParts ? parseJsonRecord(row.part) : null;
		if (partData) {
			group.parts.push({ callId: row.call_id, created: row.created, updated: row.updated, data: partData });
		}
	}

	let clueSeq = 0;
	const calls: RawToolCall[] = [];
	for (const group of groups.values()) {
		const meta = parseJsonRecord(group.data);
		if (!meta) continue;
		const roleRaw = group.type ?? meta.role;
		const role = typeof roleRaw === "string" ? roleRaw : "";
		if (role !== "user" && role !== "assistant") continue;

		const texts: string[] = group.parts
			.filter(part => part.data.type === "text" && typeof part.data.text === "string")
			.map(part => String(part.data.text));
		if (isV2 && texts.length === 0) {
			if (role === "user" && typeof meta.text === "string") texts.push(meta.text);
			if (role === "assistant" && Array.isArray(meta.content)) {
				for (const item of meta.content) {
					const block = asRecord(item);
					if (block?.type === "text" && typeof block.text === "string") texts.push(block.text);
				}
			}
		}
		let seq = clueSeq;
		if (cleanMessageText(texts.join("\n"))) seq = ++clueSeq;
		if (role !== "assistant") continue;

		if (group.parts.length > 0) {
			for (const part of group.parts) {
				if (part.data.type !== "tool") continue;
				const call = openCodeCall(part.data, {
					seq,
					msgTime: group.time,
					partTime: part.created,
					partUpdated: part.updated,
					rowCallId: part.callId,
					allowIdAsCall: isV2,
				});
				if (call) calls.push(call);
			}
		} else if (isV2 && Array.isArray(meta.content)) {
			for (const item of meta.content) {
				const block = asRecord(item);
				if (block?.type !== "tool") continue;
				const call = openCodeCall(block, { seq, msgTime: group.time, allowIdAsCall: true });
				if (call) calls.push(call);
			}
		}
	}
	return calls;
}

interface PendingHermesCall {
	eventId: string;
	seq: number;
	ts: string;
	tool: string;
	args: unknown;
	command: string | null;
}

function hermesCalls(raw: unknown): Array<Pick<PendingHermesCall, "eventId" | "tool" | "args" | "command">> {
	if (typeof raw !== "string" || !raw.trim()) return [];
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return [];
	}
	if (!Array.isArray(parsed)) return [];
	const calls: Array<Pick<PendingHermesCall, "eventId" | "tool" | "args" | "command">> = [];
	for (const item of parsed) {
		const call = asRecord(item);
		if (!call) continue;
		const eventId = nonEmptyString(call.id) ?? nonEmptyString(call.call_id);
		const fn = asRecord(call.function);
		const tool = nonEmptyString(fn?.name);
		if (!eventId || !tool) continue;
		const args = parseJsonRecord(fn?.arguments);
		calls.push({ eventId, tool, args, command: tool === "terminal" ? nonEmptyString(args?.command) : null });
	}
	return calls;
}

function hermesResult(content: unknown): { exitCode: number | null; output: string; failed: boolean } {
	const raw = typeof content === "string" ? content : "";
	const parsed = raw.trim().startsWith("{") ? parseJsonRecord(raw) : null;
	if (!parsed) return { exitCode: null, output: raw, failed: false };
	const errorText = typeof parsed.error === "string" ? parsed.error : "";
	const output = typeof parsed.output === "string" ? parsed.output : raw;
	return {
		exitCode: numericExitCode(parsed.exit_code),
		output: errorText ? `${output}\n${errorText}` : output,
		failed: errorText.trim().length > 0,
	};
}

function readHermesCalls(db: SqlDatabase, sessionId: string): RawToolCall[] {
	const tables = tableNames(db);
	if (!tables.has("sessions") || !tables.has("messages")) return [];
	if (!sessionExists(db, "sessions", sessionId)) return [];
	const messageColumns = new Set(
		(db.query("PRAGMA table_info(messages)").all() as Array<{ name: unknown }>).map(column => String(column.name)),
	);
	if (!["role", "content", "timestamp", "tool_call_id", "tool_calls"].every(column => messageColumns.has(column))) {
		return [];
	}
	const hasCompressed = messageColumns.has("_compressed_summary");
	const rows = db
		.query(
			`SELECT role, content, timestamp, tool_call_id, tool_calls
			 FROM messages
			 WHERE session_id = ?${hasCompressed ? " AND COALESCE(_compressed_summary, 0) = 0" : ""}
			 ORDER BY id ASC`,
		)
		.all(sessionId) as Array<{
		role: unknown;
		content: unknown;
		timestamp: unknown;
		tool_call_id: unknown;
		tool_calls: unknown;
	}>;

	let clueSeq = 0;
	const pending = new Map<string, PendingHermesCall[]>();
	const calls: RawToolCall[] = [];
	for (const row of rows) {
		const role = typeof row.role === "string" ? row.role : "";
		let seqForRow = clueSeq;
		const content = typeof row.content === "string" ? row.content : "";
		if ((role === "user" || role === "assistant") && content && cleanMessageText(content)) {
			seqForRow = ++clueSeq;
		}
		if (role === "assistant") {
			const callTs = isoTime(row.timestamp, true);
			for (const call of hermesCalls(row.tool_calls)) {
				const entry: PendingHermesCall = { ...call, seq: seqForRow, ts: callTs };
				const queue = pending.get(call.eventId);
				if (queue) queue.push(entry);
				else pending.set(call.eventId, [entry]);
			}
		} else if (role === "tool") {
			const callId = nonEmptyString(row.tool_call_id);
			const queue = callId ? pending.get(callId) : undefined;
			if (!queue || queue.length !== 1) continue;
			const call = queue.shift()!;
			if (call.tool === "terminal" && !call.command) continue;
			const result = hermesResult(row.content);
			const ts = isoTime(row.timestamp, true) || call.ts;
			calls.push({
				seq: call.seq,
				ts,
				tool: call.tool,
				args: call.args,
				command: call.command ?? "",
				output: result.output,
				exitCode: result.exitCode,
				failed: result.failed || (result.exitCode !== null && result.exitCode !== 0),
				resolved: true,
				eventId: call.eventId,
			});
		}
	}
	for (const queue of pending.values()) {
		for (const { command, ...call } of queue) {
			calls.push({ ...call, command: command ?? "", output: "", exitCode: null, failed: false, resolved: false });
		}
	}
	return calls;
}

function splitQualifiedSessionId(harness: string, sessionId: string): string | null {
	if (!sessionId) return null;
	const separator = sessionId.indexOf(":");
	if (separator < 0) return sessionId;
	if (sessionId.slice(0, separator).toLowerCase() !== harness) return null;
	return sessionId.slice(separator + 1) || null;
}

/** Every tool call recorded for one session in a SQLite-backed harness store. */
export function readSqlToolCalls(db: SqlDatabase, harness: string, sessionId: string): RawToolCall[] {
	const rawSessionId = splitQualifiedSessionId(harness, sessionId);
	if (!rawSessionId) return [];
	if (harness === "opencode") return readOpenCodeCalls(db, rawSessionId);
	if (harness === "hermes") return readHermesCalls(db, rawSessionId);
	return [];
}

export function readSqlEvents(db: SqlDatabase, harness: string, sessionId: string): ToolObservation[] {
	return toObservations(readSqlToolCalls(db, harness, sessionId));
}
