import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const ADAPTER_TARGETS = ["agy", "claude", "codex", "hermes", "omp", "pi", "opencode"] as const;
export type InstallTarget = (typeof ADAPTER_TARGETS)[number];

export interface HarnessAdapterStatus {
	harness: InstallTarget;
	detected: boolean;
	hookWired: boolean;
	skillWired: boolean;
	mcpWired: boolean | null;
	nativeMemoryDisabled: boolean | null;
	detail: string;
}

export function isClueHook(command: string): boolean {
	return /\bclue(?:\.(?:exe|cmd))?\\?["']?\s+hook\b/i.test(command) || /[/\\]cli\.ts\\?["']?\s+hook\b/i.test(command);
}

export function isClueGuardHook(command: string): boolean {
	return /\bclue(?:\.(?:exe|cmd))?\\?["']?\s+hook\s+guard\b/i.test(command) || /[/\\]cli\.ts\\?["']?\s+hook\s+guard\b/i.test(command);
}

function fileContains(path: string, needle: string): boolean {
	try {
		return existsSync(path) && readFileSync(path, "utf8").includes(needle);
	} catch {
		return false;
	}
}

function fileHasClueHook(path: string): boolean {
	try {
		return isClueHook(readFileSync(path, "utf8"));
	} catch {
		return false;
	}
}

function fileHasClueGuardHook(path: string): boolean {
	try {
		return isClueGuardHook(readFileSync(path, "utf8"));
	} catch {
		return false;
	}
}

export function inspectHarnessAdapters(homeDir = homedir()): HarnessAdapterStatus[] {
	const status = (
		harness: InstallTarget,
		detected: boolean,
		hookWired: boolean,
		skillWired: boolean,
		mcpWired: boolean | null,
		nativeMemoryDisabled: boolean | null,
		staleGuard: boolean,
	): HarnessAdapterStatus => ({
		harness,
		detected,
		hookWired,
		skillWired,
		mcpWired,
		nativeMemoryDisabled,
		detail: !detected
			? "not installed"
			: !hookWired
				? `not wired (run \`clue install ${harness}\`)`
				: [
						"wired",
						skillWired ? "skill OK" : "",
						mcpWired === true ? "mcp OK" : "",
						nativeMemoryDisabled === false ? "warning: native memory is ON" : "",
						staleGuard ? `obsolete guard hook present (re-run \`clue install ${harness}\`)` : "",
					]
						.filter(Boolean)
						.join(" · "),
	});

	const extensionName = "clue-memory";
	const findExtension = (harness: InstallTarget) =>
		["ts", "js"].map(ext => join(homeDir, `.${harness}`, "agent", "extensions", `${extensionName}.${ext}`)).find(existsSync) ?? "";
	const ompExt = findExtension("omp");
	const piExt = findExtension("pi");

	const agyHooks = join(homeDir, ".gemini", "config", "plugins", "clue", "hooks.json");
	const agyMcp = join(homeDir, ".gemini", "config", "plugins", "clue", "mcp_config.json");
	const claudeSettings = join(homeDir, ".claude", "settings.json");
	const claudeJson = join(homeDir, ".claude.json");
	let claudeNativeOff: boolean | null = null;
	try {
		const cfg = JSON.parse(readFileSync(claudeSettings, "utf8")) as Record<string, unknown>;
		if (typeof cfg.autoMemoryEnabled === "boolean") claudeNativeOff = cfg.autoMemoryEnabled === false;
	} catch {
		// missing or unreadable settings
	}
	const codexHooks = join(homeDir, ".codex", "hooks.json");
	const codexToml = join(homeDir, ".codex", "config.toml");
	const hermesCfg = join(homeDir, ".hermes", "config.yaml");
	let hermesNativeOff: boolean | null = null;
	try {
		const raw = readFileSync(hermesCfg, "utf8");
		if (/memory_enabled:\s*false/.test(raw)) hermesNativeOff = true;
		else if (/memory_enabled:\s*true/.test(raw)) hermesNativeOff = false;
	} catch {
		// missing or unreadable settings
	}
	const ocPlugin = join(homeDir, ".config", "opencode", "plugins", `${extensionName}.js`);

	return [
		status(
			"agy",
			existsSync(join(homeDir, ".gemini")),
			fileHasClueHook(agyHooks),
			existsSync(join(homeDir, ".gemini", "config", "plugins", "clue", "skills", "clue", "SKILL.md")),
			fileContains(agyMcp, '"clue"'),
			null,
			fileHasClueGuardHook(agyHooks),
		),
		status(
			"claude",
			existsSync(join(homeDir, ".claude")),
			fileHasClueHook(claudeSettings),
			existsSync(join(homeDir, ".claude", "skills", "clue", "SKILL.md")),
			fileContains(claudeJson, '"clue"'),
			claudeNativeOff,
			fileHasClueGuardHook(claudeSettings),
		),
		status(
			"codex",
			existsSync(join(homeDir, ".codex")),
			fileHasClueHook(codexHooks),
			existsSync(join(homeDir, ".codex", "skills", "clue", "SKILL.md")),
			fileContains(codexToml, "[mcp_servers.clue]"),
			null,
			fileHasClueGuardHook(codexHooks),
		),
		status(
			"hermes",
			existsSync(join(homeDir, ".hermes")),
			fileHasClueHook(hermesCfg),
			existsSync(join(homeDir, ".hermes", "skills", "clue", "SKILL.md")),
			null,
			hermesNativeOff,
			fileHasClueGuardHook(hermesCfg),
		),
		status("omp", existsSync(join(homeDir, ".omp")), Boolean(ompExt), Boolean(ompExt), null, null, false),
		status("pi", existsSync(join(homeDir, ".pi")), Boolean(piExt), Boolean(piExt), null, null, false),
		status(
			"opencode",
			existsSync(join(homeDir, ".config", "opencode")) || existsSync(join(homeDir, ".local", "share", "opencode")),
			existsSync(ocPlugin),
			existsSync(ocPlugin),
			null,
			null,
			false,
		),
	];
}
