import { makeObservation, type ToolObservation } from "./observations.ts";
import { stripAgyToolOutputHeader } from "./parsers/agy.ts";
import { cleanMessageText, extractAgyUserText, extractTextFromContent } from "./parsers/common.ts";

type JsonObject = Record<string, unknown>;

interface PendingCall {
	command: string;
	ts: string;
	seq: number;
	eventId: string;
}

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

function parseJsonObject(line: string): JsonObject | null {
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

function createPendingCalls() {
	const pending: PendingCall[] = [];
	return {
		add(call: PendingCall): void {
			pending.push({ ...call });
		},
		take(id?: string): PendingCall | undefined {
			if (id) {
				const index = pending.findIndex(call => call.eventId === id);
				return index < 0 ? undefined : pending.splice(index, 1)[0];
			}
			return pending.length === 1 ? pending.pop() : undefined;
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

function pushEvent(
	events: ToolObservation[],
	seq: number,
	ts: string,
	command: string,
	exitCode: number | null,
	output: string,
	eventId: string,
	failed: boolean,
): void {
	const observation = makeObservation(seq, ts, command, exitCode, output, eventId, failed);
	if (observation) events.push(observation);
}

function extractPiEvents(lines: readonly string[]): ToolObservation[] {
	const events: ToolObservation[] = [];
	let msgCount = 0;
	const pending = createPendingCalls();
	for (const line of lines) {
		const obj = parseJsonObject(line);
		if (!obj || String(obj.type ?? "") !== "message") continue;
		const msg = asObject(obj.message) ?? {};
		const role = msg.role;
		const ts = isoTime(obj.timestamp) || isoTime(msg.timestamp);
		if (role === "user" || role === "assistant") {
			if (cleanMessageText(extractTextFromContent(msg.content))) msgCount++;
		}
		if (role === "assistant" && Array.isArray(msg.content)) {
			for (const raw of msg.content) {
				const block = asObject(raw);
				if (!block || block.type !== "toolCall") continue;
				const name = typeof block.name === "string" ? block.name : "";
				if (PI_SHELL_TOOLS[name] !== true) continue;
				const command = pickCommand(parseArgs(block.arguments), ["command", "cmd"]);
				if (!command) continue;
				pending.add({
					command,
					ts,
					seq: msgCount,
					eventId: typeof block.id === "string" ? block.id : "",
				});
			}
		} else if (role === "toolResult") {
			const toolId =
				typeof msg.toolCallId === "string" ? msg.toolCallId : typeof msg.tool_call_id === "string" ? msg.tool_call_id : "";
			const call = pending.take(toolId);
			if (!call) continue;
			const isError = msg.isError === true;
			const output = extractTextFromContent(msg.content) || (typeof msg.error === "string" ? msg.error : "");
			const exitCode =
				intField(msg.details, ["exit_code", "exitCode"]) ??
				intField(msg.structuredContent, ["exit_code", "exitCode"]) ??
				intField(asObject(msg.details)?.trace, ["status"]) ??
				(isError ? trailingExitCode(output) : null);
			pushEvent(
				events,
				msgCount || call.seq,
				ts || call.ts,
				call.command,
				exitCode,
				output,
				call.eventId,
				isError || (exitCode !== null && exitCode !== 0),
			);
		} else if (role === "bashExecution") {
			const command = typeof msg.command === "string" ? msg.command.trim() : "";
			if (!command) continue;
			const exitCode = typeof msg.exitCode === "number" && Number.isInteger(msg.exitCode) ? msg.exitCode : null;
			pushEvent(
				events,
				msgCount,
				ts,
				command,
				exitCode,
				typeof msg.output === "string" ? msg.output : "",
				"",
				msg.cancelled === true || (exitCode !== null && exitCode !== 0),
			);
		}
	}
	return events;
}

function extractClaudeEvents(lines: readonly string[]): ToolObservation[] {
	const events: ToolObservation[] = [];
	let msgCount = 0;
	const pending = createPendingCalls();
	for (const line of lines) {
		const obj = parseJsonObject(line);
		if (!obj) continue;
		const type = String(obj.type ?? "");
		if (type !== "user" && type !== "assistant") continue;
		const msg = asObject(obj.message) ?? {};
		const role = msg.role === "user" || type === "user" ? "user" : "assistant";
		const ts = isoTime(obj.timestamp);
		if (cleanMessageText(extractTextFromContent(msg.content))) msgCount++;
		if (!Array.isArray(msg.content)) continue;
		if (type === "assistant") {
			for (const raw of msg.content) {
				const block = asObject(raw);
				if (!block || block.type !== "tool_use") continue;
				const name = typeof block.name === "string" ? block.name : "";
				if (name !== "Bash" && name !== "bash") continue;
				const command = pickCommand(block.input, ["command"]);
				if (!command) continue;
				pending.add({
					command,
					ts,
					seq: msgCount,
					eventId: typeof block.id === "string" ? block.id : "",
				});
			}
		} else {
			for (const raw of msg.content) {
				const block = asObject(raw);
				if (!block || block.type !== "tool_result") continue;
				const toolId = typeof block.tool_use_id === "string" ? block.tool_use_id : "";
				const call = pending.take(toolId);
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
				pushEvent(
					events,
					msgCount || call.seq,
					ts || call.ts,
					call.command,
					exitCode,
					rawOutput || fallback,
					call.eventId,
					isError || (exitCode !== null && exitCode !== 0),
				);
			}
		}
	}
	return events;
}

function extractCodexEvents(lines: readonly string[]): ToolObservation[] {
	const events: ToolObservation[] = [];
	let msgCount = 0;
	interface CodexCall {
		command: string;
		ts: string;
		seq: number;
	}
	interface CodexResult {
		output: string;
		ts: string;
		seq: number;
		exitCode: number | null;
		order: number;
	}
	const calls = new Map<string, CodexCall>();
	const results = new Map<string, CodexResult>();
	const addCall = (callId: string, command: string, ts: string): void => {
		if (!callId || !command || calls.has(callId)) return;
		calls.set(callId, { command, ts, seq: msgCount });
	};
	const addResult = (callId: string, output: string, ts: string, exitCode: number | null, order: number): void => {
		if (!callId) return;
		const existing = results.get(callId);
		if (existing) {
			if (!existing.output && output) existing.output = output;
			if (existing.exitCode === null && exitCode !== null) existing.exitCode = exitCode;
			return;
		}
		results.set(callId, { output, ts, seq: msgCount, exitCode, order });
	};
	for (const [lineIndex, line] of lines.entries()) {
		const obj = parseJsonObject(line);
		if (!obj) continue;
		const type = String(obj.type ?? "");
		const ts = isoTime(obj.timestamp);
		const payload = asObject(obj.payload) ?? {};
		if (type === "response_item") {
			const ptype = String(payload.type ?? "");
			if (ptype === "message") {
				const role = payload.role;
				if ((role === "user" || role === "assistant") && cleanMessageText(extractTextFromContent(payload.content))) {
					msgCount++;
				}
			} else if (ptype === "function_call") {
				const rawName = typeof payload.name === "string" ? payload.name : "";
				const name = rawName.replace(/^functions\./, "");
				if (CODEX_SHELL_TOOLS[name] !== true) continue;
				const command = pickCommand(parseArgs(payload.arguments), ["command", "cmd", "argv"]);
				addCall(typeof payload.call_id === "string" ? payload.call_id : "", command, ts);
			} else if (ptype === "local_shell_call") {
				const action = asObject(payload.action);
				const command =
					commandValue(action?.command) ||
					pickCommand(action, ["command", "cmd"]) ||
					pickCommand(payload, ["command"]);
				addCall(typeof payload.call_id === "string" ? payload.call_id : "", command, ts);
			} else if (ptype === "function_call_output") {
				const callId = typeof payload.call_id === "string" ? payload.call_id : "";
				const parsed = parseCodexOutput(textOf(payload.output));
				const exitCode = intField(payload, ["exit_code", "exitCode"]) ?? parsed.exitCode;
				addResult(callId, parsed.output, ts, exitCode, lineIndex);
			}
		} else if (type === "event_msg") {
			const etype = String(payload.type ?? "");
			if (etype === "exec_command_begin") {
				const command = commandValue(payload.command) || pickCommand(payload, ["command", "cmd"]);
				addCall(typeof payload.call_id === "string" ? payload.call_id : "", command, ts);
			} else if (etype === "exec_command_end") {
				const callId = typeof payload.call_id === "string" ? payload.call_id : "";
				const command = commandValue(payload.command) || pickCommand(payload, ["command", "cmd"]);
				addCall(callId, command, ts);
				const exitCode = intField(payload, ["exit_code", "exitCode"]);
				const output =
					textOf(payload.aggregated_output) ||
					[textOf(payload.stdout), textOf(payload.stderr)].filter(Boolean).join("\n");
				addResult(callId, output, ts, exitCode, lineIndex);
			}
		}
	}
	for (const [callId, result] of [...results.entries()].sort((a, b) => a[1].order - b[1].order)) {
		const call = calls.get(callId);
		if (!call) continue;
		const exitCode = result.exitCode;
		pushEvent(
			events,
			result.seq || call.seq,
			result.ts || call.ts,
			call.command,
			exitCode,
			result.output,
			callId,
			exitCode !== null && exitCode !== 0,
		);
	}
	return events;
}

function extractAgyEvents(lines: readonly string[]): ToolObservation[] {
	const events: ToolObservation[] = [];
	let msgCount = 0;
	interface AgyPending {
		call: { command: string; ts: string; eventId: string } | null;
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
				const name = call && typeof call.name === "string" ? call.name : "";
				const command = name === "run_command" && call ? agyCommand(call.args) : "";
				if (!command) return { call: null, resolved: false };
				return {
					call: {
						command,
						ts,
						eventId: call && typeof call.id === "string" ? call.id : "",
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
		const failed = AGY_ERROR_STATUSES[status] === true || errorText.length > 0;
		const content = typeof obj.content === "string" ? stripAgyToolOutputHeader(obj.content) : "";
		const output = [content, errorText].filter(Boolean).join("\n");
		const exitCode = intField(obj, ["exit_code", "exitCode"]);
		pushEvent(
			events,
			msgCount,
			ts || call.ts,
			call.command,
			exitCode,
			output,
			call.eventId,
			failed || (exitCode !== null && exitCode !== 0),
		);
	}
	return events;
}

export function extractFileEvents(harness: string, lines: readonly string[]): ToolObservation[] {
	switch (harness.toLowerCase()) {
		case "omp":
		case "pi":
			return extractPiEvents(lines);
		case "claude":
			return extractClaudeEvents(lines);
		case "codex":
			return extractCodexEvents(lines);
		case "agy":
			return extractAgyEvents(lines);
		default:
			return [];
	}
}
