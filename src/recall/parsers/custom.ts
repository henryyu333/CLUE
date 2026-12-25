import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { CustomRecallSource } from "../../core/config.ts";
import {
	buildParsedSession,
	extractTextFromContent,
	normalizeIsoTimestamp,
	walkFiles,
} from "./common.ts";
import type {
	HarnessLogParser,
	ParsedSession,
	ProjectDerivationOptions,
	RecallHarness,
	SourceUnit,
} from "./types.ts";

interface CustomParserOptions {
	harness: RecallHarness;
	source: CustomRecallSource;
	format: "markdown-turns" | "jsonl";
}

function expandHome(pattern: string, homeDir: string): string {
	const trimmed = pattern.trim();
	if (trimmed === "~") return homeDir;
	if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) return join(homeDir, trimmed.slice(2));
	return trimmed;
}

function globToRegExp(pattern: string): RegExp {
	const normalized = pattern.replaceAll("\\", "/");
	let out = "^";
	for (let i = 0; i < normalized.length; i++) {
		const ch = normalized[i]!;
		if (ch === "*") {
			if (normalized[i + 1] === "*") {
				i++;
				if (normalized[i + 1] === "/") {
					i++;
					out += "(?:.*/)?";
				} else {
					out += ".*";
				}
			} else {
				out += "[^/]*";
			}
			continue;
		}
		if (ch === "?") {
			out += "[^/]";
			continue;
		}
		if ("\\^$+?.()|{}[]".includes(ch)) out += `\\${ch}`;
		else out += ch;
	}
	return new RegExp(`${out}$`);
}

function hasGlobMagic(pattern: string): boolean {
	return /[*?[\]{}]/.test(pattern);
}

/** Files matching a path, directory or glob; `~/` and relative patterns start at the home directory. */
export function expandPattern(pattern: string, homeDir: string, format: "markdown-turns" | "jsonl"): string[] {
	const expandedHome = expandHome(pattern, homeDir);
	if (!expandedHome) return [];
	const expanded =
		expandedHome.startsWith("/") || /^[A-Za-z]:[\\/]/.test(expandedHome) ? expandedHome : join(homeDir, expandedHome);
	const matcher =
		format === "jsonl"
			? (name: string) => name.endsWith(".jsonl")
			: (name: string) => /\.(?:md|markdown)$/i.test(name);
	if (!hasGlobMagic(expanded)) {
		const path = expanded;
		if (!existsSync(path)) return [];
		try {
			const st = statSync(path);
			if (st.isFile()) return [path];
			if (st.isDirectory()) return walkFiles(path, matcher, 6);
		} catch {
			return [];
		}
		return [];
	}
	const normalizedPattern = expanded.replaceAll("\\", "/");
	const segments = normalizedPattern.split("/");
	const firstMagic = segments.findIndex(segment => hasGlobMagic(segment));
	const baseSegments = firstMagic > 0 ? segments.slice(0, firstMagic) : [];
	const base = baseSegments.length > 0 ? baseSegments.join("/") || "/" : "/";
	if (!existsSync(base)) return [];
	const re = globToRegExp(normalizedPattern);
	const out: string[] = [];
	for (const filePath of walkFiles(base, () => true, 8)) {
		const normalizedFile = filePath.replaceAll("\\", "/");
		if (re.test(normalizedFile)) out.push(filePath);
	}
	return out;
}

function normalizeRole(value: unknown): "user" | "assistant" | null {
	if (typeof value !== "string") return null;
	const raw = value.trim().toLowerCase();
	if (raw === "user" || raw === "human") return "user";
	if (raw === "assistant" || raw === "ai" || raw === "model" || raw === "bot") return "assistant";
	return null;
}

function getDotPath(obj: unknown, path: string): unknown {
	let cur: unknown = obj;
	for (const segment of path.split(".")) {
		if (!segment) continue;
		if (!cur || typeof cur !== "object") return undefined;
		if (Array.isArray(cur)) {
			const idx = Number(segment);
			if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return undefined;
			cur = cur[idx];
			continue;
		}
		if (!(segment in cur)) return undefined;
		cur = (cur as Record<string, unknown>)[segment];
	}
	return cur;
}

function extractCustomContent(value: unknown): string {
	if (typeof value === "string") return value;
	const text = extractTextFromContent(value);
	if (text) return text;
	if (Array.isArray(value)) {
		return value
			.map(item => extractCustomContent(item))
			.filter(part => part.trim().length > 0)
			.join("\n");
	}
	if (value && typeof value === "object") {
		if ("text" in value && typeof value.text === "string") return value.text;
		if ("content" in value) return extractCustomContent(value.content);
	}
	return "";
}

function markdownHeadingRole(line: string): { role: "user" | "assistant"; rest: string } | null {
	const bold = line.match(/^\s*\*\*(user|assistant|human|ai|model|bot):?\*\*\s*:?\s*(.*)$/i);
	if (bold) {
		const role = normalizeRole(bold[1]);
		if (role) return { role, rest: bold[2] ?? "" };
	}
	const heading = line.match(/^\s*#{1,6}\s*(user|assistant|human|ai|model|bot)\b\s*:?\s*(.*)$/i);
	if (heading) {
		const role = normalizeRole(heading[1]);
		if (role) return { role, rest: heading[2] ?? "" };
	}
	return null;
}

function parseMarkdownFile(
	unit: SourceUnit,
	source: CustomRecallSource,
	harness: RecallHarness,
	opts?: ProjectDerivationOptions,
): ParsedSession | null {
	let raw: string;
	try {
		raw = readFileSync(unit.path, "utf8");
	} catch {
		return null;
	}
	const messages: Array<{ role: "user" | "assistant"; content: string }> = [];
	let currentRole: "user" | "assistant" | null = null;
	let buffer: string[] = [];
	const flush = () => {
		if (!currentRole) return;
		const content = buffer.join("\n").trim();
		if (content) messages.push({ role: currentRole, content });
		buffer = [];
	};
	const rawLines = raw.split(/\r?\n/);
	const hasExplicitRoleHeading = rawLines.some(line => markdownHeadingRole(line) !== null);
	const isAiderHistory = !hasExplicitRoleHeading && rawLines.some(line => /^\s*#{1,4}\s+/.test(line)) && (
		rawLines.some(line => /^\s*#\s+aider\s+chat\s+started\s+at\b/i.test(line)) ||
		rawLines.some(line => /^\s*####\s+/.test(line))
	);
	if (isAiderHistory) {
		for (const line of rawLines) {
			if (/^\s*#\s+aider\s+chat\s+started\s+at\b/i.test(line)) {
				flush();
				currentRole = null;
				continue;
			}
			const aiderUser = line.match(/^\s*####\s+(.*)$/);
			if (aiderUser) {
				if (currentRole !== "user") {
					flush();
					currentRole = "user";
				}
				if (aiderUser[1]?.trim()) buffer.push(aiderUser[1]);
				continue;
			}
			if (currentRole === "user") {
				if (!line.trim()) {
					flush();
					currentRole = "assistant";
					continue;
				}
				flush();
				currentRole = "assistant";
				buffer.push(line);
				continue;
			}
			if (currentRole === "assistant") {
				buffer.push(line);
			}
		}
		flush();
	} else {
		for (const line of rawLines) {
			const heading = markdownHeadingRole(line);
			if (heading) {
				flush();
				currentRole = heading.role;
				if (heading.rest.trim()) buffer.push(heading.rest);
				continue;
			}
			if (currentRole) buffer.push(line);
		}
		flush();
	}
	const base = basename(unit.path).replace(/\.[^.]+$/, "") || basename(unit.path);
	const id = `${harness}:${base}-${createHash("sha1").update(unit.path).digest("hex").slice(0, 8)}`;
	return buildParsedSession({
		sourceKey: unit.sourceKey,
		id,
		harness,
		sourcePath: unit.path,
		mtimeMs: unit.mtimeMs,
		sizeBytes: unit.sizeBytes,
		messages,
		cwd: "",
		project: source.project,
		fallbackTitle: base,
		inferFromMentionsWhenNoCwd: true,
		opts,
	});
}

function parseJsonlFile(
	unit: SourceUnit,
	source: CustomRecallSource,
	harness: RecallHarness,
	opts?: ProjectDerivationOptions,
): ParsedSession | null {
	let raw: string;
	try {
		raw = readFileSync(unit.path, "utf8");
	} catch {
		return null;
	}
	const roleField = source.roleField ?? "role";
	const contentField = source.contentField ?? "content";
	const timestampField = source.timestampField ?? "timestamp";
	const cwdField = source.cwdField ?? "cwd";
	const messages: Array<{ role: "user" | "assistant"; ts?: string; content: string }> = [];
	let cwd = "";
	let sessionHint = "";
	for (const line of raw.split(/\r?\n/)) {
		if (!line.trim()) continue;
		let obj: unknown;
		try {
			obj = JSON.parse(line) as unknown;
		} catch {
			continue;
		}
		if (!obj || typeof obj !== "object" || Array.isArray(obj)) continue;
		const record = obj as Record<string, unknown>;
		const sidValue = record.sessionId ?? record.session_id ?? record.conversationId;
		if (!sessionHint && typeof sidValue === "string" && sidValue.trim()) sessionHint = sidValue.trim();
		const role = normalizeRole(getDotPath(obj, roleField));
		if (!role) continue;
		const contentValue = getDotPath(obj, contentField);
		const content = extractCustomContent(contentValue);
		if (!content.trim()) continue;
		const tsValue = getDotPath(obj, timestampField);
		const ts = tsValue !== undefined && tsValue !== null && tsValue !== ""
			? normalizeIsoTimestamp(tsValue, unit.mtimeMs)
			: undefined;
		const cwdValue = getDotPath(obj, cwdField);
		if (!cwd && typeof cwdValue === "string" && cwdValue.trim()) cwd = cwdValue.trim();
		messages.push({ role, content, ts });
	}
	const base = basename(unit.path).replace(/\.jsonl$/, "") || basename(unit.path);
	const id = sessionHint
		? `${harness}:${sessionHint}`
		: `${harness}:${base}-${createHash("sha1").update(unit.path).digest("hex").slice(0, 8)}`;
	const project = source.project;
	const session = buildParsedSession({
		sourceKey: unit.sourceKey,
		id,
		harness,
		sourcePath: unit.path,
		mtimeMs: unit.mtimeMs,
		sizeBytes: unit.sizeBytes,
		messages,
		cwd,
		project,
		fallbackTitle: base,
		inferFromMentionsWhenNoCwd: true,
		opts,
	});
	return session;
}

export function createCustomParser(options: CustomParserOptions): HarnessLogParser {
	const { harness, source, format } = options;
	return {
		name: harness,
		discover(homeDir): SourceUnit[] {
			const baseHome = homeDir || homedir();
			const seen = new Set<string>();
			const units: SourceUnit[] = [];
			for (const pattern of source.paths) {
				for (const filePath of expandPattern(pattern, baseHome, format)) {
					if (seen.has(filePath)) continue;
					seen.add(filePath);
					try {
						const st = statSync(filePath);
						if (!st.isFile() || st.size === 0) continue;
						units.push({
							sourceKey: `${harness}:${filePath}`,
							harness,
							path: filePath,
							mtimeMs: Math.floor(st.mtimeMs),
							sizeBytes: st.size,
							meta: { format, sourceName: source.name },
						});
					} catch {
						// skip unreadable file
					}
				}
			}
			return units;
		},
		parseUnit(unit, _existingUpdatedMap, parseOpts) {
			try {
				const session =
					format === "markdown-turns"
						? parseMarkdownFile(unit, source, harness, parseOpts)
						: parseJsonlFile(unit, source, harness, parseOpts);
				return { sessions: session ? [session] : [], skippedSessions: 0 };
			} catch {
				return { sessions: [], skippedSessions: 0 };
			}
		},
	};
}

export function getCustomParsers(customSources?: readonly CustomRecallSource[]): HarnessLogParser[] {
	const parsers: HarnessLogParser[] = [];
	for (const source of customSources ?? []) {
		if (source.format !== "markdown-turns" && source.format !== "jsonl") continue;
		if (!source.name || !source.paths || source.paths.length === 0) continue;
		const harness = source.name.startsWith("custom:") ? source.name : `custom:${source.name}`;
		parsers.push(createCustomParser({ harness, source, format: source.format }));
	}
	return parsers;
}
