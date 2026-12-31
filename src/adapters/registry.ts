import { existsSync } from "node:fs";
import { join } from "node:path";
import { t } from "../core/i18n.ts";
import { isSameOrSubPath } from "../core/project.ts";

export type IntegrationMode = "native" | "mcp" | "mcp-compact" | "cli";

export const INTEGRATION_MODE_DESCRIPTIONS: Record<IntegrationMode, { label: string; summary: string }> = {
	get native() {
		return {
			label: t("原生集成（扩展/Hook + MCP）", "Native integration (extension/hooks + MCP)"),
			summary: t(
				"会话开场自动注入核心记忆与索引，同时挂载工具，体验最完整。",
				"Injects core memories and the index at session start and mounts the tools for the fullest experience.",
			),
		};
	},
	get mcp() {
		return {
			label: t("标准 MCP + 通用技能", "Standard MCP + shared skill"),
			summary: t(
				"写入工具的 MCP 配置并安装通用 Skill，通过 MCP 工具按需读写记忆与召回原话。",
				"Writes the tool's MCP config and installs the shared skill, using MCP tools for on-demand memory reads, writes, and recall.",
			),
		};
	},
	get "mcp-compact"() {
		return {
			label: t("精简 MCP（9 工具）+ 通用技能", "Compact MCP (9 tools) + shared skill"),
			summary: t(
				"只暴露 9 个高频核心 MCP 工具，减少约三分之一上下文占用，适合工具数受限的客户端。",
				"Exposes only the 9 most-used MCP tools, cutting context by about a third for clients with tool limits.",
			),
		};
	},
	get cli() {
		return {
			label: t("纯 CLI + 通用技能（零配置改动）", "CLI only + shared skill (no config changes)"),
			summary: t(
				"只安装通用 Skill，不改动宿主任何配置文件；AI 通过终端命令调用 clue。",
				"Installs only the shared skill without touching host config; the AI calls clue from the terminal.",
			),
		};
	},
};

export function isIntegrationMode(value: string): value is IntegrationMode {
	return value === "native" || value === "mcp" || value === "mcp-compact" || value === "cli";
}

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
	"workbuddy",
	"codebuddy",
	"kimi",
	"minimax",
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
			if (
				existsSync(join(geminiDir, "antigravity")) ||
				existsSync(join(geminiDir, "antigravity-cli")) ||
				existsSync(join(geminiDir, "antigravity-acp")) ||
				existsSync(join(geminiDir, "antigravity-ide")) ||
				existsSync(join(geminiDir, "config", "plugins"))
			) {
				return true;
			}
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
	workbuddy: {
		target: "workbuddy",
		tier: "mcp-only",
		mcpKind: "jsonc",
		mcpFormat: "standard",
		mcpRootPath: ["mcpServers"],
		mcpIncludeType: true,
		mcpConfigPath: home => join(home, ".workbuddy-ai", "mcp.json"),
		hostSkillPaths: () => [],
		detect: home => existsSync(join(home, ".workbuddy-ai")),
	},
	codebuddy: {
		target: "codebuddy",
		tier: "mcp-only",
		mcpKind: "jsonc",
		mcpFormat: "standard",
		mcpRootPath: ["mcpServers"],
		mcpIncludeType: true,
		mcpConfigPath: home => {
			const preferred = join(home, ".codebuddy", ".mcp.json");
			const legacy = join(home, ".codebuddy", "mcp.json");
			return existsSync(preferred) || !existsSync(legacy) ? preferred : legacy;
		},
		hostSkillPaths: () => [],
		detect: home => existsSync(join(home, ".codebuddy")),
	},
	kimi: {
		target: "kimi",
		tier: "mcp-only",
		mcpKind: "jsonc",
		mcpFormat: "standard",
		mcpRootPath: ["mcpServers"],
		mcpConfigPath: (home, platform) => {
			const scopedHome = scopedEnvDir("KIMI_CODE_HOME", home, platform);
			if (scopedHome) return join(scopedHome, "mcp.json");
			const modernDir = join(home, ".kimi-code");
			if (existsSync(modernDir) || !existsSync(join(home, ".kimi"))) return join(modernDir, "mcp.json");
			return join(home, ".kimi", "mcp.json");
		},
		hostSkillPaths: () => [],
		detect: home => existsSync(join(home, ".kimi-code")) || existsSync(join(home, ".kimi")),
	},
	minimax: {
		target: "minimax",
		tier: "mcp-only",
		mcpKind: "jsonc",
		mcpFormat: "standard",
		mcpRootPath: ["mcpServers"],
		mcpConfigPath: (home, platform) => {
			const dataDir = scopedEnvDir("MINIMAX_DATA_DIR", home, platform) ?? join(home, ".minimax");
			return join(dataDir, "mcp.json");
		},
		hostSkillPaths: () => [],
		detect: (home, platform) => {
			const dataDir = scopedEnvDir("MINIMAX_DATA_DIR", home, platform) ?? join(home, ".minimax");
			return existsSync(dataDir);
		},
	},
};

export function getAdapterSpec(target: InstallTarget): AdapterSpec {
	return SPECS[target];
}

export function getSupportedIntegrationModes(spec: AdapterSpec): readonly IntegrationMode[] {
	return spec.mcpKind === "none" ? ["native", "cli"] : ["native", "mcp", "mcp-compact", "cli"];
}

export function getRecommendedIntegrationMode(spec: AdapterSpec): { mode: IntegrationMode; reason: string } {
	if (spec.tier === "mcp-only") {
		return {
			mode: "mcp",
			reason: t(
				"该工具通过 MCP 接入；写入 MCP 配置并安装通用技能即可按需读写记忆与召回原话。",
				"This tool integrates through MCP; write its MCP config and install the shared skill to read and write memories and recall conversations on demand.",
			),
		};
	}
	if (spec.tier === "extension") {
		return {
			mode: "native",
			reason: t(
				"支持原生扩展，可自动注入核心记忆与工具，无需改动其他配置文件。",
				"Supports a native extension that injects core memories and tools automatically without changing other config files.",
			),
		};
	}
	if (spec.mcpKind === "none") {
		return {
			mode: "native",
			reason: t(
				"支持 Hermes 原生 Hook，但需要按提示手动补充 config.yaml；不想改配置时可选择纯 CLI 模式。",
				"Supports Hermes native hooks, but config.yaml must be edited manually as instructed; choose CLI-only mode if you do not want to change config.",
			),
		};
	}
	return {
		mode: "native",
		reason: t(
			"支持原生 Hook，可自动注入核心记忆，并同时接入 MCP 与技能，体验最完整。",
			"Supports native hooks that inject core memories automatically, plus MCP and the shared skill for the fullest experience.",
		),
	};
}

export function isInstallTarget(value: string): value is InstallTarget {
	return (ADAPTER_TARGETS as readonly string[]).includes(value);
}

export function adapterExtensionDir(target: "omp" | "pi" | "opencode", homeDir: string): string {
	if (target === "opencode") return join(homeDir, ".config", "opencode", "plugins");
	return join(homeDir, `.${target}`, "agent", "extensions");
}
