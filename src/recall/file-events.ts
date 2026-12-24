import { toObservations, type RawToolCall, type ToolObservation } from "./observations.ts";
import { stripAgyToolOutputHeader } from "./parsers/agy.ts";
import { cleanMessageText, extractAgyUserText, extractTextFromContent } from "./parsers/common.ts";

type JsonObject = Record<string, unknown>;

type PendingCall = Pick<RawToolCall, "tool" | "args" | "command" | "ts" | "seq" | "eventId">;
type LogLine = string | Record<string, unknown>;

const PI_SHELL_TOOLS: Record<string, true> = { bash: true, shell: true };
const CODEX_SHELL_TOOLS: Record<string, true> = {
	shell: true,
	shell_command: true,
	exec_command: true,
	local_shell: true,
	exec: true,
};
const SHELL_EXECUTABLES: Record<string, true> = {
	sh: true,
	bash: true,
	zsh: true,
	dash: true,
	ksh: true,
	fish: true,
	cmd: true,
	"cmd.exe": true,
	powershell: true,
	pwsh: true,
};
const AGY_ERROR_STATUSES: Record<string, true> = {
	ERROR: true,
	INVALID: true,
	CANCELED: true,
	INTERRUPTED: true,
};

function asObject(value: unknown): JsonObject | null {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : null;
}

function parseJsonObject(line: LogLine): JsonObject | null {
	if (typeof line !== "string") return line;
	if (!line.trim()) return null;
	try {
		return asObject(JSON.parse(line));
	} catch {
		return null;
	}
}

function isoTime(value: unknown): string {
	if (typeof value === "number" && Number.isFinite(value)) {
		const ms = value > 1e12 ? value : value > 1e9 ? value * 1000 : value;
		const date = new Date(ms);
		return Number.isNaN(date.getTime()) ? "" : date.toISOString();
	}
	if (typeof value === "string" && Number.isFinite(Date.parse(value))) return value;
	return "";
}

function intField(obj: unknown, keys: readonly string[]): number | null {
	const source = asObject(obj);
	if (!source) return null;
	for (const key of keys) {
		const value = source[key];
		if (typeof value === "number" && Number.isInteger(value)) return value;
	}
	return null;
}

function textOf(value: unknown): string {
	if (typeof value === "string") return value;
	if (Array.isArray(value)) return extractTextFromContent(value);
	const obj = asObject(value);
	return typeof obj?.text === "string" ? obj.text : "";
}

function commandValue(value: unknown): string {
	if (typeof value === "string") return value.trim();
	if (!Array.isArray(value) || value.length === 0) return "";
	if (!value.every((part): part is string => typeof part === "string")) return "";
	const argv = value as string[];
	if (
		argv.length === 3 &&
		SHELL_EXECUTABLES[(argv[0].replaceAll("\\", "/").split("/").pop() ?? argv[0]).toLowerCase()] === true &&
		["-c", "-lc", "/c", "-command"].includes(argv[1].toLowerCase())
	) {
		return argv[2].trim();
	}
	return argv.join(" ").trim();
}

function parseArgs(value: unknown): unknown {
	if (typeof value !== "string") return value;
	try {
		return JSON.parse(value);
	} catch {
		return null;
	}
}

function pickCommand(args: unknown, keys: readonly string[]): string {
	const obj = asObject(args);
	if (!obj) return "";
	for (const key of keys) {
		const command = commandValue(obj[key]);
		if (command) return command;
	}
	return "";
}

function unquote(value: unknown): string {
	if (typeof value !== "string") return "";
	const trimmed = value.trim();
	if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
		try {
			const parsed = JSON.parse(trimmed);
			if (typeof parsed === "string") return parsed.trim();
		} catch {
			// keep the original value
		}
	}
	return trimmed;
}

function agyCommand(rawArgs: unknown): string {
	let args = rawArgs;
	if (typeof args === "string") {
		try {
			args = JSON.parse(args);
		} catch {
			return "";
		}
	}
	const obj = asObject(args);
	if (!obj) return "";
	for (const key of ["CommandLine", "command", "cmd"]) {
		const command = unquote(obj[key]);
		if (command) return command;
	}
	return "";
}

function createPendingCalls<T extends PendingCall = PendingCall>() {
	const pending: T[] = [];
	return {
		add(call: T): void {
			pending.push({ ...call });
		},
		take(id?: string): T | undefined {
			if (id) {
				const index = pending.findIndex(call => call.eventId === id);
				return index < 0 ? undefined : pending.splice(index, 1)[0];
			}
			return pending.length === 1 ? pending.pop() : undefined;
		},
		rest(): readonly T[] {
			return pending;
		},
	};
}

function trailingExitCode(output: string): number | null {
	const match = /(?:^|\n)Command exited with code (-?\d+)\s*$/.exec(output);
	return match ? Number(match[1]) : null;
}

const CODEX_OUTPUT_HEADER =
	/^Process exited with code (-?\d+)\r?\n(?:(?:Wall time|Chunk ID|Original token count|Total output lines|Process running with session ID)\b[^\n]*\r?\n)*Output:\r?\n?/;

function parseCodexOutput(raw: string): { output: string; exitCode: number | null } {
	const match = CODEX_OUTPUT_HEADER.exec(raw);
	if (!match) return { output: raw, exitCode: null };
	return { output: raw.slice(match[0].length), exitCode: Number(match[1]) };
}

function unresolvedCall(call: PendingCall): RawToolCall {
	return { ...call, output: "", exitCode: null, failed: false, resolved: false };
}

/** Position of one log line with tool calls still waiting for a result. */
export interface PendingCallRef {
	offset: number;
	length: number;
	seq: number;
	ids: string[];
}

/** More open calls than this means the log is unusual; reading it from the start is the safe choice. */
const MAX_PENDING_REFS = 100;

/** Pairs OMP and Pi tool calls with their results, one log record at a time. */
export function createPiCallReader() {
	const calls: RawToolCall[] = [];
	const pending = createPendingCalls<PendingCall & { at?: { offset: number; length: number } }>();

	const started = (obj: JsonObject, seq: number): PendingCall[] => {
		const msg = asObject(obj.message) ?? {};
		if (msg.role !== "assistant" || !Array.isArray(msg.content)) return [];
		const ts = isoTime(obj.timestamp) || isoTime(msg.timestamp);
		const out: PendingCall[] = [];
		for (const raw of msg.content) {
			const block = asObject(raw);
			if (!block || block.type !== "toolCall") continue;
			const tool = typeof block.name === "string" ? block.name : "";
			const args = parseArgs(block.arguments);
			const command = PI_SHELL_TOOLS[tool] === true ? pickCommand(args, ["command", "cmd"]) : "";
			if (!tool || (PI_SHELL_TOOLS[tool] === true && !command)) continue;
			out.push({ tool, args, command, ts, seq, eventId: typeof block.id === "string" ? block.id : "" });
		}
		return out;
	};

	return {
		/** `seq` is the number of indexed messages up to and including this record. */
		push(obj: JsonObject, seq: number, at?: { offset: number; length: number }): void {
			const msg = asObject(obj.message) ?? {};
			const role = msg.role;
			const ts = isoTime(obj.timestamp) || isoTime(msg.timestamp);
			if (role === "assistant") {
				for (const call of started(obj, seq)) pending.add({ ...call, at });
			} else if (role === "toolResult") {
				const toolId =
					typeof msg.toolCallId === "string" ? msg.toolCallId : typeof msg.tool_call_id === "string" ? msg.tool_call_id : "";
				const found = pending.take(toolId);
				if (!found) return;
				const { at: _at, ...call } = found;
				const isError = msg.isError === true;
				const output = extractTextFromContent(msg.content) || (typeof msg.error === "string" ? msg.error : "");
				const exitCode =
					intField(msg.details, ["exit_code", "exitCode"]) ??
					intField(msg.structuredContent, ["exit_code", "exitCode"]) ??
					intField(asObject(msg.details)?.trace, ["status"]) ??
					(isError ? trailingExitCode(output) : null);
				calls.push({
					...call,
					seq: seq || call.seq,
					ts: ts || call.ts,
					output,
					exitCode,
					failed: isError || (exitCode !== null && exitCode !== 0),
					resolved: true,
				});
			} else if (role === "bashExecution") {
				const command = typeof msg.command === "string" ? msg.command.trim() : "";
				if (!command) return;
				const exitCode = typeof msg.exitCode === "number" && Number.isInteger(msg.exitCode) ? msg.exitCode : null;
				calls.push({
					seq,
					ts,
					tool: "bash",
					args: { command },
					command,
					output: typeof msg.output === "string" ? msg.output : "",
					exitCode,
					failed: msg.cancelled === true || (exitCode !== null && exitCode !== 0),
					resolved: true,
					eventId: "",
				});
			}
		},
		/** Put back calls an earlier pass left open. False when the record no longer contains them. */
		restore(obj: JsonObject, ref: PendingCallRef): boolean {
			const open = started(obj, ref.seq).filter(call => ref.ids.includes(call.eventId));
			for (const call of open) pending.add({ ...call, at: { offset: ref.offset, length: ref.length } });
			return open.length === ref.ids.length;
		},
		/** Null when the open calls cannot be found again by position and id. */
		pendingRefs(): PendingCallRef[] | null {
			const refs = new Map<number, PendingCallRef>();
			for (const call of pending.rest()) {
				if (!call.at || !call.eventId) return null;
				const ref = refs.get(call.at.offset);
				if (ref) ref.ids.push(call.eventId);
				else refs.set(call.at.offset, { ...call.at, seq: call.seq, ids: [call.eventId] });
			}
			return refs.size <= MAX_PENDING_REFS ? [...refs.values()] : null;
		},
		finish(): RawToolCall[] {
			return [...calls, ...pending.rest().map(({ at: _at, ...call }) => unresolvedCall(call))];
		},
	};
}

function readPiCalls(lines: readonly LogLine[]): RawToolCall[] {
	const reader = createPiCallReader();
	let msgCount = 0;
	for (const line of lines) {
		const obj = parseJsonObject(line);
		if (!obj || String(obj.type ?? "") !== "message") continue;
		const msg = asObject(obj.message) ?? {};
		if ((msg.role === "user" || msg.role === "assistant") && cleanMessageText(extractTextFromContent(msg.content))) msgCount++;
		reader.push(obj, msgCount);
	}
	return reader.finish();
}

function readClaudeCalls(lines: readonly LogLine[]): RawToolCall[] {
	const calls: RawToolCall[] = [];
	let msgCount = 0;
	const pending = createPendingCalls();
	for (const line of lines) {
		const obj = parseJsonObject(line);
		if (!obj) continue;
		const type = String(obj.type ?? "");
		if (type !== "user" && type !== "assistant") continue;
		const msg = asObject(obj.message) ?? {};
		const ts = isoTime(obj.timestamp);
		if (cleanMessageText(extractTextFromContent(msg.content))) msgCount++;
		if (!Array.isArray(msg.content)) continue;
		if (type === "assistant") {
			for (const raw of msg.content) {
				const block = asObject(raw);
				if (!block || block.type !== "tool_use") continue;
				const tool = typeof block.name === "string" ? block.name : "";
				const isShell = tool === "Bash" || tool === "bash";
				const command = isShell ? pickCommand(block.input, ["command"]) : "";
				if (!tool || (isShell && !command)) continue;
				pending.add({
					tool,
					args: block.input,
					command,
					ts,
					seq: msgCount,
					eventId: typeof block.id === "string" ? block.id : "",
				});
			}
			continue;
		}
		for (const raw of msg.content) {
			const block = asObject(raw);
			if (!block || block.type !== "tool_result") continue;
			const call = pending.take(typeof block.tool_use_id === "string" ? block.tool_use_id : "");
			if (!call) continue;
			const rawOutput = textOf(block.content);
			const useResult = obj.toolUseResult;
			const resultObj = asObject(useResult);
			const fallback =
				typeof useResult === "string"
					? useResult
					: [textOf(resultObj?.stdout), textOf(resultObj?.stderr)].filter(Boolean).join("\n");
			const exitCode = intField(resultObj, ["exitCode", "exit_code"]);
			const isError = block.is_error === true || block.isError === true;
			calls.push({
				...call,
				seq: msgCount || call.seq,
				ts: ts || call.ts,
				output: rawOutput || fallback,
				exitCode,
				failed: isError || (exitCode !== null && exitCode !== 0),
				resolved: true,
			});
		}
	}
	for (const call of pending.rest()) calls.push(unresolvedCall(call));
	return calls;
}

/** Custom tools (such as apply_patch) wrap their output as `{"output","metadata":{"exit_code"}}`. */
function parseCodexCustomOutput(value: unknown): { output: string; exitCode: number | null } {
	const raw = textOf(value);
	const parsed = raw.trimStart().startsWith("{") ? asObject(parseArgs(raw)) : null;
	if (!parsed) return parseCodexOutput(raw);
	return { output: textOf(parsed.output) || raw, exitCode: intField(parsed.metadata, ["exit_code", "exitCode"]) };
}

function readCodexCalls(lines: readonly LogLine[]): RawToolCall[] {
	let msgCount = 0;
	interface CodexResult {
		output: string;
		ts: string;
		seq: number;
		exitCode: number | null;
		failed: boolean;
		order: number;
	}
	const pending = new Map<string, PendingCall>();
	const results = new Map<string, CodexResult>();
	const addCall = (callId: string, tool: string, args: unknown, command: string, ts: string): void => {
		if (!callId || !tool || pending.has(callId)) return;
		pending.set(callId, { tool, args, command, ts, seq: msgCount, eventId: callId });
	};
	const addResult = (
		callId: string,
		output: string,
		ts: string,
		exitCode: number | null,
		order: number,
		failed = false,
	): void => {
		if (!callId) return;
		const existing = results.get(callId);
		if (existing) {
			if (!existing.output && output) existing.output = output;
			if (existing.exitCode === null && exitCode !== null) existing.exitCode = exitCode;
			existing.failed ||= failed;
			return;
		}
		results.set(callId, { output, ts, seq: msgCount, exitCode, failed, order });
	};
	for (const [lineIndex, line] of lines.entries()) {
		const obj = parseJsonObject(line);
		if (!obj) continue;
		const type = String(obj.type ?? "");
		const ts = isoTime(obj.timestamp);
		const payload = asObject(obj.payload) ?? {};
		const callId = typeof payload.call_id === "string" ? payload.call_id : "";
		if (type === "response_item") {
			const ptype = String(payload.type ?? "");
			if (ptype === "message") {
				const role = payload.role;
				if ((role === "user" || role === "assistant") && cleanMessageText(extractTextFromContent(payload.content))) {
					msgCount++;
				}
			} else if (ptype === "function_call" || ptype === "custom_tool_call") {
				const tool = (typeof payload.name === "string" ? payload.name : "").replace(/^functions\./, "");
				const args = ptype === "function_call" ? parseArgs(payload.arguments) : payload.input;
				const isShell = ptype === "function_call" && CODEX_SHELL_TOOLS[tool] === true;
				const command = isShell ? pickCommand(args, ["command", "cmd", "argv"]) : "";
				if (isShell && !command) continue;
				addCall(callId, tool, args, command, ts);
			} else if (ptype === "local_shell_call") {
				const action = asObject(payload.action);
				const command =
					commandValue(action?.command) ||
					pickCommand(action, ["command", "cmd"]) ||
					pickCommand(payload, ["command"]);
				if (command) addCall(callId, "local_shell", action, command, ts);
			} else if (ptype === "function_call_output") {
				const parsed = parseCodexOutput(textOf(payload.output));
				addResult(callId, parsed.output, ts, intField(payload, ["exit_code", "exitCode"]) ?? parsed.exitCode, lineIndex);
			} else if (ptype === "custom_tool_call_output") {
				const parsed = parseCodexCustomOutput(payload.output);
				addResult(callId, parsed.output, ts, parsed.exitCode, lineIndex);
			}
		} else if (type === "event_msg") {
			const etype = String(payload.type ?? "");
			if (etype === "exec_command_begin" || etype === "exec_command_end") {
				const command = commandValue(payload.command) || pickCommand(payload, ["command", "cmd"]);
				if (command) addCall(callId, "exec_command", { command }, command, ts);
			}
			if (etype === "exec_command_end") {
				const output =
					textOf(payload.aggregated_output) ||
					[textOf(payload.stdout), textOf(payload.stderr)].filter(Boolean).join("\n");
				addResult(callId, output, ts, intField(payload, ["exit_code", "exitCode"]), lineIndex);
			} else if (etype === "patch_apply_end") {
				addCall(callId, "apply_patch", { changes: payload.changes }, "", ts);
				const output = [textOf(payload.stdout), textOf(payload.stderr)].filter(Boolean).join("\n");
				addResult(callId, output, ts, null, lineIndex, payload.success === false);
			}
		}
	}
	const calls: RawToolCall[] = [];
	for (const [callId, result] of [...results].sort((a, b) => a[1].order - b[1].order)) {
		const call = pending.get(callId);
		if (!call) continue;
		pending.delete(callId);
		calls.push({
			...call,
			seq: result.seq || call.seq,
			ts: result.ts || call.ts,
			output: result.output,
			exitCode: result.exitCode,
			failed: result.failed || (result.exitCode !== null && result.exitCode !== 0),
			resolved: true,
		});
	}
	for (const call of pending.values()) calls.push(unresolvedCall(call));
	return calls;
}

function readAgyCalls(lines: readonly LogLine[]): RawToolCall[] {
	const calls: RawToolCall[] = [];
	let msgCount = 0;
	interface AgyPending {
		call: PendingCall | null;
		resolved: boolean;
	}
	let plannerStep: number | undefined;
	let pending: AgyPending[] = [];
	let resultsSeen = 0;
	for (const line of lines) {
		const obj = parseJsonObject(line);
		if (!obj) continue;
		const type = String(obj.type ?? "");
		const ts = isoTime(obj.created_at);
		if (type === "USER_INPUT" && obj.source === "USER_EXPLICIT") {
			if (cleanMessageText(extractAgyUserText(String(obj.content ?? "")))) msgCount++;
			continue;
		}
		if (type === "PLANNER_RESPONSE") {
			if (typeof obj.content === "string" && cleanMessageText(obj.content)) msgCount++;
			const rawCalls = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
			pending = rawCalls.map(rawCall => {
				const call = asObject(rawCall);
				const tool = call && typeof call.name === "string" ? call.name : "";
				const command = tool === "run_command" && call ? agyCommand(call.args) : "";
				if (!call || !tool || (tool === "run_command" && !command)) return { call: null, resolved: false };
				return {
					call: {
						tool,
						args: parseArgs(call.args),
						command,
						ts,
						seq: msgCount,
						eventId: typeof call.id === "string" ? call.id : "",
					},
					resolved: false,
				};
			});
			plannerStep = typeof obj.step_index === "number" && Number.isInteger(obj.step_index) ? obj.step_index : undefined;
			resultsSeen = 0;
			continue;
		}
		if (type === "ERROR_MESSAGE" || type === "CHECKPOINT" || pending.length === 0) continue;
		const isResult =
			type === "GENERIC" ||
			(obj.source === "MODEL" && !["USER_INPUT", "ERROR_MESSAGE", "SYSTEM_MESSAGE", "CHECKPOINT"].includes(type));
		if (!isResult) continue;
		const index =
			typeof obj.step_index === "number" && Number.isInteger(obj.step_index) && plannerStep !== undefined
				? obj.step_index - plannerStep - 1
				: resultsSeen;
		resultsSeen++;
		const entry = pending[index];
		if (!entry || entry.resolved) continue;
		entry.resolved = true;
		const call = entry.call;
		if (!call) continue;
		const status = typeof obj.status === "string" ? obj.status : "";
		const errorText = typeof obj.error === "string" ? obj.error.trim() : "";
		const content = typeof obj.content === "string" ? stripAgyToolOutputHeader(obj.content) : "";
		const exitCode = intField(obj, ["exit_code", "exitCode"]);
		calls.push({
			...call,
			seq: msgCount,
			ts: ts || call.ts,
			output: [content, errorText].filter(Boolean).join("\n"),
			exitCode,
			failed: AGY_ERROR_STATUSES[status] === true || errorText.length > 0 || (exitCode !== null && exitCode !== 0),
			resolved: true,
		});
	}
	return calls;
}

/** Every tool call recorded in a file-based transcript, paired with its result. */
export function readFileToolCalls(harness: string, lines: readonly LogLine[]): RawToolCall[] {
	switch (harness.toLowerCase()) {
		case "omp":
		case "pi":
			return readPiCalls(lines);
		case "claude":
			return readClaudeCalls(lines);
		case "codex":
			return readCodexCalls(lines);
		case "agy":
			return readAgyCalls(lines);
		default:
			return [];
	}
}

export function extractFileEvents(harness: string, lines: readonly string[]): ToolObservation[] {
	return toObservations(readFileToolCalls(harness, lines));
}
