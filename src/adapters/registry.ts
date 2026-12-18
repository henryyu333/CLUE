import { existsSync } from "node:fs";
import { join } from "node:path";
import { isSameOrSubPath } from "../core/project.ts";

export const ADAPTER_TARGETS = [
	"agy",
	"claude",
	"codex",
	"hermes",
	"omp",
	"pi",
	"opencode",
	"cursor",
	"windsurf",
	"gemini",
	"qwen",
	"zed",
	"vscode",
	"claude-desktop",
	"goose",
	"cline",
	"roo",
] as const;

export type InstallTarget = (typeof ADAPTER_TARGETS)[number];
export type AdapterTier = "hook" | "extension" | "mcp-only";

export type AdapterMcpKind = "jsonc" | "toml" | "yaml" | "agy-plugin" | "none";
export type AdapterMcpFormat = "standard" | "zed" | "vscode";

export interface AdapterSpec {
	target: InstallTarget;
	tier: AdapterTier;
	mcpKind: AdapterMcpKind;
	mcpFormat?: AdapterMcpFormat;
	mcpRootPath?: readonly string[];
	mcpIncludeType?: boolean;
	/** Primary MCP config path (JSONC/TOML/YAML), or the agy plugin's mcp_config.json. */
	mcpConfigPath?: (homeDir: string, platform: string) => string;
	/** Host-owned skill destinations (not including the shared `~/.agents/skills/clue/SKILL.md`). */
	hostSkillPaths: (homeDir: string, platform: string) => string[];
	detect: (homeDir: string, platform: string) => boolean;
}

function scopedEnvDir(envName: string, homeDir: string, platform: string): string | null {
	const raw = process.env[envName]?.trim();
	if (!raw) return null;
	const caseInsensitive = platform === "win32" || process.platform === "win32";
	return isSameOrSubPath(raw, homeDir, caseInsensitive) ? raw : null;
}

function xdgConfigDir(homeDir: string, platform: string): string {
	if (platform !== "win32") {
		const xdg = scopedEnvDir("XDG_CONFIG_HOME", homeDir, platform);
		if (xdg) return xdg;
	}
	return join(homeDir, ".config");
}

function roamingAppDataDir(homeDir: string): string {
	const appData = scopedEnvDir("APPDATA", homeDir, "win32");
	if (appData) return appData;
	return join(homeDir, "AppData", "Roaming");
}

function zedConfigDir(homeDir: string, platform: string): string {
	if (platform === "win32") return join(roamingAppDataDir(homeDir), "Zed");
	return join(xdgConfigDir(homeDir, platform), "zed");
}

function gooseConfigDir(homeDir: string, platform: string): string {
	if (platform === "win32") return join(roamingAppDataDir(homeDir), "Block", "goose", "config");
	return join(xdgConfigDir(homeDir, platform), "goose");
}

function vscodeUserDir(homeDir: string, platform: string): string {
	if (platform === "win32") return join(roamingAppDataDir(homeDir), "Code", "User");
	if (platform === "darwin") return join(homeDir, "Library", "Application Support", "Code", "User");
	return join(homeDir, ".config", "Code", "User");
}

function claudeDesktopDir(homeDir: string, platform: string): string {
	if (platform === "win32") return join(roamingAppDataDir(homeDir), "Claude");
	if (platform === "darwin") return join(homeDir, "Library", "Application Support", "Claude");
	return join(homeDir, ".config", "Claude");
}

export function isGeminiCliDetected(homeDir: string): boolean {
	const geminiDir = join(homeDir, ".gemini");
	return (
		existsSync(join(geminiDir, "settings.json")) ||
		existsSync(join(geminiDir, "oauth_creds.json")) ||
		existsSync(join(geminiDir, "tmp"))
	);
}

export function genericSkillPath(homeDir: string): string {
	return join(homeDir, ".agents", "skills", "clue", "SKILL.md");
}

export function usesGenericSkill(target: InstallTarget): boolean {
	return target !== "omp" && target !== "pi" && target !== "opencode";
}

const SPECS: { readonly [K in InstallTarget]: AdapterSpec } = {
	agy: {
		target: "agy",
		tier: "hook",
		mcpKind: "agy-plugin",
		mcpFormat: "standard",
		mcpRootPath: ["mcpServers"],
		mcpConfigPath: home => join(home, ".gemini", "config", "plugins", "clue", "mcp_config.json"),
		hostSkillPaths: home => [join(home, ".gemini", "config", "plugins", "clue", "skills", "clue", "SKILL.md")],
		detect: home => {
			const geminiDir = join(home, ".gemini");
			if (existsSync(join(geminiDir, "antigravity")) || existsSync(join(geminiDir, "config", "plugins"))) return true;
			return existsSync(geminiDir) && !isGeminiCliDetected(home);
		},
	},
	claude: {
		target: "claude",
		tier: "hook",
		mcpKind: "jsonc",
		mcpFormat: "standard",
		mcpRootPath: ["mcpServers"],
		mcpIncludeType: true,
		mcpConfigPath: home => join(home, ".claude.json"),
		hostSkillPaths: home => [join(home, ".claude", "skills", "clue", "SKILL.md")],
		detect: home => existsSync(join(home, ".claude")),
	},
	codex: {
		target: "codex",
		tier: "hook",
		mcpKind: "toml",
		mcpRootPath: ["mcp_servers"],
		mcpConfigPath: home => join(home, ".codex", "config.toml"),
		hostSkillPaths: home => [join(home, ".codex", "skills", "clue", "SKILL.md")],
		detect: home => existsSync(join(home, ".codex")),
	},
	hermes: {
		target: "hermes",
		tier: "hook",
		mcpKind: "none",
		hostSkillPaths: home => [join(home, ".hermes", "skills", "clue", "SKILL.md")],
		detect: home => existsSync(join(home, ".hermes")),
	},
	omp: {
		target: "omp",
		tier: "extension",
		mcpKind: "none",
		hostSkillPaths: () => [],
		detect: home => existsSync(join(home, ".omp")),
	},
	pi: {
		target: "pi",
		tier: "extension",
		mcpKind: "none",
		hostSkillPaths: () => [],
		detect: home => existsSync(join(home, ".pi")),
	},
	opencode: {
		target: "opencode",
		tier: "extension",
		mcpKind: "none",
		hostSkillPaths: () => [],
		detect: home => existsSync(join(home, ".config", "opencode")) || existsSync(join(home, ".local", "share", "opencode")),
	},
	cursor: {
		target: "cursor",
		tier: "mcp-only",
		mcpKind: "jsonc",
		mcpFormat: "standard",
		mcpRootPath: ["mcpServers"],
		mcpConfigPath: home => join(home, ".cursor", "mcp.json"),
		hostSkillPaths: home => [join(home, ".cursor", "skills", "clue", "SKILL.md")],
		detect: home => existsSync(join(home, ".cursor")),
	},
	windsurf: {
		target: "windsurf",
		tier: "mcp-only",
		mcpKind: "jsonc",
		mcpFormat: "standard",
		mcpRootPath: ["mcpServers"],
		mcpConfigPath: home => join(home, ".codeium", "windsurf", "mcp_config.json"),
		hostSkillPaths: home => [join(home, ".codeium", "windsurf", "skills", "clue", "SKILL.md")],
		detect: home => existsSync(join(home, ".codeium", "windsurf")),
	},
	gemini: {
		target: "gemini",
		tier: "mcp-only",
		mcpKind: "jsonc",
		mcpFormat: "standard",
		mcpRootPath: ["mcpServers"],
		mcpConfigPath: home => join(home, ".gemini", "settings.json"),
		hostSkillPaths: home => [join(home, ".gemini", "skills", "clue", "SKILL.md")],
		detect: home => isGeminiCliDetected(home),
	},
	qwen: {
		target: "qwen",
		tier: "mcp-only",
		mcpKind: "jsonc",
		mcpFormat: "standard",
		mcpRootPath: ["mcpServers"],
		mcpConfigPath: home => join(home, ".qwen", "settings.json"),
		hostSkillPaths: home => [join(home, ".qwen", "skills", "clue", "SKILL.md")],
		detect: home => existsSync(join(home, ".qwen")),
	},
	zed: {
		target: "zed",
		tier: "mcp-only",
		mcpKind: "jsonc",
		mcpFormat: "zed",
		mcpRootPath: ["context_servers"],
		mcpConfigPath: (home, platform) => join(zedConfigDir(home, platform), "settings.json"),
		hostSkillPaths: () => [],
		detect: (home, platform) => existsSync(zedConfigDir(home, platform)),
	},
	vscode: {
		target: "vscode",
		tier: "mcp-only",
		mcpKind: "jsonc",
		mcpFormat: "vscode",
		mcpRootPath: ["servers"],
		mcpIncludeType: true,
		mcpConfigPath: (home, platform) => join(vscodeUserDir(home, platform), "mcp.json"),
		hostSkillPaths: () => [],
		detect: (home, platform) => existsSync(vscodeUserDir(home, platform)),
	},
	"claude-desktop": {
		target: "claude-desktop",
		tier: "mcp-only",
		mcpKind: "jsonc",
		mcpFormat: "standard",
		mcpRootPath: ["mcpServers"],
		mcpConfigPath: (home, platform) => join(claudeDesktopDir(home, platform), "claude_desktop_config.json"),
		hostSkillPaths: () => [],
		detect: (home, platform) => existsSync(claudeDesktopDir(home, platform)),
	},
	goose: {
		target: "goose",
		tier: "mcp-only",
		mcpKind: "yaml",
		mcpConfigPath: (home, platform) => join(gooseConfigDir(home, platform), "config.yaml"),
		hostSkillPaths: () => [],
		detect: (home, platform) => existsSync(gooseConfigDir(home, platform)),
	},
	cline: {
		target: "cline",
		tier: "mcp-only",
		mcpKind: "jsonc",
		mcpFormat: "standard",
		mcpRootPath: ["mcpServers"],
		mcpConfigPath: (home, platform) =>
			join(vscodeUserDir(home, platform), "globalStorage", "saoudrizwan.claude-dev", "settings", "cline_mcp_settings.json"),
		hostSkillPaths: () => [],
		detect: (home, platform) => existsSync(join(vscodeUserDir(home, platform), "globalStorage", "saoudrizwan.claude-dev")),
	},
	roo: {
		target: "roo",
		tier: "mcp-only",
		mcpKind: "jsonc",
		mcpFormat: "standard",
		mcpRootPath: ["mcpServers"],
		mcpConfigPath: (home, platform) =>
			join(vscodeUserDir(home, platform), "globalStorage", "rooveterinaryinc.roo-cline", "settings", "mcp_settings.json"),
		hostSkillPaths: () => [],
		detect: (home, platform) => existsSync(join(vscodeUserDir(home, platform), "globalStorage", "rooveterinaryinc.roo-cline")),
	},
};

export function getAdapterSpec(target: InstallTarget): AdapterSpec {
	return SPECS[target];
}

export function isInstallTarget(value: string): value is InstallTarget {
	return (ADAPTER_TARGETS as readonly string[]).includes(value);
}

export function adapterExtensionDir(target: "omp" | "pi" | "opencode", homeDir: string): string {
	if (target === "opencode") return join(homeDir, ".config", "opencode", "plugins");
	return join(homeDir, `.${target}`, "agent", "extensions");
}
