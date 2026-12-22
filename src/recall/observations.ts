import { redactSecrets, scanMemoryContent } from "../core/security.ts";
import { cleanLine, sliceCodePoints } from "../core/text.ts";

export interface ToolObservation {
	seq: number;
	ts: string;
	command: string;
	exitCode: number | null;
	error: string | null;
	eventId: string;
}

/** One tool invocation as recorded by a harness, before scrubbing. Never persisted in this form. */
export interface RawToolCall {
	/** Sequence number of the indexed message this call follows. */
	seq: number;
	ts: string;
	tool: string;
	args: unknown;
	/** Shell command text; empty for every non-shell tool. */
	command: string;
	output: string;
	exitCode: number | null;
	failed: boolean;
	/** False when the log holds no result for this call. */
	resolved: boolean;
	eventId: string;
}

export interface ObservedSession {
	sessionId: string;
	harness: string;
	project: string;
	events: ToolObservation[];
	fingerprint: string;
}

// Scrub before clipping: clipping first can turn a recognizable token into a leaked prefix.
function scrub(value: string): string {
	if (/-----BEGIN .*PRIVATE KEY-----/i.test(value) || value.length > 16384) return "[REDACTED]";
	const text = redactSecrets(value.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, " "))
		.replace(/(\b[a-z][\w+.-]*:\/\/)[^\s/]*@/gi, "$1[REDACTED]@")
		.replace(/\b(?:authorization|proxy-authorization|cookie|set-cookie)\s*[:=].*/gi, "[REDACTED]")
		.replace(/\b(?:basic|bearer)\s+\S+/gi, "[REDACTED]")
		.replace(/(?<![\w.-])(?:[\w.-]{0,80}(?:token|password|passwd|secret|api[-_]?key|credential|access[-_]?key)[\w.-]{0,40}|-[pu]|--user|--auth)['"]?(?:\s*[:=]\s*|\s+)(?:"[^"\n]*"|'[^'\n]*'|[^\s;&|]+)/gi, "[REDACTED]")
		.replace(/\bauth\s*[:=]\s*\S+/gi, "[REDACTED]")
		.replace(/\b[A-Za-z0-9_+/=-]{40,}\b/g, "[REDACTED]");
	return scanMemoryContent(text).ok ? cleanLine(text) : "[REDACTED]";
}

const ERROR_LINE = /(?:\b(?:[\w.]*(?:error|exception)|fatal|panic|failed|failure|ENOENT|EACCES|EADDRINUSE|EPERM|ECONN\w+|ERR_[\w_]+|TS\d{4})\b|command not found|permission denied|no such file|错误|异常|失败|找不到|拒绝访问)/i;

export function makeObservation(
	seq: number, ts: string, command: string, exitCode: number | null, output: string, eventId: string, failed = false,
): ToolObservation | null {
	if (!command.trim() || seq < 1) return null;
	const code = Number.isSafeInteger(exitCode) ? exitCode : null;
	let error: string | null = null;
	if ((code !== null && code !== 0) || failed) {
		for (const match of output.matchAll(/[^\r\n]+/g)) {
			const line = match[0];
			if (line.length > 16384 || !ERROR_LINE.test(line) || /^\s*(?:exit code|command (?:exited|failed) with)/i.test(line)) continue;
			const safe = scrub(line);
			if (!safe || safe === "[REDACTED]") continue;
			error = sliceCodePoints(safe, 0, 300);
			break;
		}
	}
	const safeCommand = /[\r\n]/.test(command.trim()) ? "[REDACTED]" : scrub(command);
	if (!safeCommand) return null;
	return {
		seq, ts: Number.isFinite(Date.parse(ts)) ? new Date(ts).toISOString() : "",
		command: safeCommand.length > 512 ? `${sliceCodePoints(safeCommand, 0, 512)}…` : safeCommand,
		exitCode: code, error, eventId,
	};
}

/** Shell commands with a recorded result, scrubbed for storage. */
export function toObservations(calls: readonly RawToolCall[]): ToolObservation[] {
	const out: ToolObservation[] = [];
	for (const call of calls) {
		if (!call.command || !call.resolved) continue;
		const item = makeObservation(call.seq, call.ts, call.command, call.exitCode, call.output, call.eventId, call.failed);
		if (item) out.push(item);
	}
	return out;
}
