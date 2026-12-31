import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { expandPattern } from "../recall/parsers/custom.ts";
import { t } from "./i18n.ts";
import { redactSecrets } from "./security.ts";

/** Instruction files the supported tools load in every project. */
const GLOBAL_RULE_FILES = [
	".agents/AGENTS.md",
	".claude/CLAUDE.md",
	".codex/AGENTS.override.md",
	".codex/AGENTS.md",
	".config/opencode/AGENTS.md",
	".omp/agent/AGENTS.md",
	".pi/agent/AGENTS.md",
	".gemini/GEMINI.md",
	".qwen/QWEN.md",
	".codeium/windsurf/memories/global_rules.md",
] as const;
const PROJECT_RULE_FILES = ["AGENTS.md", "CLAUDE.md", "GEMINI.md", "QWEN.md"] as const;

/** The model reads these files in full during a review, so a pattern that matches a whole tree must not pass. */
const MAX_RULE_FILES = 40;
const MAX_RULE_BYTES = 256 * 1024;
/** Anything shorter joins its neighbour; on its own it has no words worth comparing. */
const MIN_PASSAGE_CHARS = 12;
const SENTENCE_END = /(?<=[。；！？])|(?<=[.!?;])\s+/;

export interface RuleFile {
	path: string;
	bytes: number;
}

export interface RuleFileList {
	files: RuleFile[];
	/** Configured entries that could not be used, with the reason. */
	problems: string[];
}

export interface RulePassage {
	path: string;
	/** 1-based line of the list item, table row or paragraph the sentence is in. */
	line: number;
	text: string;
}

function git(cwd: string, args: readonly string[]): string {
	try {
		return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
	} catch {
		return "";
	}
}

/** The current checkout first, then the main one: a linked worktree lacks files that Git ignores. */
function projectRoots(cwd: string): string[] {
	const [top, commonDir] = git(cwd, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"]).split("\n");
	if (!top) return [resolve(cwd)];
	return [...new Set([resolve(top), ...(commonDir && /[\\/]\.git$/.test(commonDir) ? [dirname(resolve(commonDir))] : [])])];
}

/** Files holding the user's standing rules: the ones their tools load by default, plus those listed in `ruleFiles`. */
export function listRuleFiles(configured: readonly string[], cwd: string | undefined, homeDir = homedir()): RuleFileList {
	const files: RuleFile[] = [];
	const problems: string[] = [];
	const seen = new Set<string>();
	const roots = cwd ? projectRoots(cwd) : [];

	/** Several tools often link to one shared file; it is listed once, under the path found first. */
	const add = (path: string): void => {
		const real = realpathSync(path);
		if (seen.has(real)) return;
		seen.add(real);
		const { size } = statSync(real);
		if (size === 0) return;
		if (size > MAX_RULE_BYTES) {
			problems.push(
				t(
					`${path}：超过 ${MAX_RULE_BYTES / 1024} KB，没有列入`,
					`${path}: over ${MAX_RULE_BYTES / 1024} KB, not included`,
				),
			);
		} else if (files.length >= MAX_RULE_FILES) {
			problems.push(
				t(
					`${path}：规则文件超过 ${MAX_RULE_FILES} 个，没有列入`,
					`${path}: more than ${MAX_RULE_FILES} rule files, not included`,
				),
			);
		}
		else files.push({ path, bytes: size });
	};

	for (const rel of GLOBAL_RULE_FILES) {
		const path = join(homeDir, rel);
		if (existsSync(path)) add(path);
	}
	for (const name of PROJECT_RULE_FILES) {
		const path = roots.map(root => join(root, name)).find(existsSync);
		if (path) add(path);
	}
	for (const pattern of configured) {
		const anywhere = pattern.startsWith("~") || isAbsolute(pattern);
		// A relative entry names a file that only some projects have, so not finding it is normal.
		const bases = anywhere ? [pattern] : roots.map(root => join(root, pattern));
		const found = bases.map(base => expandPattern(base, homeDir, "markdown-turns")).find(paths => paths.length > 0);
		if (found) found.sort().forEach(add);
		else if (anywhere) problems.push(t(`${pattern}：没有找到`, `${pattern}: not found`));
	}
	return {
		files,
		problems:
			problems.length > 8
				? [...problems.slice(0, 8), t(`另有 ${problems.length - 8} 个没有列入`, `${problems.length - 8} more not included`)]
				: problems,
	};
}

/**
 * Split Markdown into sentences, leaving out headings. A whole paragraph often covers several rules, and matching it
 * as one hides each of them. Code blocks count: rule files keep prompts and templates in them.
 */
export function splitRulePassages(path: string, text: string): RulePassage[] {
	const out: RulePassage[] = [];
	let current: RulePassage | null = null;
	const finish = (): void => {
		if (!current) return;
		const { line, text } = current;
		current = null;
		let sentence = "";
		const first = out.length;
		for (const part of text.split(SENTENCE_END)) {
			sentence += sentence && /[!-~]$/.test(sentence) ? ` ${part}` : part;
			if ([...sentence].length < MIN_PASSAGE_CHARS) continue;
			out.push({ path, line, text: sentence });
			sentence = "";
		}
		if (sentence && out.length > first) out.at(-1)!.text += sentence;
	};
	text.split(/\r?\n/).forEach((raw, i) => {
		const line = raw.trim();
		if (!line || /^(?:```|~~~|#{1,6}\s|---+$|\|[\s:|-]+\|$)/.test(line)) return finish();
		if (current && !/^(?:[-*+]\s|\d+[.)]\s|\||>)/.test(line)) {
			current.text += ` ${line}`;
			return;
		}
		finish();
		current = { path, line: i + 1, text: line };
	});
	finish();
	return out;
}

export function readRulePassages(files: readonly RuleFile[]): RulePassage[] {
	return files.flatMap(f => splitRulePassages(f.path, redactSecrets(readFileSync(f.path, "utf8"))));
}
