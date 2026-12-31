/**
 * Zero-dependency, Bun+Node-safe, comment-preserving surgical config patchers for
 * JSON/JSONC (Cursor, VS Code, Zed, Claude, Windsurf, Gemini CLI, Qwen, Cline, Roo, OpenCode),
 * TOML (Codex), YAML (Goose, Hermes), and sentinel-marked Markdown blocks.
 */
import { t } from "../core/i18n.ts";

export function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function deepEqualJson(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (Array.isArray(a) || Array.isArray(b)) {
		if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
		return a.every((item, idx) => deepEqualJson(item, b[idx]));
	}
	if (isRecord(a) && isRecord(b)) {
		const ak = Object.keys(a);
		const bk = Object.keys(b);
		if (ak.length !== bk.length) return false;
		return ak.every(k => Object.prototype.hasOwnProperty.call(b, k) && deepEqualJson(a[k], b[k]));
	}
	return false;
}

// ---------------------------------------------------------------------------
// 1. JSON & JSONC (Comment- and Trailing-Comma-Safe Surgical Patcher)

export function stripJsoncComments(raw: string): string {
	let out = "";
	let i = 0;
	let inStr = false;
	while (i < raw.length) {
		const ch = raw[i]!;
		const next = raw[i + 1];
		if (inStr) {
			out += ch;
			if (ch === "\\" && next !== undefined) {
				out += next;
				i += 2;
				continue;
			}
			if (ch === '"') inStr = false;
			i++;
			continue;
		}
		if (ch === '"') {
			inStr = true;
			out += ch;
			i++;
			continue;
		}
		if (ch === "/" && next === "/") {
			i += 2;
			while (i < raw.length && raw[i] !== "\n") i++;
			continue;
		}
		if (ch === "/" && next === "*") {
			i += 2;
			while (i < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) {
				if (raw[i] === "\n") out += "\n";
				i++;
			}
			i += 2;
			continue;
		}
		out += ch;
		i++;
	}
	// Strip trailing commas outside strings before `}` or `]`
	let cleaned = "";
	inStr = false;
	for (let j = 0; j < out.length; j++) {
		const ch = out[j]!;
		if (inStr) {
			cleaned += ch;
			if (ch === "\\" && j + 1 < out.length) {
				cleaned += out[++j]!;
				continue;
			}
			if (ch === '"') inStr = false;
			continue;
		}
		if (ch === '"') {
			inStr = true;
			cleaned += ch;
			continue;
		}
		if (ch === ",") {
			let k = j + 1;
			while (k < out.length && /\s/.test(out[k]!)) k++;
			if (out[k] === "}" || out[k] === "]") continue;
		}
		cleaned += ch;
	}
	return cleaned;
}

export function parseJsonc(raw: string): unknown {
	const withoutBom = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
	const stripped = stripJsoncComments(withoutBom).trim();
	if (!stripped) return {};
	return JSON.parse(stripped);
}

function detectIndent(raw: string): string {
	for (const line of raw.split(/\r?\n/)) {
		const m = line.match(/^([ \t]+)"/);
		if (m) return m[1]!;
	}
	return "  ";
}

function indentMultiline(jsonText: string, baseIndent: string): string {
	const lines = jsonText.split("\n");
	if (lines.length <= 1) return jsonText;
	return [lines[0]!, ...lines.slice(1).map(l => `${baseIndent}${l}`)].join("\n");
}

interface JsonObjectPropSpan {
	key: string;
	keyStart: number;
	valStart: number;
	valEnd: number;
	commaAfterEnd: number | null;
	commaBeforeStart: number | null;
}

function skipWsAndComments(text: string, pos: number): number {
	let i = pos;
	while (i < text.length) {
		const ch = text[i]!;
		if (/\s/.test(ch)) {
			i++;
			continue;
		}
		if (ch === "/" && text[i + 1] === "/") {
			i += 2;
			while (i < text.length && text[i] !== "\n") i++;
			continue;
		}
		if (ch === "/" && text[i + 1] === "*") {
			i += 2;
			while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
			i += 2;
			continue;
		}
		break;
	}
	return i;
}

function scanJsonStringEnd(text: string, startQuote: number): number {
	let i = startQuote + 1;
	while (i < text.length) {
		const ch = text[i]!;
		if (ch === "\\") {
			i += 2;
			continue;
		}
		if (ch === '"') return i + 1;
		i++;
	}
	return text.length;
}

function scanJsonValueEnd(text: string, start: number): number {
	const ch = text[start];
	if (ch === '"') return scanJsonStringEnd(text, start);
	if (ch === "{" || ch === "[") {
		const close = ch === "{" ? "}" : "]";
		let depth = 1;
		let i = start + 1;
		while (i < text.length && depth > 0) {
			i = skipWsAndComments(text, i);
			if (i >= text.length) break;
			const c = text[i]!;
			if (c === '"') {
				i = scanJsonStringEnd(text, i);
				continue;
			}
			if (c === ch) depth++;
			else if (c === close) depth--;
			i++;
		}
		return i;
	}
	let i = start;
	while (i < text.length && !/[\s,}\]]/.test(text[i]!)) i++;
	return i;
}

function scanObjectProperties(text: string, objStart: number): { props: JsonObjectPropSpan[]; objEnd: number } | null {
	if (text[objStart] !== "{") return null;
	const props: JsonObjectPropSpan[] = [];
	let i = skipWsAndComments(text, objStart + 1);
	let lastCommaPos: number | null = null;

	while (i < text.length && text[i] !== "}") {
		if (text[i] !== '"') return null;
		const keyStart = i;
		const keyEnd = scanJsonStringEnd(text, keyStart);
		let key: string;
		try {
			key = JSON.parse(text.slice(keyStart, keyEnd)) as string;
		} catch {
			return null;
		}
		i = skipWsAndComments(text, keyEnd);
		if (text[i] !== ":") return null;
		i = skipWsAndComments(text, i + 1);
		const valStart = i;
		const valEnd = scanJsonValueEnd(text, valStart);
		i = skipWsAndComments(text, valEnd);
		let commaAfterEnd: number | null = null;
		const commaBeforeStart = lastCommaPos;
		if (text[i] === ",") {
			lastCommaPos = i;
			commaAfterEnd = i + 1;
			i = skipWsAndComments(text, i + 1);
		} else {
			lastCommaPos = null;
		}
		props.push({ key, keyStart, valStart, valEnd, commaAfterEnd, commaBeforeStart });
	}
	if (text[i] !== "}") return null;
	return { props, objEnd: i + 1 };
}

function locateNestedObject(text: string, path: readonly string[]): { objStart: number; objEnd: number; props: JsonObjectPropSpan[] } | null {
	let curStart = skipWsAndComments(text, 0);
	let scanned = scanObjectProperties(text, curStart);
	if (!scanned) return null;
	for (const seg of path) {
		const prop = scanned.props.find(p => p.key === seg);
		if (!prop) return null;
		curStart = prop.valStart;
		scanned = scanObjectProperties(text, curStart);
		if (!scanned) return null;
	}
	return { objStart: curStart, objEnd: scanned.objEnd, props: scanned.props };
}

function getNestedRecord(obj: unknown, path: readonly string[]): Record<string, unknown> | null {
	let cur: unknown = obj;
	for (const seg of path) {
		if (!isRecord(cur)) return null;
		cur = cur[seg];
	}
	return isRecord(cur) ? cur : null;
}

/**
 * Surgically upsert `entryKey` inside a nested JSON/JSONC object at `rootPath` (e.g. `["mcpServers"]`),
 * preserving existing comments, key order, and indentation whenever possible.
 */
export function patchJsoncObjectKey(
	raw: string | null,
	rootPath: readonly string[],
	entryKey: string,
	value: unknown,
): { changed: boolean; content: string } {
	const currentRaw = raw ?? "";
	const normalizedRaw = currentRaw.charCodeAt(0) === 0xfeff ? currentRaw.slice(1) : currentRaw;
	const parsed = normalizedRaw.trim() ? parseJsonc(normalizedRaw) : {};
	if (!isRecord(parsed)) {
		throw new Error(t("目标 JSON/JSONC 顶层必须是对象。", "Target JSON/JSONC top level must be an object."));
	}

	const parentObj = getNestedRecord(parsed, rootPath);
	if (parentObj && Object.prototype.hasOwnProperty.call(parentObj, entryKey) && deepEqualJson(parentObj[entryKey], value)) {
		return { changed: false, content: currentRaw };
	}

	const indent = detectIndent(normalizedRaw);

	// Empty or missing file -> emit clean formatted JSON
	if (!normalizedRaw.trim()) {
		const root: Record<string, unknown> = {};
		let cur = root;
		for (const seg of rootPath) {
			cur[seg] = {};
			cur = cur[seg] as Record<string, unknown>;
		}
		cur[entryKey] = value;
		return { changed: true, content: `${JSON.stringify(root, null, indent)}\n` };
	}

	// Comment-only file -> keep comments and append the created JSON object.
	if (!stripJsoncComments(normalizedRaw).trim()) {
		const root: Record<string, unknown> = {};
		let cur = root;
		for (const seg of rootPath) {
			cur[seg] = {};
			cur = cur[seg] as Record<string, unknown>;
		}
		cur[entryKey] = value;
		const prefix = normalizedRaw.replace(/\s+$/, "");
		return { changed: true, content: `${prefix}\n${JSON.stringify(root, null, indent)}\n` };
	}

	const propIndent = indent.repeat(rootPath.length + 1);
	const formattedVal = indentMultiline(JSON.stringify(value, null, indent), propIndent);

	// Case 1: parent object exists in raw JSONC text -> splice cleanly inside it
	const parentLoc = locateNestedObject(normalizedRaw, rootPath);
	if (parentLoc) {
		const existingProp = parentLoc.props.find(p => p.key === entryKey);
		let next: string;
		if (existingProp) {
			next = `${normalizedRaw.slice(0, existingProp.valStart)}${formattedVal}${normalizedRaw.slice(existingProp.valEnd)}`;
		} else if (parentLoc.props.length === 0) {
			const closeIndent = indent.repeat(rootPath.length);
			const existingInner = normalizedRaw.slice(parentLoc.objStart + 1, parentLoc.objEnd - 1).replace(/\s+$/, "");
			const inner = existingInner
				? `${existingInner}\n${propIndent}${JSON.stringify(entryKey)}: ${formattedVal}\n${closeIndent}`
				: `\n${propIndent}${JSON.stringify(entryKey)}: ${formattedVal}\n${closeIndent}`;
			next = `${normalizedRaw.slice(0, parentLoc.objStart + 1)}${inner}${normalizedRaw.slice(parentLoc.objEnd - 1)}`;
		} else {
			const last = parentLoc.props[parentLoc.props.length - 1]!;
			const insertAt = last.commaAfterEnd ?? last.valEnd;
			const needComma = last.commaAfterEnd === null ? "," : "";
			const insertion = `${needComma}\n${propIndent}${JSON.stringify(entryKey)}: ${formattedVal}`;
			next = `${normalizedRaw.slice(0, insertAt)}${insertion}${normalizedRaw.slice(insertAt)}`;
		}
		parseJsonc(next); // verify valid JSONC
		const content = next.endsWith("\n") ? next : `${next}\n`;
		return { changed: content !== currentRaw, content };
	}

	// Case 2: parent path does not exist yet -> insert top-level missing chain before root `}`
	if (rootPath.length >= 1) {
		const rootLoc = locateNestedObject(normalizedRaw, []);
		if (rootLoc) {
			let nestedVal: unknown = { [entryKey]: value };
			for (let idx = rootPath.length - 1; idx >= 1; idx--) {
				nestedVal = { [rootPath[idx]!]: nestedVal };
			}
			const topKey = rootPath[0]!;
			const topFormatted = indentMultiline(JSON.stringify(nestedVal, null, indent), indent);
			let next: string;
			if (rootLoc.props.length === 0) {
				const existingInner = normalizedRaw.slice(rootLoc.objStart + 1, rootLoc.objEnd - 1).replace(/\s+$/, "");
				const inner = existingInner
					? `${existingInner}\n${indent}${JSON.stringify(topKey)}: ${topFormatted}\n`
					: `\n${indent}${JSON.stringify(topKey)}: ${topFormatted}\n`;
				next = `${normalizedRaw.slice(0, rootLoc.objStart + 1)}${inner}${normalizedRaw.slice(rootLoc.objEnd - 1)}`;
			} else {
				const last = rootLoc.props[rootLoc.props.length - 1]!;
				const insertAt = last.commaAfterEnd ?? last.valEnd;
				const needComma = last.commaAfterEnd === null ? "," : "";
				next = `${normalizedRaw.slice(0, insertAt)}${needComma}\n${indent}${JSON.stringify(topKey)}: ${topFormatted}${normalizedRaw.slice(insertAt)}`;
			}
			parseJsonc(next);
			const content = next.endsWith("\n") ? next : `${next}\n`;
			return { changed: content !== currentRaw, content };
		}
	}

	// Safe fallback: object merge + stringify
	let cur = parsed;
	for (const seg of rootPath) {
		if (!isRecord(cur[seg])) cur[seg] = {};
		cur = cur[seg] as Record<string, unknown>;
	}
	cur[entryKey] = value;
	return { changed: true, content: `${JSON.stringify(parsed, null, indent)}\n` };
}

/**
 * Surgically remove `entryKey` from a nested JSON/JSONC object at `rootPath`, preserving comments.
 */
export function deleteJsoncObjectKey(
	raw: string,
	rootPath: readonly string[],
	entryKey: string,
): { changed: boolean; content: string } {
	if (!raw.trim()) return { changed: false, content: raw };
	const normalizedRaw = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
	const parsed = parseJsonc(normalizedRaw);
	const parentObj = getNestedRecord(parsed, rootPath);
	if (!parentObj || !Object.prototype.hasOwnProperty.call(parentObj, entryKey)) {
		return { changed: false, content: raw };
	}

	const parentLoc = locateNestedObject(normalizedRaw, rootPath);
	if (parentLoc) {
		const idx = parentLoc.props.findIndex(p => p.key === entryKey);
		if (idx >= 0) {
			const prop = parentLoc.props[idx]!;
			let delStart = prop.keyStart;
			let delEnd = prop.commaAfterEnd ?? prop.valEnd;
			// Eat leading whitespace on the property's line
			while (delStart > 0 && (normalizedRaw[delStart - 1] === " " || normalizedRaw[delStart - 1] === "\t")) delStart--;
			if (delStart > 0 && normalizedRaw[delStart - 1] === "\n") delStart--;
			// If deleting the last property and there's a preceding comma, remove the preceding comma too
			if (prop.commaAfterEnd === null && prop.commaBeforeStart !== null) {
				const next = `${normalizedRaw.slice(0, prop.commaBeforeStart)}${normalizedRaw.slice(prop.commaBeforeStart + 1, delStart)}${normalizedRaw.slice(delEnd)}`;
				parseJsonc(next);
				const content = next === normalizedRaw ? raw : next;
				return { changed: true, content };
			}
			const next = `${normalizedRaw.slice(0, delStart)}${normalizedRaw.slice(delEnd)}`;
			parseJsonc(next);
			const content = next === normalizedRaw ? raw : next;
			return { changed: true, content };
		}
	}

	delete parentObj[entryKey];
	return { changed: true, content: `${JSON.stringify(parsed, null, detectIndent(normalizedRaw))}\n` };
}

// ---------------------------------------------------------------------------
// 2. TOML (Zero-Dep, Node+Bun-Safe, Comment-Preserving Section Patcher)

function escapeTomlString(value: string): string {
	return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\r", "\\r").replaceAll("\n", "\\n").replaceAll("\t", "\\t")}"`;
}

function unescapeTomlString(raw: string): string {
	const trimmed = raw.trim();
	if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
		try {
			return JSON.parse(trimmed) as string;
		} catch {
			return trimmed.slice(1, -1);
		}
	}
	if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
		return trimmed.slice(1, -1);
	}
	return trimmed;
}

function stripTomlInlineComment(line: string): string {
	let inDouble = false;
	let inSingle = false;
	for (let i = 0; i < line.length; i++) {
		const ch = line[i]!;
		if (inDouble) {
			if (ch === "\\") i++;
			else if (ch === '"') inDouble = false;
			continue;
		}
		if (inSingle) {
			if (ch === "'") inSingle = false;
			continue;
		}
		if (ch === '"') inDouble = true;
		else if (ch === "'") inSingle = true;
		else if (ch === "#") return line.slice(0, i);
	}
	return line;
}

function tomlValueComplete(value: string): boolean {
	let inDouble = false;
	let inSingle = false;
	let square = 0;
	let curly = 0;
	for (let i = 0; i < value.length; i++) {
		const ch = value[i]!;
		if (inDouble) {
			if (ch === "\\") i++;
			else if (ch === '"') inDouble = false;
			continue;
		}
		if (inSingle) {
			if (ch === "'") inSingle = false;
			continue;
		}
		if (ch === '"') inDouble = true;
		else if (ch === "'") inSingle = true;
		else if (ch === "[") square++;
		else if (ch === "]") square--;
		else if (ch === "{") curly++;
		else if (ch === "}") curly--;
	}
	return !inDouble && !inSingle && square <= 0 && curly <= 0;
}

function splitTomlTopLevel(raw: string): string[] {
	const parts: string[] = [];
	let start = 0;
	let inDouble = false;
	let inSingle = false;
	let square = 0;
	let curly = 0;
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i]!;
		if (inDouble) {
			if (ch === "\\") i++;
			else if (ch === '"') inDouble = false;
			continue;
		}
		if (inSingle) {
			if (ch === "'") inSingle = false;
			continue;
		}
		if (ch === '"') inDouble = true;
		else if (ch === "'") inSingle = true;
		else if (ch === "[") square++;
		else if (ch === "]") square--;
		else if (ch === "{") curly++;
		else if (ch === "}") curly--;
		else if (ch === "," && square === 0 && curly === 0) {
			parts.push(raw.slice(start, i));
			start = i + 1;
		}
	}
	parts.push(raw.slice(start));
	return parts;
}

export function parseTomlStringArray(raw: string): string[] | null {
	const trimmed = raw.trim();
	if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return null;
	const inner = trimmed.slice(1, -1);
	const out: string[] = [];
	for (const piece of splitTomlTopLevel(inner)) {
		const cleaned = stripTomlInlineComment(piece).trim();
		if (!cleaned) continue;
		if (!(cleaned.startsWith('"') || cleaned.startsWith("'"))) return null;
		out.push(unescapeTomlString(cleaned));
	}
	return out;
}

function parseTomlInlineTable(raw: string): Record<string, string> | null {
	const trimmed = raw.trim();
	if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
	const out: Record<string, string> = {};
	for (const piece of splitTomlTopLevel(trimmed.slice(1, -1))) {
		const cleaned = stripTomlInlineComment(piece).trim();
		if (!cleaned) continue;
		const eq = cleaned.indexOf("=");
		if (eq <= 0) continue;
		const key = cleaned.slice(0, eq).trim().replace(/^["']|["']$/g, "");
		const value = cleaned.slice(eq + 1).trim();
		if (!key) continue;
		out[key] = unescapeTomlString(value);
	}
	return out;
}

interface TomlSectionRange {
	header: string;
	startLine: number;
	endLine: number; // exclusive
	kv: Record<string, string>;
}

function scanTomlSections(lines: readonly string[]): TomlSectionRange[] {
	const sections: TomlSectionRange[] = [];
	let current: TomlSectionRange | null = null;

	const commit = (section: TomlSectionRange) => {
		const endLine = section.endLine;
		let i = section.startLine + 1;
		while (i < endLine) {
			const clean = stripTomlInlineComment(lines[i]!).trim();
			if (!clean) {
				i++;
				continue;
			}
			const eq = clean.indexOf("=");
			if (eq <= 0) {
				i++;
				continue;
			}
			const key = clean.slice(0, eq).trim().replace(/^["']|["']$/g, "");
			let value = clean.slice(eq + 1).trim();
			let j = i;
			while (!tomlValueComplete(value) && j + 1 < endLine) {
				j++;
				const cont = stripTomlInlineComment(lines[j]!).trim();
				value = `${value}\n${cont}`;
			}
			section.kv[key] = value;
			i = j + 1;
		}
	};

	for (let i = 0; i < lines.length; i++) {
		const clean = stripTomlInlineComment(lines[i]!).trim();
		const hdr = clean.match(/^\[\[?([^\]]+)\]\]?$/);
		if (hdr) {
			if (current) current.endLine = i;
			current = { header: hdr[1]!.trim(), startLine: i, endLine: lines.length, kv: {} };
			sections.push(current);
		}
	}
	if (current) current.endLine = lines.length;
	for (const section of sections) commit(section);
	return sections;
}

export function readTomlTableSection(raw: string, header: string): Record<string, string> | null {
	if (!raw.trim()) return null;
	const sections = scanTomlSections(raw.split(/\r?\n/));
	const hit = sections.find(s => s.header === header);
	return hit ? hit.kv : null;
}

function tomlKey(key: string): string {
	return /^[A-Za-z0-9_-]+$/.test(key) ? key : escapeTomlString(key);
}

/**
 * Surgically upsert `[mcp_servers.clue]` and `[mcp_servers.clue.env]` in a TOML file
 * while preserving 100% of all other tables, comments, and formatting. Works identically in Bun and Node.
 */
export function patchCodexTomlMcp(
	raw: string,
	desired: { command: string; args: readonly string[]; env: Record<string, string> },
): { changed: boolean; existed: boolean; content: string } {
	const mainSection = readTomlTableSection(raw, "mcp_servers.clue");
	const envSection = readTomlTableSection(raw, "mcp_servers.clue.env");
	const existed = mainSection !== null;

	const existingEnv: Record<string, string> = {};
	if (mainSection?.env) {
		const inlineEnv = parseTomlInlineTable(mainSection.env);
		if (inlineEnv) Object.assign(existingEnv, inlineEnv);
	}
	if (envSection) {
		for (const [k, v] of Object.entries(envSection)) {
			existingEnv[k] = unescapeTomlString(v);
		}
	}
	const mergedEnv: Record<string, string> = { ...existingEnv };
	for (const [k, v] of Object.entries(desired.env)) {
		mergedEnv[k] = v;
	}

	// Idempotency check
	if (mainSection) {
		const curCmd = mainSection.command ? unescapeTomlString(mainSection.command) : "";
		const curArgs = mainSection.args ? parseTomlStringArray(mainSection.args) : null;
		if (
			curCmd === desired.command &&
			curArgs !== null &&
			deepEqualJson(curArgs, desired.args) &&
			deepEqualJson(existingEnv, mergedEnv)
		) {
			return { changed: false, existed: true, content: raw };
		}
	}

	const blockLines: string[] = [
		"[mcp_servers.clue]",
		`command = ${escapeTomlString(desired.command)}`,
		`args = [${desired.args.map(escapeTomlString).join(", ")}]`,
	];
	// Preserve any extra non-standard keys in [mcp_servers.clue] (e.g. startup_timeout_sec)
	if (mainSection) {
		for (const [k, v] of Object.entries(mainSection)) {
			if (k === "command" || k === "args" || k === "env") continue;
			blockLines.push(`${tomlKey(k)} = ${v}`);
		}
	}
	const envKeys = Object.keys(mergedEnv);
	if (envKeys.length > 0) {
		blockLines.push("", "[mcp_servers.clue.env]");
		for (const k of envKeys) {
			blockLines.push(`${tomlKey(k)} = ${escapeTomlString(mergedEnv[k]!)}`);
		}
	}

	const cleaned = deleteTomlTableSections(raw, ["mcp_servers.clue"]).content.trimEnd();
	const next = cleaned ? `${cleaned}\n\n${blockLines.join("\n")}\n` : `${blockLines.join("\n")}\n`;
	return { changed: next !== raw, existed, content: next };
}

export function deleteTomlTableSections(raw: string, headers: readonly string[]): { changed: boolean; content: string } {
	if (!raw.trim()) return { changed: false, content: raw };
	const lines = raw.split(/\r?\n/);
	const sections = scanTomlSections(lines).filter(s => headers.some(h => s.header === h || s.header.startsWith(`${h}.`)));
	if (sections.length === 0) return { changed: false, content: raw };

	const drop = new Set<number>();
	for (const s of sections) {
		// Keep trailing comments and blank lines that precede the next section header.
		const keep = new Set<number>();
		let tail = s.endLine;
		while (tail > s.startLine + 1) {
			const trimmed = lines[tail - 1]!.trim();
			if (trimmed.startsWith("#")) {
				keep.add(tail - 1);
				tail--;
				continue;
			}
			if (!trimmed) {
				tail--;
				continue;
			}
			break;
		}
		for (let i = s.startLine; i < s.endLine; i++) {
			if (!keep.has(i)) drop.add(i);
		}
	}
	const kept = lines.filter((_, idx) => !drop.has(idx));
	const collapsed = kept.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd();
	return { changed: true, content: collapsed ? `${collapsed}\n` : "" };
}

// ---------------------------------------------------------------------------
// 3. YAML (Comment-Safe Detection + Surgical Entry Patcher for Goose/Hermes)

export function stripYamlComments(raw: string): string {
	return raw
		.split(/\r?\n/)
		.map(line => {
			let inSingle = false;
			let inDouble = false;
			for (let i = 0; i < line.length; i++) {
				const ch = line[i]!;
				if (inDouble) {
					if (ch === "\\") i++;
					else if (ch === '"') inDouble = false;
					continue;
				}
				if (inSingle) {
					if (ch === "'") inSingle = false;
					continue;
				}
				if (ch === '"') inDouble = true;
				else if (ch === "'") inSingle = true;
				else if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]!))) return line.slice(0, i);
			}
			return line;
		})
		.join("\n");
}

export function hasYamlUncommentedPattern(raw: string, re: RegExp): boolean {
	return re.test(stripYamlComments(raw));
}

function yamlScalar(v: string): string {
	return JSON.stringify(v);
}

const GOOSE_EXT_HEADER_RE = /^extensions:\s*(?:\{\s*\})?\s*(?:#.*)?$/;
const GOOSE_EXT_FLOW_RE = /^extensions:\s*\{(?!\s*\})/;

function gooseHasFlowStyleExtensions(raw: string): boolean {
	return stripYamlComments(raw)
		.split(/\r?\n/)
		.some(line => GOOSE_EXT_FLOW_RE.test(line.trimEnd()));
}

/**
 * Surgically upsert a `clue:` stdio extension block under `extensions:` in Goose's `config.yaml`,
 * preserving all other extensions and user comments.
 */
export function patchGooseYamlMcp(
	raw: string,
	desired: { command: string; args: readonly string[]; env: Record<string, string> },
): { changed: boolean; content: string } {
	if (gooseHasFlowStyleExtensions(raw)) {
		throw new Error("Unsupported flow-style extensions map in Goose config.yaml");
	}
	const envEntries = Object.entries(desired.env);
	const envLines = envEntries.length > 0
		? ["    envs:", ...envEntries.map(([k, v]) => `      ${k}: ${yamlScalar(v)}`)]
		: ["    envs: {}"];
	const entryLines = [
		"  clue:",
		"    enabled: true",
		"    name: clue",
		"    type: stdio",
		`    cmd: ${yamlScalar(desired.command)}`,
		`    args: [${desired.args.map(yamlScalar).join(", ")}]`,
		...envLines,
		"    timeout: 300",
	];
	const entryBlock = entryLines.join("\n");
	const deleted = deleteGooseYamlMcp(raw);
	const base = deleted.content;

	// If `extensions:` root key exists, insert right under it; otherwise append `extensions:` at EOF
	const lines = base.split(/\r?\n/);
	const extIdx = lines.findIndex(l => GOOSE_EXT_HEADER_RE.test(l));
	let next: string;
	if (extIdx >= 0) {
		if (/\{\s*\}/.test(lines[extIdx]!)) lines[extIdx] = "extensions:";
		lines.splice(extIdx + 1, 0, ...entryLines);
		next = `${lines.join("\n").trimEnd()}\n`;
	} else {
		const trimmed = base.trimEnd();
		next = trimmed ? `${trimmed}\n\nextensions:\n${entryBlock}\n` : `extensions:\n${entryBlock}\n`;
	}
	if (next === raw) return { changed: false, content: raw };
	return { changed: true, content: next };
}

export function deleteGooseYamlMcp(raw: string): { changed: boolean; content: string } {
	if (!raw.trim()) return { changed: false, content: raw };
	const lines = raw.split(/\r?\n/);
	const extIdx = lines.findIndex(l => GOOSE_EXT_HEADER_RE.test(l));
	if (extIdx < 0) return { changed: false, content: raw };

	// Find end of `extensions:` section (next non-empty, non-comment line with indent 0)
	let extEnd = lines.length;
	for (let i = extIdx + 1; i < lines.length; i++) {
		const l = lines[i]!;
		if (l.trim() && !l.trim().startsWith("#") && !/^\s/.test(l)) {
			extEnd = i;
			break;
		}
	}

	// First non-empty, non-comment child line fixes the first-level child indentation.
	let childIndent = -1;
	for (let i = extIdx + 1; i < extEnd; i++) {
		const l = lines[i]!;
		const trimmed = l.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		childIndent = l.match(/^(\s*)/)?.[1]?.length ?? 0;
		break;
	}
	if (childIndent < 0) return { changed: false, content: raw };

	// Match only `clue:` at the exact first-level indent; never nested same-name keys (e.g. other.envs.clue).
	let clueStart = -1;
	for (let i = extIdx + 1; i < extEnd; i++) {
		const m = lines[i]!.match(/^(\s+)clue:\s*(?:#.*)?$/);
		if (m && m[1]!.length === childIndent) {
			clueStart = i;
			break;
		}
	}
	if (clueStart < 0) return { changed: false, content: raw };
	const clueIndent = childIndent;

	const remove = new Set<number>([clueStart]);
	for (let i = clueStart + 1; i < extEnd; i++) {
		const l = lines[i]!;
		const trimmed = l.trim();
		if (!trimmed) {
			remove.add(i);
			continue;
		}
		if (trimmed.startsWith("#")) continue;
		const indent = l.match(/^(\s*)/)?.[1]?.length ?? 0;
		if (indent <= clueIndent) break;
		remove.add(i);
	}

	const kept = lines.filter((_, idx) => !remove.has(idx));
	const out = kept.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd();
	return { changed: true, content: out ? `${out}\n` : "" };
}

// ---------------------------------------------------------------------------
// 4. Managed Markdown Sentinel Blocks (`<!-- clue:begin --> ... <!-- clue:end -->`)

const SENTINEL_BEGIN = "<!-- clue:begin -->";
const SENTINEL_END = "<!-- clue:end -->";

export function patchManagedBlock(raw: string, body: string): { changed: boolean; content: string } {
	const block = `${SENTINEL_BEGIN}\n${body.trim()}\n${SENTINEL_END}`;
	const start = raw.indexOf(SENTINEL_BEGIN);
	const end = raw.indexOf(SENTINEL_END);
	let next: string;
	if (start >= 0 && end > start) {
		next = `${raw.slice(0, start)}${block}${raw.slice(end + SENTINEL_END.length)}`;
	} else {
		const trimmed = raw.trimEnd();
		next = trimmed ? `${trimmed}\n\n${block}\n` : `${block}\n`;
	}
	if (!next.endsWith("\n")) next += "\n";
	return { changed: next !== raw, content: next };
}

export function deleteManagedBlock(raw: string): { changed: boolean; content: string } {
	const start = raw.indexOf(SENTINEL_BEGIN);
	const end = raw.indexOf(SENTINEL_END);
	if (start < 0 || end <= start) return { changed: false, content: raw };
	const before = raw.slice(0, start).trimEnd();
	const after = raw.slice(end + SENTINEL_END.length).trimStart();
	const combined = [before, after].filter(Boolean).join("\n\n");
	return { changed: true, content: combined ? `${combined}\n` : "" };
}
