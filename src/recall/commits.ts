import { redactSecrets } from "../core/security.ts";
import { sliceCodePoints } from "../core/text.ts";
import type { RawToolCall } from "./observations.ts";

export interface CommitRow {
	seq: number;
	ts: string;
	sha: string | null;
	subject: string;
}

const SUBJECT_CAP = 200;
const OUTPUT_COMMIT_RE = /^\s*\[(.+?)(?: \(root-commit\))?\s+([0-9a-fA-F]{7,40})\]\s+(.+?)\s*$/;
const GIT_VALUE_OPTIONS: Record<string, true> = {
	"-C": true, "-c": true, "--git-dir": true, "--work-tree": true, "--namespace": true, "--config-env": true, "--exec-path": true,
};

/** Shared by indexing and queries so redaction and whitespace match on both sides. */
export function normalizeCommitSubject(raw: string): string {
	const collapsed = redactSecrets(raw).replace(/\s+/g, " ").trim();
	return sliceCodePoints(collapsed, 0, SUBJECT_CAP).trim();
}

function firstLine(raw: string): string {
	const end = raw.search(/\r\n|\n|\r/);
	return end < 0 ? raw : raw.slice(0, end);
}

function collectStrings(value: unknown, out: string[], depth = 0): void {
	if (depth > 8) return;
	if (typeof value === "string") {
		out.push(value);
		return;
	}
	if (Array.isArray(value)) {
		for (const item of value) collectStrings(item, out, depth + 1);
		return;
	}
	if (value !== null && typeof value === "object") {
		for (const item of Object.values(value as Record<string, unknown>)) collectStrings(item, out, depth + 1);
	}
}

/** Shell command when the tool recorded one; otherwise all string arguments, which include eval code. */
function scriptOf(call: RawToolCall): string {
	if (call.command && call.command.trim()) return call.command;
	if (typeof call.args === "string") {
		try {
			const parsed: unknown = JSON.parse(call.args);
			if (parsed !== null && typeof parsed === "object") {
				const parts: string[] = [];
				collectStrings(parsed, parts);
				return parts.join("\n");
			}
		} catch {
			// Not JSON: treat the string itself as the script.
		}
	}
	const parts: string[] = [];
	collectStrings(call.args, parts);
	return parts.join("\n");
}

/** End of a `$(...)` substitution, skipping heredoc bodies so a `)` inside a commit title cannot close it. */
function readDollarParen(src: string, start: number): { text: string; end: number } {
	let i = start + 2;
	let depth = 1;
	const heredocs: Array<{ delimiter: string; stripTabs: boolean }> = [];
	while (i < src.length) {
		const ch = src[i]!;
		if (ch === "\\") {
			i += 2;
			continue;
		}
		if (ch === "'") {
			const close = src.indexOf("'", i + 1);
			i = close < 0 ? src.length : close + 1;
			continue;
		}
		if (ch === '"') {
			i++;
			while (i < src.length) {
				const d = src[i]!;
				if (d === "\\") {
					i += 2;
					continue;
				}
				if (d === '"') {
					i++;
					break;
				}
				if (d === "$" && src[i + 1] === "(") {
					i = readDollarParen(src, i).end;
					continue;
				}
				i++;
			}
			continue;
		}
		if (ch === "$" && src[i + 1] === "(") {
			depth++;
			i += 2;
			continue;
		}
		if (ch === ")") {
			depth--;
			i++;
			if (depth === 0) return { text: src.slice(start, i), end: i };
			continue;
		}
		if (ch === "<" && src[i + 1] === "<" && src[i + 2] !== "<") {
			i += 2;
			let stripTabs = false;
			if (src[i] === "-") {
				stripTabs = true;
				i++;
			}
			while (src[i] === " " || src[i] === "\t") i++;
			const quote = src[i] === "'" || src[i] === '"' ? src[i++]! : "";
			const begin = i;
			if (quote) {
				while (i < src.length && src[i] !== quote) i++;
				const delimiter = src.slice(begin, i);
				if (src[i] === quote) i++;
				if (delimiter) heredocs.push({ delimiter, stripTabs });
			} else {
				while (i < src.length && !/[\s;&|<>()]/.test(src[i]!)) i++;
				const delimiter = src.slice(begin, i);
				if (delimiter) heredocs.push({ delimiter, stripTabs });
			}
			continue;
		}
		if (ch === "\n" && heredocs.length > 0) {
			i++;
			for (const heredoc of heredocs) {
				while (i < src.length) {
					const newline = src.indexOf("\n", i);
					const lineEnd = newline < 0 ? src.length : newline;
					let line = src.slice(i, lineEnd).replace(/\r$/, "");
					i = newline < 0 ? src.length : newline + 1;
					if (heredoc.stripTabs) line = line.replace(/^\t+/, "");
					if (line === heredoc.delimiter || newline < 0) break;
				}
			}
			heredocs.length = 0;
			continue;
		}
		i++;
	}
	return { text: src.slice(start, i), end: i };
}

/** Minimal shell word splitter: keeps quoted text and command substitutions whole, splits simple commands. */
function shellCommands(src: string): string[][] {
	const commands: string[][] = [];
	let tokens: string[] = [];
	let word = "";
	let wordStarted = false;
	const endWord = (): void => {
		if (!wordStarted) return;
		tokens.push(word);
		word = "";
		wordStarted = false;
	};
	const endCommand = (): void => {
		endWord();
		if (tokens.length > 0) {
			commands.push(tokens);
			tokens = [];
		}
	};
	for (let i = 0; i < src.length; ) {
		const ch = src[i]!;
		if (ch === "\n") {
			endCommand();
			i++;
			continue;
		}
		if (ch === " " || ch === "\t" || ch === "\r") {
			endWord();
			i++;
			continue;
		}
		if (ch === ";" || ch === "(" || ch === ")" || ch === "{" || ch === "}") {
			endCommand();
			i++;
			continue;
		}
		if (ch === "&" || ch === "|") {
			endCommand();
			i += src[i + 1] === ch ? 2 : 1;
			continue;
		}
		if (ch === "#" && !wordStarted) {
			while (i < src.length && src[i] !== "\n") i++;
			continue;
		}
		if (ch === "'") {
			wordStarted = true;
			const close = src.indexOf("'", i + 1);
			if (close < 0) {
				word += src.slice(i + 1);
				i = src.length;
			} else {
				word += src.slice(i + 1, close);
				i = close + 1;
			}
			continue;
		}
		if (ch === '"') {
			wordStarted = true;
			i++;
			while (i < src.length) {
				const d = src[i]!;
				if (d === '"') {
					i++;
					break;
				}
				if (d === "\\") {
					const next = src[i + 1];
					if (next === "\n") {
						i += 2;
						continue;
					}
					if (next === "\r" && src[i + 2] === "\n") {
						i += 3;
						continue;
					}
					if (next === '"' || next === "\\" || next === "$" || next === "`") {
						word += next;
						i += 2;
						continue;
					}
					word += "\\";
					if (next !== undefined) {
						word += next;
						i += 2;
					} else {
						i++;
					}
					continue;
				}
				if (d === "$" && src[i + 1] === "(") {
					const sub = readDollarParen(src, i);
					word += sub.text;
					i = sub.end;
					continue;
				}
				word += d;
				i++;
			}
			continue;
		}
		if (ch === "\\") {
			wordStarted = true;
			const next = src[i + 1];
			if (next === "\n") {
				i += 2;
				continue;
			}
			if (next === "\r" && src[i + 2] === "\n") {
				i += 3;
				continue;
			}
			if (next !== undefined) {
				word += next;
				i += 2;
			} else {
				i++;
			}
			continue;
		}
		if (ch === "$" && src[i + 1] === "(") {
			wordStarted = true;
			const sub = readDollarParen(src, i);
			word += sub.text;
			i = sub.end;
			continue;
		}
		if (ch === "`") {
			wordStarted = true;
			const close = src.indexOf("`", i + 1);
			if (close < 0) {
				word += src.slice(i);
				i = src.length;
			} else {
				word += src.slice(i, close + 1);
				i = close + 1;
			}
			continue;
		}
		wordStarted = true;
		word += ch;
		i++;
	}
	endCommand();
	return commands;
}

function heredocFirstLine(token: string): string | null {
	const match = /\bcat\s+<<(-?)\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z0-9_.-]+))/.exec(token);
	if (!match) return null;
	const stripTabs = match[1] === "-";
	const delimiter = match[2] ?? match[3] ?? match[4] ?? "";
	let pos = token.indexOf("\n", (match.index ?? 0) + match[0].length);
	if (pos < 0) return null;
	pos++;
	while (pos <= token.length) {
		const end = token.indexOf("\n", pos);
		const rawLine = end < 0 ? token.slice(pos) : token.slice(pos, end);
		const line = rawLine.replace(/\r$/, "");
		const checked = stripTabs ? line.replace(/^\t+/, "") : line;
		if (checked === delimiter) return null;
		if (line.trim()) return line;
		if (end < 0) return null;
		pos = end + 1;
	}
	return null;
}

function gitCommitTitle(tokens: readonly string[]): string | null {
	let i = 0;
	while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]!)) i++;
	const executable = tokens[i];
	if (!executable || !(executable === "git" || executable.endsWith("/git"))) return null;
	i++;
	let subcommand = "";
	while (i < tokens.length) {
		const token = tokens[i]!;
		if (token.startsWith("-")) {
			const eq = token.indexOf("=");
			const name = eq > 0 ? token.slice(0, eq) : token;
			i += eq < 0 && GIT_VALUE_OPTIONS[name] === true ? 2 : 1;
			continue;
		}
		subcommand = token;
		i++;
		break;
	}
	if (subcommand !== "commit") return null;
	for (; i < tokens.length; i++) {
		const token = tokens[i]!;
		if (token === "--") break;
		let raw: string | undefined;
		let matched = false;
		if (token === "-m" || token === "-am" || token === "--message") {
			matched = true;
			raw = tokens[i + 1];
		} else if (token.startsWith("--message=")) {
			matched = true;
			raw = token.slice("--message=".length);
		} else if (token.startsWith("-am=")) {
			matched = true;
			raw = token.slice("-am=".length);
		} else if (token.startsWith("-m=")) {
			matched = true;
			raw = token.slice("-m=".length);
		}
		if (!matched) continue;
		if (raw === undefined) return null;
		if (raw.includes("$(") && /\bcat\s+<<-?/.test(raw)) return heredocFirstLine(raw) ?? "";
		return firstLine(raw);
	}
	return null;
}

function readJsString(src: string, quoteIndex: number): { value: string; end: number } | null {
	const quote = src[quoteIndex];
	if (quote !== "'" && quote !== '"') return null;
	let value = "";
	for (let i = quoteIndex + 1; i < src.length; i++) {
		const ch = src[i]!;
		if (ch === quote) return { value, end: i + 1 };
		if (ch !== "\\") {
			value += ch;
			continue;
		}
		const next = src[i + 1];
		if (next === undefined) break;
		if (next === "n") value += "\n";
		else if (next === "r") value += "\r";
		else if (next === "t") value += "\t";
		else value += next;
		i++;
	}
	return null;
}

function evalCommitTitles(script: string): string[] {
	const titles: string[] = [];
	const re = /\.commit\s*\(\s*(['"])/g;
	for (let match = re.exec(script); match; match = re.exec(script)) {
		const quoteIndex = (match.index ?? 0) + match[0].length - 1;
		const parsed = readJsString(script, quoteIndex);
		if (!parsed) continue;
		re.lastIndex = parsed.end;
		titles.push(firstLine(parsed.value));
	}
	return titles;
}

export function extractCommits(calls: readonly RawToolCall[]): CommitRow[] {
	const rows: CommitRow[] = [];
	for (const call of calls) {
		if (!call.resolved || call.failed) continue;
		const command = call.command ?? "";
		const script = scriptOf(call);
		if (!/\bcommit\b/.test(script)) continue;
		const seq = Math.max(1, call.seq);
		const ts = Number.isFinite(Date.parse(call.ts)) ? new Date(call.ts).toISOString() : "";

		const fromOutput: CommitRow[] = [];
		const seenSha = new Set<string>();
		for (const line of call.output.split(/\r?\n/)) {
			const match = OUTPUT_COMMIT_RE.exec(line);
			if (!match) continue;
			const sha = match[2]!.toLowerCase();
			if (seenSha.has(sha)) continue;
			const subject = normalizeCommitSubject(match[3]!);
			if (!subject) continue;
			seenSha.add(sha);
			fromOutput.push({ seq, ts, sha, subject });
		}
		rows.push(...fromOutput);

		const outputSubjects = new Set(fromOutput.map(row => row.subject));
		const titles: string[] = [];
		for (const tokens of shellCommands(script)) {
			const title = gitCommitTitle(tokens);
			if (title !== null) titles.push(title);
		}
		if (!command.trim()) titles.push(...evalCommitTitles(script));

		const seenSubjects = new Set<string>();
		for (const rawTitle of titles) {
			const title = firstLine(rawTitle).trim();
			if (!title || title.includes("$") || title.includes("`")) continue;
			const subject = normalizeCommitSubject(title);
			if (!subject || subject === "[REDACTED]" || outputSubjects.has(subject) || seenSubjects.has(subject)) continue;
			seenSubjects.add(subject);
			rows.push({ seq, ts, sha: null, subject });
		}
	}
	return rows;
}
