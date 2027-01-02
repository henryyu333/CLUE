import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	ADAPTER_TARGETS,
	cleanupSharedSkillIfUnused,
	inspectHarnessAdapters,
	installCliSkillOnly,
	installCustomMcpAdapter,
	installHarnessAdapter,
	isStatusSatisfiedForMode,
	uninstallCliSkillOnly,
	uninstallCustomMcpAdapter,
	uninstallHarnessAdapter,
	type UninstallResult,
} from "../src/adapters/install.ts";
import { inspectAdapterState, readAdapterState } from "../src/adapters/state.ts";
import {
	deleteGooseYamlMcp,
	deleteJsoncObjectKey,
	deleteManagedBlock,
	deleteTomlTableSections,
	hasYamlUncommentedPattern,
	parseJsonc,
	patchCodexTomlMcp,
	patchGooseYamlMcp,
	patchJsoncObjectKey,
	patchManagedBlock,
	readTomlTableSection,
	stripJsoncComments,
	stripYamlComments,
} from "../src/adapters/patchers.ts";
import { getAdapterSpec, getRecommendedIntegrationMode, INTEGRATION_MODE_DESCRIPTIONS, isInstallTarget } from "../src/adapters/registry.ts";
import { detectInvoker, GITIGNORE_LINES, isHarnessInternalDir, loadClueConfig } from "../src/core/index.ts";

const CLI = resolve(import.meta.dir, "..", "src", "cli.ts");

type JsonObject = Record<string, any>;

function tempDir(prefix: string): { root: string; cleanup: () => void } {
	const root = mkdtempSync(join(tmpdir(), prefix));
	return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function readJsonObject(path: string): JsonObject {
	return parseJsonc(readFileSync(path, "utf8")) as JsonObject;
}

function nestedObject(obj: JsonObject, path: readonly string[]): JsonObject {
	let cur: JsonObject = obj;
	for (const seg of path) cur = cur[seg] as JsonObject;
	return cur;
}

function withoutEnv<T>(keys: readonly string[], fn: () => T): T {
	const saved = keys.map(key => [key, process.env[key]] as const);
	for (const key of keys) delete process.env[key];
	try {
		return fn();
	} finally {
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

function runCli(
	args: string[],
	opts: { home: string; memory: string; cwd?: string; extraEnv?: Record<string, string | undefined> },
): { status: number | null; stdout: string; stderr: string } {
	const env: Record<string, string | undefined> = {
		...process.env,
		HOME: opts.home,
		USERPROFILE: opts.home,
		CLUE_HOME: opts.memory,
		CLUE_LANG: "zh",
	};
	delete env.CLUE_ROLE;
	delete env.CLUE_CLEAN;
	delete env.CLUE_MODE;
	delete env.CLUE_HARNESS;
	Object.assign(env, opts.extraEnv ?? {});
	return spawnSync(process.execPath, [CLI, ...args], {
		encoding: "utf8",
		timeout: 30000,
		env,
		cwd: opts.cwd,
	});
}

describe("serving patchers (JSONC / TOML / YAML / managed blocks)", () => {
	test("JSONC patcher preserves comments and trailing commas, creates containers, and deletes cleanly", () => {
		const raw = `{
  // keep top comment
  "theme": "dark",
  "mcpServers": {
    /* keep server comment */
    "other": { "command": "/other" },
  },
}
`;
		const value = { command: "/opt/clue", args: ["mcp"], env: { CLUE_HARNESS: "cursor" } };
		const patched = patchJsoncObjectKey(raw, ["mcpServers"], "clue", value);
		expect(patched.changed).toBe(true);
		expect(patched.content).toContain("// keep top comment");
		expect(patched.content).toContain("/* keep server comment */");
		const parsed = parseJsonc(patched.content) as JsonObject;
		expect(parsed.theme).toBe("dark");
		expect(parsed.mcpServers.other.command).toBe("/other");
		expect(parsed.mcpServers.clue.command).toBe("/opt/clue");
		expect(parsed.mcpServers.clue.args).toEqual(["mcp"]);

		expect(patchJsoncObjectKey(patched.content, ["mcpServers"], "clue", value).changed).toBe(false);
		const updated = patchJsoncObjectKey(patched.content, ["mcpServers"], "clue", { ...value, command: "/new/clue" });
		expect(updated.changed).toBe(true);
		expect(updated.content).toContain("// keep top comment");
		expect((parseJsonc(updated.content) as JsonObject).mcpServers.clue.command).toBe("/new/clue");

		const deleted = deleteJsoncObjectKey(updated.content, ["mcpServers"], "clue");
		expect(deleted.changed).toBe(true);
		expect(deleted.content).toContain("// keep top comment");
		expect(deleted.content).toContain("/* keep server comment */");
		const afterDelete = parseJsonc(deleted.content) as JsonObject;
		expect(afterDelete.mcpServers.clue).toBeUndefined();
		expect(afterDelete.mcpServers.other.command).toBe("/other");
		expect(deleteJsoncObjectKey(deleted.content, ["mcpServers"], "clue").changed).toBe(false);

		const created = patchJsoncObjectKey(null, ["mcpServers"], "clue", value);
		expect(created.changed).toBe(true);
		expect((parseJsonc(created.content) as JsonObject).mcpServers.clue.command).toBe("/opt/clue");

		const missingContainer = patchJsoncObjectKey('{\n  // keep me\n  "other": true\n}\n', ["mcpServers"], "clue", value);
		expect(missingContainer.changed).toBe(true);
		expect(missingContainer.content).toContain("// keep me");
		const withContainer = parseJsonc(missingContainer.content) as JsonObject;
		expect(withContainer.other).toBe(true);
		expect(withContainer.mcpServers.clue.command).toBe("/opt/clue");

		// Removing last property removes the preceding comma too and stays parseable.
		const lastRemoved = deleteJsoncObjectKey(
			'{\n  "mcpServers": {\n    "other": { "command": "/other" },\n    "clue": { "command": "/c" }\n  }\n}\n',
			["mcpServers"],
			"clue",
		);
		expect(lastRemoved.changed).toBe(true);
		const afterLast = parseJsonc(lastRemoved.content) as JsonObject;
		expect(afterLast.mcpServers.clue).toBeUndefined();
		expect(afterLast.mcpServers.other.command).toBe("/other");

		const onlyRemoved = deleteJsoncObjectKey('{"mcpServers":{"clue":{"command":"/c"}}}', ["mcpServers"], "clue");
		expect(onlyRemoved.changed).toBe(true);
		expect((parseJsonc(onlyRemoved.content) as JsonObject).mcpServers.clue).toBeUndefined();

		expect(stripJsoncComments('{"a": "// not a comment", "b": 1, /* x */}')).toContain('"// not a comment"');
		expect((parseJsonc('\uFEFF{"a":1}') as JsonObject).a).toBe(1);
	});

	test("TOML patcher preserves other sections and handles multiline args, inline env, and custom fields", () => {
		const raw = `# top comment
[model]
name = "gpt-5"

[mcp_servers.clue]
command = "/old/clue"
args = [
  "mcp",
  "--old",
]
startup_timeout_sec = 30
env = { CLUE_HARNESS = "codex", CUSTOM_VALUE = "keep" }

# keep other section comment
[mcp_servers.other]
command = "/usr/bin/other"
`;
		const section = readTomlTableSection(raw, "mcp_servers.clue");
		expect(section).not.toBeNull();
		expect(section?.args).toContain("--old");
		expect(section?.env).toContain("CUSTOM_VALUE");

		const desired = {
			command: "/new/clue",
			args: ["mcp"],
			env: { CLUE_HARNESS: "codex", CLUE_BOOT_CHANNEL: "hook", CLUE_HOME: "/tmp/clue" },
		};
		const patched = patchCodexTomlMcp(raw, desired);
		expect(patched.changed).toBe(true);
		expect(patched.existed).toBe(true);
		expect(patched.content).toContain("# top comment");
		expect(patched.content).toContain("# keep other section comment");
		expect(patched.content).not.toContain("env = {");
		const parsed = Bun.TOML.parse(patched.content) as {
			model?: { name?: string };
			mcp_servers?: Record<string, { command?: string; args?: string[]; startup_timeout_sec?: number; env?: Record<string, string> }>;
		};
		expect(parsed.model?.name).toBe("gpt-5");
		expect(parsed.mcp_servers?.clue?.command).toBe("/new/clue");
		expect(parsed.mcp_servers?.clue?.args).toEqual(["mcp"]);
		expect(parsed.mcp_servers?.clue?.startup_timeout_sec).toBe(30);
		expect(parsed.mcp_servers?.clue?.env?.CUSTOM_VALUE).toBe("keep");
		expect(parsed.mcp_servers?.clue?.env?.CLUE_HARNESS).toBe("codex");
		expect(parsed.mcp_servers?.clue?.env?.CLUE_BOOT_CHANNEL).toBe("hook");
		expect(parsed.mcp_servers?.clue?.env?.CLUE_HOME).toBe("/tmp/clue");
		expect(parsed.mcp_servers?.other?.command).toBe("/usr/bin/other");

		const again = patchCodexTomlMcp(patched.content, desired);
		expect(again.changed).toBe(false);
		expect(again.content).toBe(patched.content);

		const deleted = deleteTomlTableSections(patched.content, ["mcp_servers.clue"]);
		expect(deleted.changed).toBe(true);
		expect(deleted.content).toContain("# keep other section comment");
		const parsedDeleted = Bun.TOML.parse(deleted.content) as {
			mcp_servers?: Record<string, { command?: string }>;
		};
		expect(parsedDeleted.mcp_servers?.clue).toBeUndefined();
		expect(parsedDeleted.mcp_servers?.other?.command).toBe("/usr/bin/other");

		const created = patchCodexTomlMcp("", desired);
		expect(created.changed).toBe(true);
		expect(created.existed).toBe(false);
		const parsedCreated = Bun.TOML.parse(created.content) as {
			mcp_servers?: Record<string, { command?: string; env?: Record<string, string> }>;
		};
		expect(parsedCreated.mcp_servers?.clue?.command).toBe("/new/clue");
		expect(parsedCreated.mcp_servers?.clue?.env?.CLUE_HOME).toBe("/tmp/clue");
	});

	test("Goose YAML patcher updates clue block while preserving other extensions and comments", () => {
		const raw = `# goose config
extensions:
  developer:
    enabled: true
    name: developer
  # keep this comment
  other:
    enabled: true

GOOSE_MODEL: gpt-5
`;
		const desired = {
			command: "/opt/clue",
			args: ["mcp"],
			env: { CLUE_HARNESS: "goose", CLUE_BOOT_CHANNEL: "mcp", CLUE_HOME: "/tmp/clue" },
		};
		const patched = patchGooseYamlMcp(raw, desired);
		expect(patched.changed).toBe(true);
		expect(patched.content).toContain("# goose config");
		expect(patched.content).toContain("# keep this comment");
		expect(patched.content).toContain("developer:");
		expect(patched.content).toContain("other:");
		expect(patched.content).toContain("GOOSE_MODEL: gpt-5");
		expect(patched.content).toContain("clue:");
		expect(patched.content).toContain("enabled: true");
		expect(patched.content).toContain("name: clue");
		expect(patched.content).toContain("type: stdio");
		expect(patched.content).toContain('cmd: "/opt/clue"');
		expect(patched.content).toContain('args: ["mcp"]');
		expect(patched.content).toContain('CLUE_HARNESS: "goose"');
		expect(patched.content).toContain('CLUE_BOOT_CHANNEL: "mcp"');
		expect(patched.content).toContain("timeout: 300");

		const again = patchGooseYamlMcp(patched.content, desired);
		expect(again.changed).toBe(false);
		expect(again.content).toBe(patched.content);

		const deleted = deleteGooseYamlMcp(patched.content);
		expect(deleted.changed).toBe(true);
		expect(deleted.content).not.toMatch(/^\s+clue:/m);
		expect(deleted.content).toContain("developer:");
		expect(deleted.content).toContain("other:");
		expect(deleted.content).toContain("# keep this comment");
		expect(deleted.content).toContain("GOOSE_MODEL: gpt-5");

		const fromEmpty = patchGooseYamlMcp("", desired);
		expect(fromEmpty.changed).toBe(true);
		expect(fromEmpty.content).toMatch(/^extensions:\n  clue:/);

		expect(stripYamlComments('command: "clue hook prompt" # trailing\n')).toContain('"clue hook prompt"');
		expect(stripYamlComments("# - command: clue hook prompt\nmemory_enabled: false")).toBe("\nmemory_enabled: false");
		expect(hasYamlUncommentedPattern("# clue hook prompt\n", /\bclue\b/)).toBe(false);
		expect(hasYamlUncommentedPattern("  - command: clue hook prompt\n", /\bclue\b/)).toBe(true);
	});

	test("Goose YAML keeps nested clue keys, writes empty envs as {}, and rejects flow-style extensions", () => {
		const yaml = `extensions:
  other:
    enabled: true
    envs:
      clue:
        secret: keep
    cmd: other
`;
		const desired = { command: "clue", args: ["mcp"], env: {} };

		// Nested other.envs.clue is not a top-level extension and must not be deleted or detected.
		const untouched = deleteGooseYamlMcp(yaml);
		expect(untouched.changed).toBe(false);
		expect(untouched.content).toBe(yaml);

		const patched = patchGooseYamlMcp(yaml, desired);
		expect(patched.changed).toBe(true);
		expect(patched.content).toContain("  clue:\n");
		expect(patched.content).toContain("    envs: {}\n    timeout: 300");
		expect(patched.content).toContain("    envs:\n      clue:\n        secret: keep");

		const removed = deleteGooseYamlMcp(patched.content);
		expect(removed.changed).toBe(true);
		expect(removed.content).not.toMatch(/^  clue:/m);
		expect(removed.content).toContain("    envs:\n      clue:\n        secret: keep");

		expect(() => patchGooseYamlMcp("extensions: { other: { enabled: true, cmd: other } }\n", desired)).toThrow(
			"Unsupported flow-style extensions map in Goose config.yaml",
		);
		const emptyFlow = patchGooseYamlMcp("extensions: {}\n", desired);
		expect(emptyFlow.changed).toBe(true);
		expect(emptyFlow.content).toContain("extensions:\n  clue:");
		expect(emptyFlow.content).not.toContain("extensions: {}");

		withoutEnv(["XDG_CONFIG_HOME", "APPDATA", "LOCALAPPDATA"], () => {
			const { root, cleanup } = tempDir("clue-v2-goose-nested-");
			try {
				const home = join(root, "home");
				mkdirSync(join(home, ".config", "goose"), { recursive: true });
				const cfg = join(home, ".config", "goose", "config.yaml");
				writeFileSync(cfg, yaml);
				let goose = inspectHarnessAdapters(home, "linux").find(s => s.harness === "goose")!;
				expect(goose.mcpWired).toBe(false);

				writeFileSync(cfg, patched.content);
				goose = inspectHarnessAdapters(home, "linux").find(s => s.harness === "goose")!;
				expect(goose.mcpWired).toBe(true);
			} finally {
				cleanup();
			}
		});
	});

	test("managed Markdown sentinel blocks patch and delete idempotently", () => {
		const first = patchManagedBlock("# Header\n", "generated body");
		expect(first.changed).toBe(true);
		expect(first.content).toContain("# Header");
		expect(first.content).toContain("<!-- clue:begin -->\ngenerated body\n<!-- clue:end -->");
		expect(patchManagedBlock(first.content, "generated body").changed).toBe(false);
		const updated = patchManagedBlock(first.content, "second body");
		expect(updated.changed).toBe(true);
		expect(updated.content).not.toContain("generated body");
		expect(updated.content).toContain("second body");
		const removed = deleteManagedBlock(updated.content);
		expect(removed.changed).toBe(true);
		expect(removed.content).toBe("# Header\n");
		expect(deleteManagedBlock(removed.content).changed).toBe(false);
	});
});

describe("21-host registry, detection collision rules, and status inspection", () => {
	test("exposes the full 21-target contract and separates AGY from Gemini CLI", () => {
		expect([...ADAPTER_TARGETS]).toEqual([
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
		]);
		expect(INTEGRATION_MODE_DESCRIPTIONS.native.label).toBe("原生集成（扩展/Hook + MCP）");
		expect(INTEGRATION_MODE_DESCRIPTIONS.mcp.summary).toContain("MCP");
		expect(INTEGRATION_MODE_DESCRIPTIONS["mcp-compact"].label).toContain("9 工具");
		expect(INTEGRATION_MODE_DESCRIPTIONS.cli.summary).toContain("不改动宿主任何配置文件");
		expect(getRecommendedIntegrationMode(getAdapterSpec("cursor")).mode).toBe("mcp");
		expect(getRecommendedIntegrationMode(getAdapterSpec("claude")).mode).toBe("native");
		expect(isInstallTarget("cursor")).toBe(true);
		expect(isInstallTarget("workbuddy")).toBe(true);
		expect(isInstallTarget("minimax")).toBe(true);
		expect(isInstallTarget("nope")).toBe(false);
		expect(getAdapterSpec("cursor").tier).toBe("mcp-only");
		expect(getAdapterSpec("workbuddy").tier).toBe("mcp-only");
		expect(getAdapterSpec("workbuddy").mcpIncludeType).toBe(true);
		expect(getAdapterSpec("codebuddy").mcpIncludeType).toBe(true);

		const { root, cleanup } = tempDir("clue-v2-detect-");
		try {
			const home = join(root, "home");
			mkdirSync(join(home, ".gemini"), { recursive: true });
			let statuses = inspectHarnessAdapters(home, "linux");
			expect(statuses.find(s => s.harness === "agy")?.detected).toBe(true);
			expect(statuses.find(s => s.harness === "gemini")?.detected).toBe(false);
			expect(statuses.filter(s => s.detected).map(s => s.harness)).toEqual(["agy"]);

			writeFileSync(join(home, ".gemini", "settings.json"), "{}\n");
			statuses = inspectHarnessAdapters(home, "linux");
			expect(statuses.find(s => s.harness === "agy")?.detected).toBe(false);
			expect(statuses.find(s => s.harness === "gemini")?.detected).toBe(true);

			rmSync(join(home, ".gemini", "settings.json"));
			writeFileSync(join(home, ".gemini", "oauth_creds.json"), "{}\n");
			statuses = inspectHarnessAdapters(home, "linux");
			expect(statuses.find(s => s.harness === "gemini")?.detected).toBe(true);
			expect(statuses.find(s => s.harness === "agy")?.detected).toBe(false);

			rmSync(join(home, ".gemini", "oauth_creds.json"));
			mkdirSync(join(home, ".gemini", "tmp"), { recursive: true });
			statuses = inspectHarnessAdapters(home, "linux");
			expect(statuses.find(s => s.harness === "gemini")?.detected).toBe(true);
			expect(statuses.find(s => s.harness === "agy")?.detected).toBe(false);

			// AGY-specific markers win even when Gemini CLI markers also exist.
			mkdirSync(join(home, ".gemini", "antigravity"), { recursive: true });
			writeFileSync(join(home, ".gemini", "settings.json"), "{}\n");
			statuses = inspectHarnessAdapters(home, "linux");
			expect(statuses.find(s => s.harness === "agy")?.detected).toBe(true);
			expect(statuses.find(s => s.harness === "gemini")?.detected).toBe(true);

			rmSync(join(home, ".gemini", "antigravity"), { recursive: true, force: true });
			mkdirSync(join(home, ".gemini", "config", "plugins"), { recursive: true });
			statuses = inspectHarnessAdapters(home, "linux");
			expect(statuses.find(s => s.harness === "agy")?.detected).toBe(true);
		} finally {
			cleanup();
		}
	});

	test("status uses exact JSON keys, ignores YAML comments, and reports structured warnings", () => {
		const { root, cleanup } = tempDir("clue-v2-status-");
		try {
			const home = join(root, "home");
			mkdirSync(join(home, ".claude"), { recursive: true });
			mkdirSync(join(home, ".hermes"), { recursive: true });
			mkdirSync(join(home, ".cursor"), { recursive: true });

			writeFileSync(join(home, ".claude", "settings.json"), "{}\n");
			// `"clue"` appears as a value/other top-level key, but not inside mcpServers.
			writeFileSync(
				join(home, ".claude.json"),
				JSON.stringify({
					mcpServers: { other: { command: "/other", env: { NOTE: "clue" } } },
					clue: { misplaced: true },
				}),
			);
			let statuses = inspectHarnessAdapters(home, "linux");
			let claude = statuses.find(s => s.harness === "claude")!;
			expect(claude.mcpWired).toBe(false);
			expect(claude.hookWired).toBe(false);
			expect(claude.wired).toBe(false);
			expect(claude.tier).toBe("hook");

			writeFileSync(
				join(home, ".claude.json"),
				'{\n  // comment\n  "mcpServers": { "clue": { "command": "/clue" } }\n}\n',
			);
			statuses = inspectHarnessAdapters(home, "linux");
			claude = statuses.find(s => s.harness === "claude")!;
			expect(claude.mcpWired).toBe(true);
			expect(claude.wired).toBe(false);

			writeFileSync(
				join(home, ".claude", "settings.json"),
				JSON.stringify({
					autoMemoryEnabled: true,
					hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "clue hook guard --harness claude" }] }] },
				}),
			);
			statuses = inspectHarnessAdapters(home, "linux");
			claude = statuses.find(s => s.harness === "claude")!;
			expect(claude.hookWired).toBe(true);
			expect(claude.nativeMemoryDisabled).toBe(false);
			expect(claude.warnings).toContain("stale-guard-hook");
			expect(claude.warnings).toContain("native-memory-on");
			expect(claude.wired).toBe(true);

			writeFileSync(
				join(home, ".hermes", "config.yaml"),
				`# - command: "clue hook prompt --harness hermes"\nmemory_enabled: false\n`,
			);
			statuses = inspectHarnessAdapters(home, "linux");
			let hermes = statuses.find(s => s.harness === "hermes")!;
			expect(hermes.hookWired).toBe(false);
			expect(hermes.skillWired).toBe(false);
			expect(hermes.wired).toBe(false);
			expect(hermes.nativeMemoryDisabled).toBe(true);

			writeFileSync(
				join(home, ".hermes", "config.yaml"),
				`memory_enabled: true\nhooks:\n  pre_llm_call:\n    - command: "clue hook prompt --harness hermes"\n`,
			);
			statuses = inspectHarnessAdapters(home, "linux");
			hermes = statuses.find(s => s.harness === "hermes")!;
			expect(hermes.hookWired).toBe(true);
			expect(hermes.nativeMemoryDisabled).toBe(false);
			expect(hermes.warnings).toContain("native-memory-on");
			expect(hermes.wired).toBe(true);

			writeFileSync(join(home, ".cursor", "mcp.json"), '{\n  // cursor comment\n  "mcpServers": {}\n}\n');
			statuses = inspectHarnessAdapters(home, "linux");
			let cursor = statuses.find(s => s.harness === "cursor")!;
			expect(cursor.tier).toBe("mcp-only");
			expect(cursor.hookWired).toBeNull();
			expect(cursor.mcpWired).toBe(false);
			expect(cursor.wired).toBe(false);

			writeFileSync(
				join(home, ".cursor", "mcp.json"),
				'{\n  // cursor comment\n  "mcpServers": { "clue": { "command": "/clue" } }\n}\n',
			);
			statuses = inspectHarnessAdapters(home, "linux");
			cursor = statuses.find(s => s.harness === "cursor")!;
			expect(cursor.mcpWired).toBe(true);
			expect(cursor.wired).toBe(true);
		} finally {
			cleanup();
		}
	});

	test("resolves cross-platform adapter paths and detects mcp-only hosts on Windows and Linux layouts", () => {
		withoutEnv(["XDG_CONFIG_HOME", "APPDATA", "LOCALAPPDATA"], () => {
			const { root, cleanup } = tempDir("clue-v2-paths-");
			try {
				const winHome = join(root, "win-home");
				const appData = join(winHome, "AppData", "Roaming");
				for (const dir of [
					join(appData, "Code", "User"),
					join(appData, "Code", "User", "globalStorage", "saoudrizwan.claude-dev"),
					join(appData, "Code", "User", "globalStorage", "rooveterinaryinc.roo-cline"),
					join(appData, "Zed"),
					join(appData, "Claude"),
					join(appData, "Block", "goose", "config"),
				]) {
					mkdirSync(dir, { recursive: true });
				}
				const winStatuses = inspectHarnessAdapters(winHome, "win32");
				const detectedWin = winStatuses.filter(s => s.detected).map(s => s.harness);
				expect(detectedWin).toEqual(["zed", "vscode", "claude-desktop", "goose", "cline", "roo"]);
				expect(getAdapterSpec("zed").mcpConfigPath?.(winHome, "win32")).toBe(join(appData, "Zed", "settings.json"));
				expect(getAdapterSpec("vscode").mcpConfigPath?.(winHome, "win32")).toBe(join(appData, "Code", "User", "mcp.json"));
				expect(getAdapterSpec("claude-desktop").mcpConfigPath?.(winHome, "win32")).toBe(
					join(appData, "Claude", "claude_desktop_config.json"),
				);
				expect(getAdapterSpec("goose").mcpConfigPath?.(winHome, "win32")).toBe(join(appData, "Block", "goose", "config", "config.yaml"));
				expect(getAdapterSpec("cline").mcpConfigPath?.(winHome, "win32")).toBe(
					join(appData, "Code", "User", "globalStorage", "saoudrizwan.claude-dev", "settings", "cline_mcp_settings.json"),
				);
				expect(getAdapterSpec("roo").mcpConfigPath?.(winHome, "win32")).toBe(
					join(appData, "Code", "User", "globalStorage", "rooveterinaryinc.roo-cline", "settings", "mcp_settings.json"),
				);

				process.env.APPDATA = join(winHome, "CustomAppData");
				expect(getAdapterSpec("zed").mcpConfigPath?.(winHome, "win32")).toBe(join(winHome, "CustomAppData", "Zed", "settings.json"));
				process.env.APPDATA = join(root, "outside-appdata");
				expect(getAdapterSpec("zed").mcpConfigPath?.(winHome, "win32")).toBe(join(appData, "Zed", "settings.json"));
				delete process.env.APPDATA;

				const linuxHome = join(root, "linux-home");
				for (const dir of [
					join(linuxHome, ".config", "zed"),
					join(linuxHome, ".config", "goose"),
					join(linuxHome, ".config", "Code", "User"),
					join(linuxHome, ".config", "Code", "User", "globalStorage", "saoudrizwan.claude-dev"),
					join(linuxHome, ".config", "Code", "User", "globalStorage", "rooveterinaryinc.roo-cline"),
					join(linuxHome, ".config", "Claude"),
					join(linuxHome, ".cursor"),
					join(linuxHome, ".codeium", "windsurf"),
					join(linuxHome, ".qwen"),
					join(linuxHome, ".gemini"),
				]) {
					mkdirSync(dir, { recursive: true });
				}
				writeFileSync(join(linuxHome, ".gemini", "settings.json"), "{}\n");
				const linuxStatuses = inspectHarnessAdapters(linuxHome, "linux");
				expect(linuxStatuses.filter(s => s.detected).map(s => s.harness)).toEqual([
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
				]);

				process.env.XDG_CONFIG_HOME = join(linuxHome, ".xdg");
				expect(getAdapterSpec("zed").mcpConfigPath?.(linuxHome, "linux")).toBe(join(linuxHome, ".xdg", "zed", "settings.json"));
				expect(getAdapterSpec("goose").mcpConfigPath?.(linuxHome, "linux")).toBe(join(linuxHome, ".xdg", "goose", "config.yaml"));
				process.env.XDG_CONFIG_HOME = join(root, "outside-xdg");
				expect(getAdapterSpec("zed").mcpConfigPath?.(linuxHome, "linux")).toBe(join(linuxHome, ".config", "zed", "settings.json"));
			} finally {
				cleanup();
			}
		});
	});
});

describe("multi-host install and symmetric uninstall", () => {
	test("installs all 17 hosts with comments preserved, env channels, skills, and idempotent re-runs", () => {
		withoutEnv(["XDG_CONFIG_HOME", "APPDATA", "LOCALAPPDATA"], () => {
			const { root, cleanup } = tempDir("clue-v2-install-");
			try {
				const home = join(root, "home");
				const clueHome = join(root, "memory");
				mkdirSync(join(home, ".cursor"), { recursive: true });
				mkdirSync(join(home, ".claude"), { recursive: true });
				mkdirSync(join(home, ".codex"), { recursive: true });
				mkdirSync(join(home, ".config", "zed"), { recursive: true });
				mkdirSync(join(home, ".config", "goose"), { recursive: true });
				mkdirSync(join(home, ".config", "Code", "User"), { recursive: true });
				mkdirSync(join(home, ".qwen"), { recursive: true });
				writeFileSync(
					join(home, ".cursor", "mcp.json"),
					'{\n  // cursor comment\n  "mcpServers": { "other": { "command": "/other", "args": [] } }\n}\n',
				);
				writeFileSync(
					join(home, ".claude.json"),
					'{\n  // claude comment\n  "mcpServers": { "other": { "command": "/other" } }\n}\n',
				);
				writeFileSync(
					join(home, ".codex", "config.toml"),
					'# codex comment\n[model]\nname = "gpt-5"\n\n[mcp_servers.other]\ncommand = "/other"\n',
				);
				writeFileSync(
					join(home, ".config", "zed", "settings.json"),
					'{\n  // zed comment\n  "context_servers": { "other": { "source": "custom", "command": "/other" } }\n}\n',
				);
				writeFileSync(join(home, ".config", "goose", "config.yaml"), "# goose comment\nextensions:\n  other:\n    enabled: true\n");
				writeFileSync(
					join(home, ".config", "Code", "User", "mcp.json"),
					'{\n  // vscode comment\n  "servers": { "other": { "type": "stdio", "command": "/other" } }\n}\n',
				);
				writeFileSync(join(home, ".qwen", "settings.json"), '{\n  // qwen comment\n  "mcpServers": {}\n}\n');

				for (const target of ADAPTER_TARGETS) {
					const res = installHarnessAdapter({
						target,
						homeDir: home,
						clueHome,
						clueBin: "/opt/bin/clue",
						platform: "linux",
					});
					expect(res.ok).toBe(true);
					if (target === "hermes") {
						expect(res.manualRequired).toBe(true);
						expect(res.notes.join("\n")).toContain("config.yaml");
					}
				}

				const jsonTargets = [
					"claude",
					"cursor",
					"windsurf",
					"gemini",
					"qwen",
					"zed",
					"vscode",
					"claude-desktop",
					"cline",
					"roo",
				] as const;
				for (const target of jsonTargets) {
					const spec = getAdapterSpec(target);
					const configPath = spec.mcpConfigPath?.(home, "linux") ?? "";
					expect(existsSync(configPath)).toBe(true);
					const raw = readFileSync(configPath, "utf8");
					const cfg = readJsonObject(configPath);
					const rootKey = spec.mcpRootPath?.[0] ?? "mcpServers";
					const clue = nestedObject(cfg, [rootKey, "clue"]);
					expect(clue.command).toBe("/opt/bin/clue");
					expect(clue.args).toEqual(["mcp"]);
					expect(clue.env.CLUE_HARNESS).toBe(target);
					expect(clue.env.CLUE_BOOT_CHANNEL).toBe(spec.tier === "hook" ? "hook" : "mcp");
					expect(clue.env.CLUE_HOME).toBe(clueHome);
					if (target === "claude" || target === "vscode") expect(clue.type).toBe("stdio");
					if (target === "zed") expect(clue.source).toBe("custom");
					if (target === "cursor") {
						expect(raw).toContain("// cursor comment");
						expect(nestedObject(cfg, [rootKey, "other"]).command).toBe("/other");
					}
					if (target === "claude") {
						expect(raw).toContain("// claude comment");
						expect(nestedObject(cfg, [rootKey, "other"]).command).toBe("/other");
					}
					if (target === "zed") {
						expect(raw).toContain("// zed comment");
						expect(nestedObject(cfg, [rootKey, "other"]).command).toBe("/other");
					}
					if (target === "vscode") {
						expect(raw).toContain("// vscode comment");
						expect(nestedObject(cfg, [rootKey, "other"]).command).toBe("/other");
					}
					if (target === "qwen") expect(raw).toContain("// qwen comment");
				}

				const agyMcp = readJsonObject(join(home, ".gemini", "config", "plugins", "clue", "mcp_config.json"));
				expect(agyMcp.mcpServers.clue.env.CLUE_HARNESS).toBe("agy");
				expect(agyMcp.mcpServers.clue.env.CLUE_BOOT_CHANNEL).toBe("hook");

				const claudeMcp = readJsonObject(join(home, ".claude.json"));
				expect(claudeMcp.mcpServers.clue.env.CLUE_BOOT_CHANNEL).toBe("hook");

				const codexToml = readFileSync(join(home, ".codex", "config.toml"), "utf8");
				expect(codexToml).toContain("# codex comment");
				expect(codexToml).toContain("CLUE_BOOT_CHANNEL = \"hook\"");
				expect(codexToml).toContain("CLUE_HARNESS = \"codex\"");
				expect(codexToml).toContain('command = "/opt/bin/clue"');
				const codexParsed = Bun.TOML.parse(codexToml) as {
					mcp_servers?: Record<string, { command?: string; env?: Record<string, string> }>;
				};
				expect(codexParsed.mcp_servers?.clue?.command).toBe("/opt/bin/clue");
				expect(codexParsed.mcp_servers?.clue?.env?.CLUE_BOOT_CHANNEL).toBe("hook");
				expect(codexParsed.mcp_servers?.other?.command).toBe("/other");

				const gooseYaml = readFileSync(join(home, ".config", "goose", "config.yaml"), "utf8");
				expect(gooseYaml).toContain("# goose comment");
				expect(gooseYaml).toContain("other:");
				expect(gooseYaml).toContain("timeout: 300");
				expect(gooseYaml).toContain('CLUE_HARNESS: "goose"');
				expect(gooseYaml).toContain('CLUE_BOOT_CHANNEL: "mcp"');
				expect(gooseYaml).toContain(`CLUE_HOME: ${JSON.stringify(clueHome)}`);

				const genericSkill = join(home, ".agents", "skills", "clue", "SKILL.md");
				expect(existsSync(genericSkill)).toBe(true);
				for (const target of ["agy", "claude", "codex", "hermes", "cursor", "windsurf", "gemini", "qwen"] as const) {
					const skillPath = getAdapterSpec(target).hostSkillPaths(home, "linux")[0] ?? "";
					expect(skillPath).not.toBe("");
					expect(existsSync(skillPath)).toBe(true);
				}
				expect(existsSync(join(home, ".omp", "agent", "extensions", "clue-memory.ts"))).toBe(true);
				expect(existsSync(join(home, ".pi", "agent", "extensions", "clue-memory.ts"))).toBe(true);
				expect(existsSync(join(home, ".config", "opencode", "plugins", "clue-memory.js"))).toBe(true);

				// Never auto-writes memory files or AGENTS/CLAUDE files into user project/home.
				for (const name of ["AGENTS.md", "CLAUDE.md", "CORE.md"]) {
					expect(existsSync(join(home, name))).toBe(false);
					expect(existsSync(join(root, name))).toBe(false);
				}

				for (const target of jsonTargets) {
					const res = installHarnessAdapter({
						target,
						homeDir: home,
						clueHome,
						clueBin: "/opt/bin/clue",
						platform: "linux",
					});
					expect(res.ok).toBe(true);
					expect(res.changes.some(change => change.startsWith("backup "))).toBe(false);
					expect(res.changes.some(change => change.includes("clue MCP"))).toBe(false);
				}
				for (const target of ["goose", "codex"] as const) {
					const res = installHarnessAdapter({
						target,
						homeDir: home,
						clueHome,
						clueBin: "/opt/bin/clue",
						platform: "linux",
					});
					expect(res.ok).toBe(true);
					expect(res.changes.some(change => change.startsWith("backup "))).toBe(false);
					expect(res.changes.some(change => change.includes("clue MCP"))).toBe(false);
				}
			} finally {
				cleanup();
			}
		});
	});

	test("uninstall surgically removes clue artifacts, keeps user hooks/config/comments, and skips hand-written files or symlink skills", () => {
		withoutEnv(["XDG_CONFIG_HOME", "APPDATA", "LOCALAPPDATA"], () => {
			const { root, cleanup } = tempDir("clue-v2-uninstall-");
			try {
				const home = join(root, "home");
				const clueHome = join(root, "memory");
				mkdirSync(join(home, ".claude"), { recursive: true });
				mkdirSync(join(home, ".codex"), { recursive: true });
				mkdirSync(join(home, ".cursor"), { recursive: true });
				mkdirSync(join(home, ".config", "zed"), { recursive: true });
				mkdirSync(join(home, ".config", "goose"), { recursive: true });
				mkdirSync(join(home, ".config", "Code", "User"), { recursive: true });

				writeFileSync(
					join(home, ".claude", "settings.json"),
					JSON.stringify({
						hooks: { Stop: [{ hooks: [{ type: "command", command: "echo user-stop" }] }] },
					}),
				);
				writeFileSync(
					join(home, ".claude.json"),
					'{\n  // claude comment\n  "mcpServers": { "other": { "command": "/other" } }\n}\n',
				);
				writeFileSync(
					join(home, ".codex", "hooks.json"),
					JSON.stringify({
						hooks: {
							Stop: [{ hooks: [{ type: "command", command: "echo codex-user" }] }],
						},
					}),
				);
				writeFileSync(
					join(home, ".codex", "config.toml"),
					'# keep codex comment\n[model]\nname = "gpt-5"\n\n[mcp_servers.other]\ncommand = "/other"\n',
				);
				writeFileSync(
					join(home, ".cursor", "mcp.json"),
					'{\n  // cursor comment\n  "mcpServers": { "other": { "command": "/other" } }\n}\n',
				);
				writeFileSync(
					join(home, ".config", "zed", "settings.json"),
					'{\n  // zed comment\n  "context_servers": { "other": { "source": "custom", "command": "/other" } }\n}\n',
				);
				writeFileSync(join(home, ".config", "goose", "config.yaml"), "# goose comment\nextensions:\n  other:\n    enabled: true\n");
				writeFileSync(
					join(home, ".config", "Code", "User", "mcp.json"),
					'{\n  // vscode comment\n  "servers": { "other": { "type": "stdio", "command": "/other" } }\n}\n',
				);

				// Symlinked host skill must never be overwritten or deleted.
				const externalSkill = join(root, "external-skill.md");
				writeFileSync(externalSkill, "managed by user\n");
				mkdirSync(join(home, ".cursor", "skills", "clue"), { recursive: true });
				const cursorSkillLink = join(home, ".cursor", "skills", "clue", "SKILL.md");
				symlinkSync(externalSkill, cursorSkillLink);

				for (const target of ADAPTER_TARGETS) {
					installHarnessAdapter({ target, homeDir: home, clueHome, clueBin: "/opt/bin/clue", platform: "linux" });
				}
				const ompExtDir = join(home, ".omp", "agent", "extensions");
				writeFileSync(join(ompExtDir, "custom-clue.ts"), "// hand written\nimport { buildBootSnapshot } from 'user';\n");
				expect(lstatSync(cursorSkillLink).isSymbolicLink()).toBe(true);

				// Dry run leaves files untouched.
				const cursorPath = join(home, ".cursor", "mcp.json");
				const cursorBefore = readFileSync(cursorPath, "utf8");
				const dry = uninstallHarnessAdapter({ target: "cursor", homeDir: home, platform: "linux", dryRun: true });
				expect(dry.ok).toBe(true);
				expect(dry.changes.length).toBeGreaterThan(0);
				expect(readFileSync(cursorPath, "utf8")).toBe(cursorBefore);

				const results = new Map<string, UninstallResult>();
				for (const target of ADAPTER_TARGETS) {
					const res = uninstallHarnessAdapter({ target, homeDir: home, platform: "linux" });
					expect(res.ok).toBe(true);
					results.set(target, res);
				}

				const claudeSettings = readJsonObject(join(home, ".claude", "settings.json"));
				expect(claudeSettings.hooks.Stop[0].hooks[0].command).toBe("echo user-stop");
				expect(JSON.stringify(claudeSettings)).not.toContain("clue hook");

				const claudeMcpRaw = readFileSync(join(home, ".claude.json"), "utf8");
				expect(claudeMcpRaw).toContain("// claude comment");
				const claudeMcp = parseJsonc(claudeMcpRaw) as JsonObject;
				expect(claudeMcp.mcpServers.clue).toBeUndefined();
				expect(claudeMcp.mcpServers.other.command).toBe("/other");

				const codexHooks = readJsonObject(join(home, ".codex", "hooks.json"));
				expect(codexHooks.hooks.Stop[0].hooks[0].command).toBe("echo codex-user");
				expect(JSON.stringify(codexHooks)).not.toContain("clue hook");
				const codexToml = readFileSync(join(home, ".codex", "config.toml"), "utf8");
				expect(codexToml).toContain("# keep codex comment");
				const codexParsed = Bun.TOML.parse(codexToml) as {
					model?: { name?: string };
					mcp_servers?: Record<string, { command?: string }>;
				};
				expect(codexParsed.model?.name).toBe("gpt-5");
				expect(codexParsed.mcp_servers?.clue).toBeUndefined();
				expect(codexParsed.mcp_servers?.other?.command).toBe("/other");

				const cursorRaw = readFileSync(cursorPath, "utf8");
				expect(cursorRaw).toContain("// cursor comment");
				const cursorCfg = parseJsonc(cursorRaw) as JsonObject;
				expect(cursorCfg.mcpServers.clue).toBeUndefined();
				expect(cursorCfg.mcpServers.other.command).toBe("/other");
				expect(lstatSync(cursorSkillLink).isSymbolicLink()).toBe(true);
				expect(readFileSync(externalSkill, "utf8")).toBe("managed by user\n");
				expect(results.get("cursor")?.notes.join("\n")).toContain("symlink");

				const zedRaw = readFileSync(join(home, ".config", "zed", "settings.json"), "utf8");
				expect(zedRaw).toContain("// zed comment");
				const zedCfg = parseJsonc(zedRaw) as JsonObject;
				expect(zedCfg.context_servers.clue).toBeUndefined();
				expect(zedCfg.context_servers.other.command).toBe("/other");

				const vscodeRaw = readFileSync(join(home, ".config", "Code", "User", "mcp.json"), "utf8");
				expect(vscodeRaw).toContain("// vscode comment");
				const vscodeCfg = parseJsonc(vscodeRaw) as JsonObject;
				expect(vscodeCfg.servers.clue).toBeUndefined();
				expect(vscodeCfg.servers.other.command).toBe("/other");

				const gooseRaw = readFileSync(join(home, ".config", "goose", "config.yaml"), "utf8");
				expect(gooseRaw).toContain("# goose comment");
				expect(gooseRaw).toContain("other:");
				expect(gooseRaw).not.toMatch(/^\s+clue:/m);

				expect(existsSync(join(home, ".gemini", "config", "plugins", "clue"))).toBe(false);
				for (const target of ["gemini", "windsurf", "qwen", "zed", "vscode", "claude-desktop", "goose", "cline", "roo"] as const) {
					const configPath = getAdapterSpec(target).mcpConfigPath?.(home, "linux") ?? "";
					if (!existsSync(configPath)) continue;
					const raw = readFileSync(configPath, "utf8");
					if (target === "goose") expect(raw).not.toMatch(/^\s+clue:/m);
					else {
						const cfg = parseJsonc(raw) as JsonObject;
						const rootKey = getAdapterSpec(target).mcpRootPath?.[0] ?? "mcpServers";
						expect(cfg[rootKey]?.clue).toBeUndefined();
					}
				}

				expect(existsSync(join(home, ".hermes", "skills", "clue", "SKILL.md"))).toBe(false);
				expect(results.get("hermes")?.notes.join("\n")).toContain("config.yaml");

				// Generated OMP/pi/opencode files are removed; unrelated hand-written files survive.
				expect(existsSync(join(ompExtDir, "clue-memory.ts"))).toBe(false);
				expect(existsSync(join(ompExtDir, "custom-clue.ts"))).toBe(true);
				expect(existsSync(join(home, ".pi", "agent", "extensions", "clue-memory.ts"))).toBe(false);
				expect(existsSync(join(home, ".config", "opencode", "plugins", "clue-memory.js"))).toBe(false);

				// Shared generic skill goes away once no harness remains wired.
				expect(existsSync(join(home, ".agents", "skills", "clue", "SKILL.md"))).toBe(false);

				// A hand-written file with the generated filename must never be deleted.
				const guard = tempDir("clue-v2-uninstall-guard-");
				try {
					const guardHome = join(guard.root, "home");
					const guardDir = join(guardHome, ".omp", "agent", "extensions");
					mkdirSync(guardDir, { recursive: true });
					const handWritten = join(guardDir, "clue-memory.ts");
					writeFileSync(handWritten, "// hand written\n");
					const resGuard = uninstallHarnessAdapter({ target: "omp", homeDir: guardHome, platform: "linux" });
					expect(resGuard.ok).toBe(true);
					expect(resGuard.changes.length).toBe(0);
					expect(resGuard.notes.join("\n")).toContain("unmanaged");
					expect(existsSync(handWritten)).toBe(true);
				} finally {
					guard.cleanup();
				}
			} finally {
				cleanup();
			}
		});
	});

	test("install and uninstall never write or delete through a symlinked skill ancestor directory", () => {
		withoutEnv(["XDG_CONFIG_HOME", "APPDATA", "LOCALAPPDATA"], () => {
			const { root, cleanup } = tempDir("clue-v2-skill-symlink-");
			try {
				const home = join(root, "home");
				const external = join(root, "external");
				mkdirSync(join(external, "clue"), { recursive: true });
				writeFileSync(join(external, "clue", "SKILL.md"), "USER MANAGED SKILL\n");
				mkdirSync(join(home, ".agents"), { recursive: true });
				const link = join(home, ".agents", "skills");
				symlinkSync(external, link);

				const install = installHarnessAdapter({
					target: "zed",
					homeDir: home,
					clueHome: join(root, "memory"),
					clueBin: "/opt/bin/clue",
					platform: "linux",
				});
				expect(install.ok).toBe(true);
				expect(install.changes.join("\n")).toContain(`skip skill (symlinked, managed by you): ${link}`);
				expect(readFileSync(join(external, "clue", "SKILL.md"), "utf8")).toBe("USER MANAGED SKILL\n");

				const uninstall = uninstallHarnessAdapter({ target: "zed", homeDir: home, platform: "linux" });
				expect(uninstall.ok).toBe(true);
				expect(uninstall.notes.join("\n")).toContain(`skip skill (symlinked, managed by you): ${link}`);
				expect(existsSync(join(external, "clue", "SKILL.md"))).toBe(true);
				expect(readFileSync(join(external, "clue", "SKILL.md"), "utf8")).toBe("USER MANAGED SKILL\n");
				expect(lstatSync(link).isSymbolicLink()).toBe(true);
			} finally {
				cleanup();
			}
		});
	});

	test("prunes old config backups on unchanged installs while keeping dry-run read-only and unrelated entries intact", () => {
		withoutEnv(["XDG_CONFIG_HOME", "APPDATA", "LOCALAPPDATA"], () => {
			const { root, cleanup } = tempDir("clue-v2-backup-prune-");
			try {
				const home = join(root, "home");
				const memory = join(root, "memory");
				const base = { target: "claude" as const, homeDir: home, clueHome: memory, clueBin: "/opt/bin/clue", platform: "linux" };
				expect(installHarnessAdapter({ ...base, mode: "native" }).ok).toBe(true);
				const dir = join(home, ".claude");
				const settings = join(dir, "settings.json");
				const backup = (stamp: string) => join(dir, `settings.json.clue-bak-${stamp}`);
				expect(existsSync(settings)).toBe(true);
				for (let day = 1; day <= 5; day++) {
					const path = backup(`2024-01-0${day}T00-00-00`);
					if (day === 2) {
						mkdirSync(path, { recursive: true });
						writeFileSync(join(path, "nested.txt"), "old directory backup");
					} else {
						writeFileSync(path, `old backup ${day}`);
					}
				}
				writeFileSync(join(dir, "settings.json.clue-bak-mine"), "keep me");
				writeFileSync(join(dir, "settings.json.clue-bak-2024-01-03T00-00-00Z"), "wrong stamp");
				writeFileSync(join(dir, "other.json.clue-bak-2024-01-02T00-00-00"), "other file");
				const linkTarget = join(dir, "link-target");
				writeFileSync(linkTarget, "target");
				const symlinkBackup = backup("2024-01-03T00-00-01");
				symlinkSync(linkTarget, symlinkBackup);

				const unchanged = installHarnessAdapter({ ...base, mode: "native" });
				expect(unchanged.ok).toBe(true);
				expect(unchanged.changes.some(change => change.startsWith("backup ") || change.includes("清理"))).toBe(false);
				expect(existsSync(backup("2024-01-01T00-00-00"))).toBe(true);
				expect(existsSync(backup("2024-01-02T00-00-00"))).toBe(false);
				expect(existsSync(backup("2024-01-03T00-00-00"))).toBe(false);
				expect(existsSync(backup("2024-01-04T00-00-00"))).toBe(true);
				expect(existsSync(backup("2024-01-05T00-00-00"))).toBe(true);
				expect(existsSync(join(dir, "settings.json.clue-bak-mine"))).toBe(true);
				expect(existsSync(join(dir, "settings.json.clue-bak-2024-01-03T00-00-00Z"))).toBe(true);
				expect(existsSync(join(dir, "other.json.clue-bak-2024-01-02T00-00-00"))).toBe(true);
				expect(lstatSync(symlinkBackup).isSymbolicLink()).toBe(true);
				expect(existsSync(linkTarget)).toBe(true);
				expect(unchanged.notes.join("\n")).toContain("清理了 2 份旧的配置备份");

				const dryBackups: string[] = [];
				for (let day = 1; day <= 5; day++) {
					const path = backup(`2025-01-0${day}T00-00-00`);
					writeFileSync(path, `dry backup ${day}`);
					dryBackups.push(path);
				}
				const dry = installHarnessAdapter({ ...base, mode: "native", dryRun: true });
				expect(dry.ok).toBe(true);
				expect(dryBackups.every(path => existsSync(path))).toBe(true);
				expect(dry.notes.join("\n")).not.toContain("清理了");
			} finally {
				cleanup();
			}
		});
	});

	test("prunes backups after uninstall and for both old and new extension filenames", () => {
		withoutEnv(["XDG_CONFIG_HOME", "APPDATA", "LOCALAPPDATA"], () => {
			const { root, cleanup } = tempDir("clue-v2-backup-uninstall-");
			try {
				const home = join(root, "home");
				const memory = join(root, "memory");
				const base = { target: "claude" as const, homeDir: home, clueHome: memory, clueBin: "/opt/bin/clue", platform: "linux" };
				expect(installHarnessAdapter({ ...base, mode: "native" }).ok).toBe(true);
				const dir = join(home, ".claude");
				for (let day = 1; day <= 5; day++) {
					writeFileSync(join(dir, `settings.json.clue-bak-2024-01-0${day}T00-00-00`), `old ${day}`);
				}
				const uninstalled = uninstallHarnessAdapter({ target: "claude", homeDir: home, clueHome: memory, platform: "linux" });
				expect(uninstalled.ok).toBe(true);
				const remaining = readdirSync(dir).filter(name => name.startsWith("settings.json.clue-bak-"));
				expect(remaining).toHaveLength(3);
				expect(existsSync(join(dir, "settings.json.clue-bak-2024-01-01T00-00-00"))).toBe(true);
				expect(existsSync(join(dir, "settings.json.clue-bak-2024-01-02T00-00-00"))).toBe(false);
				expect(existsSync(join(dir, "settings.json.clue-bak-2024-01-03T00-00-00"))).toBe(false);
				expect(existsSync(join(dir, "settings.json.clue-bak-2024-01-04T00-00-00"))).toBe(false);
				expect(existsSync(join(dir, "settings.json.clue-bak-2024-01-05T00-00-00"))).toBe(true);
				expect(uninstalled.notes.join("\n")).toContain("清理了 3 份旧的配置备份");

				const homeSource = join(root, "home-source");
				const extDir = join(homeSource, ".omp", "agent", "extensions");
				mkdirSync(extDir, { recursive: true });
				const sourceBase = { target: "omp" as const, homeDir: homeSource, clueHome: join(root, "memory-source"), clueBin: "/opt/bin/clue", platform: "linux" };
				expect(installHarnessAdapter({ ...sourceBase, mode: "native" }).ok).toBe(true);
				for (const ext of ["clue-memory.ts", "clue-memory.js"]) {
					for (let day = 1; day <= 5; day++) {
						writeFileSync(join(extDir, `${ext}.clue-bak-2024-01-0${day}T00-00-00`), `old ${ext} ${day}`);
					}
				}
				const sourceAgain = installHarnessAdapter({ ...sourceBase, mode: "native" });
				expect(sourceAgain.ok).toBe(true);
				expect(sourceAgain.changes.some(c => c.startsWith("unchanged "))).toBe(true);
				expect(sourceAgain.changes.some(c => c.startsWith("backup "))).toBe(false);
				for (const ext of ["clue-memory.ts", "clue-memory.js"]) {
					const left = readdirSync(extDir).filter(name => name.startsWith(`${ext}.clue-bak-`));
					expect(left).toHaveLength(3);
					expect(left).toContain(`${ext}.clue-bak-2024-01-01T00-00-00`);
					expect(left).toContain(`${ext}.clue-bak-2024-01-05T00-00-00`);
				}
				expect(sourceAgain.notes.join("\n")).toContain("清理了 2 份旧的配置备份：clue-memory.ts");
				expect(sourceAgain.notes.join("\n")).toContain("清理了 2 份旧的配置备份：clue-memory.js");

				const homeCompiled = join(root, "home-compiled");
				const compiledDir = join(homeCompiled, ".omp", "agent", "extensions");
				mkdirSync(compiledDir, { recursive: true });
				for (const ext of ["clue-memory.ts", "clue-memory.js"]) {
					for (let day = 1; day <= 5; day++) {
						writeFileSync(join(compiledDir, `${ext}.clue-bak-2024-01-0${day}T00-00-00`), `old ${ext} ${day}`);
					}
				}
				const compiledInstall = installHarnessAdapter({
					target: "omp",
					mode: "native",
					homeDir: homeCompiled,
					clueHome: join(root, "memory-compiled"),
					clueBin: "/opt/bin/clue",
					platform: "linux",
					compiled: true,
					extensionContent: "// compiled extension\n",
				});
				expect(compiledInstall.ok).toBe(true);
				expect(existsSync(join(compiledDir, "clue-memory.js"))).toBe(true);
				for (const ext of ["clue-memory.ts", "clue-memory.js"]) {
					const left = readdirSync(compiledDir).filter(name => name.startsWith(`${ext}.clue-bak-`));
					expect(left).toHaveLength(3);
					expect(left).toContain(`${ext}.clue-bak-2024-01-01T00-00-00`);
				}
				expect(compiledInstall.notes.join("\n")).toContain("清理了 2 份旧的配置备份");

				// Re-installing the identical compiled extension skips rewriting and creates no new backup.
				const compiledAgain = installHarnessAdapter({
					target: "omp",
					mode: "native",
					homeDir: homeCompiled,
					clueHome: join(root, "memory-compiled"),
					clueBin: "/opt/bin/clue",
					platform: "linux",
					compiled: true,
					extensionContent: "// compiled extension\n",
				});
				expect(compiledAgain.ok).toBe(true);
				expect(compiledAgain.changes.some(c => c.startsWith("unchanged "))).toBe(true);
				expect(compiledAgain.changes.some(c => c.startsWith("backup "))).toBe(false);
				expect(readdirSync(compiledDir).filter(name => name.startsWith("clue-memory.js.clue-bak-"))).toHaveLength(3);
			} finally {
				cleanup();
			}
		});
	});
});

describe("setup filtering, digest, config & invoker additions", () => {
	test("setup supports --targets/--skip and verifies MCP-only hosts", () => {
		const { root, cleanup } = tempDir("clue-v2-setup-");
		try {
			const home = join(root, "home");
			const memory = join(root, "memory");
			mkdirSync(join(home, ".claude"), { recursive: true });
			mkdirSync(join(home, ".cursor"), { recursive: true });

			const first = runCli(["setup", "--targets", "cursor", "--json"], { home, memory, cwd: root });
			expect(first.status).toBe(0);
			const report = JSON.parse(first.stdout) as {
				ok: boolean;
				adapters: Array<{ harness: string; status: string }>;
			};
			expect(report.ok).toBe(true);
			expect(report.adapters.map(item => item.harness)).toEqual(["cursor"]);
			expect(report.adapters[0]!.status).toBe("verified");
			expect(existsSync(join(home, ".cursor", "mcp.json"))).toBe(true);
			expect(existsSync(join(home, ".claude", "settings.json"))).toBe(false);
			expect(existsSync(join(home, ".agents", "skills", "clue", "SKILL.md"))).toBe(true);
			expect(existsSync(join(home, "CORE.md"))).toBe(false);
			expect(existsSync(join(memory, "CORE.md"))).toBe(false);
			expect(existsSync(join(root, "AGENTS.md"))).toBe(false);
			expect(existsSync(join(root, "CLAUDE.md"))).toBe(false);

			const second = runCli(["setup", "--targets", "claude,cursor", "--skip", "claude", "--json"], { home, memory, cwd: root });
			expect(second.status).toBe(0);
			const report2 = JSON.parse(second.stdout) as {
				ok: boolean;
				adapters: Array<{ harness: string; status: string }>;
			};
			expect(report2.ok).toBe(true);
			expect(report2.adapters.map(item => item.harness)).toEqual(["cursor"]);
			expect(report2.adapters[0]!.status).toBe("verified");
			expect(existsSync(join(home, ".claude", "settings.json"))).toBe(false);
		} finally {
			cleanup();
		}
	});

	test("clue digest writes a sanitized global-pinned summary, respects clean mode, and honors --out", () => {
		const { root, cleanup } = tempDir("clue-v2-digest-");
		try {
			const home = join(root, "home");
			const memory = join(root, "memory");
			mkdirSync(home, { recursive: true });

			const remember = (args: string[]) => runCli(args, { home, memory, cwd: root });
			expect(
				remember([
					"remember",
					"--kind",
					"preference",
					"--scope",
					"global",
					"--title",
					"全局置顶摘要",
					"--body",
					"GLOBAL_PINNED_BODY_9f3a",
					"--pinned",
					"--json",
				]).status,
			).toBe(0);
			expect(
				remember([
					"remember",
					"--kind",
					"decision",
					"--scope",
					"global",
					"--title",
					"全局普通条目",
					"--body",
					"GLOBAL_UNPINNED_BODY_9f3a",
					"--json",
				]).status,
			).toBe(0);
			expect(
				remember([
					"remember",
					"--kind",
					"pitfall",
					"--scope",
					"demo",
					"--title",
					"项目置顶条目",
					"--body",
					"PROJECT_PINNED_BODY_9f3a",
					"--pinned",
					"--json",
				]).status,
			).toBe(0);

			const digest = runCli(["digest", "--json"], { home, memory, cwd: root });
			expect(digest.status).toBe(0);
			const parsed = JSON.parse(digest.stdout) as { ok: boolean; path: string; mode: string; memoryCount: number };
			expect(parsed.ok).toBe(true);
			expect(parsed.path).toBe(join(memory, "CORE.md"));
			expect(parsed.mode).toBe("normal");
			expect(parsed.memoryCount).toBe(1);
			const content = readFileSync(parsed.path, "utf8");
			expect(content).toContain("GLOBAL_PINNED_BODY_9f3a");
			expect(content).not.toContain("GLOBAL_UNPINNED_BODY_9f3a");
			expect(content).not.toContain("PROJECT_PINNED_BODY_9f3a");
			expect(content).toContain("使用指引");
			expect(content).toContain("memory_get");
			expect(readFileSync(join(memory, ".gitignore"), "utf8")).toContain("CORE.md");
			expect(existsSync(join(root, "AGENTS.md"))).toBe(false);
			expect(existsSync(join(root, "CLAUDE.md"))).toBe(false);
			expect(existsSync(join(home, "AGENTS.md"))).toBe(false);
			expect(existsSync(join(home, "CLAUDE.md"))).toBe(false);

			const cleanDigest = runCli(["digest", "--json"], { home, memory, cwd: root, extraEnv: { CLUE_MODE: "clean" } });
			expect(cleanDigest.status).toBe(0);
			const cleanParsed = JSON.parse(cleanDigest.stdout) as { mode: string; memoryCount: number; path: string };
			expect(cleanParsed.mode).toBe("clean");
			expect(cleanParsed.memoryCount).toBe(0);
			const cleanContent = readFileSync(cleanParsed.path, "utf8");
			expect(cleanContent).not.toContain("GLOBAL_PINNED_BODY_9f3a");
			expect(cleanContent).toContain("CLUE_MODE=clean");

			const customOut = join(root, "out", "custom-core.md");
			const custom = runCli(["digest", "--out", customOut, "--json"], { home, memory, cwd: root });
			expect(custom.status).toBe(0);
			const customParsed = JSON.parse(custom.stdout) as { path: string };
			expect(customParsed.path).toBe(customOut);
			expect(readFileSync(customOut, "utf8")).toContain("GLOBAL_PINNED_BODY_9f3a");
			expect(existsSync(join(root, "AGENTS.md"))).toBe(false);
			expect(existsSync(join(root, "CLAUDE.md"))).toBe(false);
		} finally {
			cleanup();
		}
	});

	test("CLI uninstall supports single targets, --dry-run, and --all", () => {
		const { root, cleanup } = tempDir("clue-v2-cli-uninstall-");
		try {
			const home = join(root, "home");
			const memory = join(root, "memory");
			mkdirSync(home, { recursive: true });
			const cursorDir = join(home, ".cursor");
			mkdirSync(cursorDir, { recursive: true });
			writeFileSync(
				join(cursorDir, "mcp.json"),
				'{\n  // cursor comment\n  "mcpServers": { "other": { "command": "/other" } }\n}\n',
			);
			expect(installHarnessAdapter({ target: "cursor", homeDir: home, clueHome: memory, clueBin: "/opt/bin/clue", platform: process.platform }).ok).toBe(true);
			expect(installHarnessAdapter({ target: "zed", homeDir: home, clueHome: memory, clueBin: "/opt/bin/clue", platform: process.platform }).ok).toBe(true);

			const dry = runCli(["uninstall", "cursor", "--dry-run"], { home, memory, cwd: root });
			expect(dry.status).toBe(0);
			expect(dry.stdout).toContain("[DRY-RUN]");
			expect(readFileSync(join(cursorDir, "mcp.json"), "utf8")).toContain('"clue"');

			const all = runCli(["uninstall", "--all"], { home, memory, cwd: root });
			expect(all.status).toBe(0);
			const cursorCfg = parseJsonc(readFileSync(join(cursorDir, "mcp.json"), "utf8")) as JsonObject;
			expect(cursorCfg.mcpServers.clue).toBeUndefined();
			expect(cursorCfg.mcpServers.other.command).toBe("/other");
			expect(readFileSync(join(cursorDir, "mcp.json"), "utf8")).toContain("// cursor comment");
			const zedPath =
				process.platform === "win32"
					? join(home, "AppData", "Roaming", "Zed", "settings.json")
					: join(home, ".config", "zed", "settings.json");
			expect(JSON.stringify(readJsonObject(zedPath))).not.toContain('"clue"');
			expect(existsSync(join(home, ".agents", "skills", "clue", "SKILL.md"))).toBe(false);
		} finally {
			cleanup();
		}
	});

	test("config parses recall.customSources safely, includes CORE.md in gitignore, detects new invokers, and treats new config dirs as internal", () => {
		const { root, cleanup } = tempDir("clue-v2-config-");
		try {
			writeFileSync(
				join(root, "clue.config.json"),
				JSON.stringify({
					recall: {
						customSources: [
							{ name: "aider", format: "markdown-turns", paths: ["~/notes/**/*.md"], project: "demo" },
							{
								name: "jsonl",
								format: "jsonl",
								paths: ["~/logs/*.jsonl", "  "],
								roleField: "message.role",
								contentField: "message.content",
								timestampField: "ts",
								cwdField: "cwd",
							},
							{ name: "", format: "jsonl", paths: ["~/x"] },
							{ name: "badformat", format: "xml", paths: ["~/x"] },
							{ name: "nopaths", format: "jsonl", paths: [] },
							"garbage",
						],
					},
				}),
			);
			const config = loadClueConfig(root);
			expect(config.recall.customSources).toEqual([
				{ name: "aider", format: "markdown-turns", paths: ["~/notes/**/*.md"], project: "demo" },
				{
					name: "jsonl",
					format: "jsonl",
					paths: ["~/logs/*.jsonl"],
					roleField: "message.role",
					contentField: "message.content",
					timestampField: "ts",
					cwdField: "cwd",
				},
			]);
			const emptyDir = join(root, "empty");
			mkdirSync(emptyDir);
			expect(loadClueConfig(emptyDir).recall.customSources).toEqual([]);
			expect(GITIGNORE_LINES).toContain("CORE.md");
			expect(GITIGNORE_LINES).toContain(".adapters.json");

			const fakeHome = join(root, "home");
			expect(isHarnessInternalDir(join(fakeHome, ".cursor"), fakeHome)).toBe(true);
			expect(isHarnessInternalDir(join(fakeHome, ".qwen"), fakeHome)).toBe(true);
			expect(isHarnessInternalDir(join(fakeHome, ".workbuddy-ai"), fakeHome)).toBe(true);
			expect(isHarnessInternalDir(join(fakeHome, ".codebuddy"), fakeHome)).toBe(true);
			expect(isHarnessInternalDir(join(fakeHome, ".kimi-code"), fakeHome)).toBe(true);
			expect(isHarnessInternalDir(join(fakeHome, ".kimi"), fakeHome)).toBe(true);
			expect(isHarnessInternalDir(join(fakeHome, ".minimax"), fakeHome)).toBe(true);
			expect(isHarnessInternalDir(join(fakeHome, ".codeium", "windsurf"), fakeHome)).toBe(true);
			expect(isHarnessInternalDir(join(fakeHome, ".config", "zed"), fakeHome)).toBe(true);
			expect(isHarnessInternalDir(join(fakeHome, ".config", "goose"), fakeHome)).toBe(true);
			expect(isHarnessInternalDir(join(fakeHome, ".agents"), fakeHome)).toBe(true);
			expect(isHarnessInternalDir(join(fakeHome, "workspace", "demo"), fakeHome)).toBe(false);

			const detectionKeys = [
				"CLUE_HARNESS",
				"ANTIGRAVITY_AGENT",
				"ANTIGRAVITY_CONVERSATION_ID",
				"ANTIGRAVITY_APP_DATA_DIR",
				"AGY_CLI_DISABLE_AUTO_UPDATE",
				"OMPCODE",
				"PI_SESSION_ID",
				"PI_SESSION_FILE",
				"CLAUDECODE",
				"CODEX_THREAD_ID",
				"CODEX_SANDBOX",
				"CODEX_MANAGED_BY_NPM",
				"OPENCODE",
				"HERMES_SESSION_ID",
				"HERMES_HOME",
				"CURSOR_TRACE_ID",
				"CURSOR_AGENT",
				"WINDSURF_SESSION",
				"CODEIUM_EDITOR",
				"GEMINI_CLI",
				"QWEN_CODE",
				"ZED_TERM",
				"ZED_ENVIRONMENT",
				"GOOSE_SESSION",
				"GOOSE_PROVIDER",
				"CLINE_TASK_ID",
				"ROO_CODE",
				"VSCODE_PID",
				"WORKBUDDY_SESSION_ID",
				"CODEBUDDY_SESSION_ID",
				"KIMI_CODE_HOME",
				"MINIMAX_DATA_DIR",
			];
			withoutEnv(detectionKeys, () => {
				const cases: Array<[string, string]> = [
					["CURSOR_TRACE_ID", "cursor"],
					["CURSOR_AGENT", "cursor"],
					["WINDSURF_SESSION", "windsurf"],
					["CODEIUM_EDITOR", "windsurf"],
					["GEMINI_CLI", "gemini"],
					["QWEN_CODE", "qwen"],
					["ZED_TERM", "zed"],
					["ZED_ENVIRONMENT", "zed"],
					["GOOSE_SESSION", "goose"],
					["GOOSE_PROVIDER", "goose"],
					["CLINE_TASK_ID", "cline"],
					["ROO_CODE", "roo"],
					["VSCODE_PID", "vscode"],
					["WORKBUDDY_SESSION_ID", "workbuddy"],
					["CODEBUDDY_SESSION_ID", "codebuddy"],
					["KIMI_CODE_HOME", "kimi"],
					["MINIMAX_DATA_DIR", "minimax"],
				];
				for (const [key, expected] of cases) {
					process.env[key] = "1";
					expect(detectInvoker().harness).toBe(expected);
					delete process.env[key];
				}

				// Existing 7-harness priority and explicit CLUE_HARNESS remain intact.
				process.env.CLAUDECODE = "1";
				process.env.CURSOR_TRACE_ID = "1";
				expect(detectInvoker().harness).toBe("claude");
				delete process.env.CLAUDECODE;
				expect(detectInvoker().harness).toBe("cursor");
				process.env.CLUE_HARNESS = "custom-explicit";
				expect(detectInvoker().harness).toBe("custom-explicit");
			});
		} finally {
			cleanup();
		}
	});
});

describe("setup-v2 segment 1: modes, state, custom MCP, and new host adapters", () => {
	test("status reports mcpProfile, modes, recommendations, and satisfaction", () => {
		withoutEnv(["XDG_CONFIG_HOME", "APPDATA", "LOCALAPPDATA", "KIMI_CODE_HOME", "MINIMAX_DATA_DIR"], () => {
			const { root, cleanup } = tempDir("clue-v2-status-modes-");
			try {
				const home = join(root, "home");
				const memory = join(root, "memory");
				mkdirSync(home, { recursive: true });
				const base = { homeDir: home, clueHome: memory, clueBin: "/opt/bin/clue", platform: "linux" };

				mkdirSync(join(home, ".claude"), { recursive: true });
				installHarnessAdapter({ ...base, target: "claude", mode: "native" });
				let claude = inspectHarnessAdapters(home, "linux").find(s => s.harness === "claude")!;
				expect(claude.currentMode).toBe("native");
				expect(claude.mcpProfile).toBe("full");
				expect([...claude.supportedModes]).toEqual(["native", "mcp", "mcp-compact", "cli"]);
				expect(claude.recommendedMode).toBe("native");
				expect(claude.recommendationReason.length).toBeGreaterThan(0);
				expect(isStatusSatisfiedForMode(claude, "native")).toBe(true);
				expect(isStatusSatisfiedForMode(claude, "mcp")).toBe(false);

				installHarnessAdapter({ ...base, target: "claude", mode: "mcp-compact" });
				claude = inspectHarnessAdapters(home, "linux").find(s => s.harness === "claude")!;
				expect(claude.hookWired).toBe(false);
				expect(claude.mcpProfile).toBe("compact");
				expect(claude.currentMode).toBe("mcp-compact");
				expect(isStatusSatisfiedForMode(claude, "mcp-compact")).toBe(true);
				expect(isStatusSatisfiedForMode(claude, "mcp")).toBe(false);
				expect(isStatusSatisfiedForMode(claude, "cli")).toBe(false);

				mkdirSync(join(home, ".codex"), { recursive: true });
				installHarnessAdapter({ ...base, target: "codex", mode: "mcp-compact" });
				const codex = inspectHarnessAdapters(home, "linux").find(s => s.harness === "codex")!;
				expect(codex.mcpProfile).toBe("compact");
				expect(codex.currentMode).toBe("mcp-compact");
				expect(isStatusSatisfiedForMode(codex, "mcp-compact")).toBe(true);

				mkdirSync(join(home, ".config", "goose"), { recursive: true });
				installHarnessAdapter({ ...base, target: "goose", mode: "mcp-compact" });
				const goose = inspectHarnessAdapters(home, "linux").find(s => s.harness === "goose")!;
				expect(goose.mcpProfile).toBe("compact");
				expect(goose.currentMode).toBe("mcp-compact");
				expect(isStatusSatisfiedForMode(goose, "mcp-compact")).toBe(true);

				mkdirSync(join(home, ".cursor"), { recursive: true });
				installHarnessAdapter({ ...base, target: "cursor" });
				const cursor = inspectHarnessAdapters(home, "linux").find(s => s.harness === "cursor")!;
				expect(cursor.recommendedMode).toBe("mcp");
				expect(cursor.currentMode).toBe("mcp");
				expect(cursor.mcpProfile).toBe("full");
				expect(isStatusSatisfiedForMode(cursor, "native")).toBe(true);
				expect(isStatusSatisfiedForMode(cursor, "mcp")).toBe(true);

				mkdirSync(join(home, ".omp"), { recursive: true });
				installHarnessAdapter({ ...base, target: "omp", mode: "cli" });
				let omp = inspectHarnessAdapters(home, "linux").find(s => s.harness === "omp")!;
				expect([...omp.supportedModes]).toEqual(["native", "cli"]);
				expect(omp.hookWired).toBe(false);
				expect(omp.currentMode).toBe("cli");
				expect(isStatusSatisfiedForMode(omp, "cli")).toBe(true);
				const unsupportedOmp = installHarnessAdapter({ ...base, target: "omp", mode: "mcp" });
				expect(unsupportedOmp.ok).toBe(false);
				expect(unsupportedOmp.notes.join("\n")).toContain("native");
				expect(unsupportedOmp.notes.join("\n")).toContain("cli");

				mkdirSync(join(home, ".hermes"), { recursive: true });
				writeFileSync(
					join(home, ".hermes", "config.yaml"),
					'hooks:\n  pre_llm_call:\n    - command: "clue hook prompt --harness hermes"\n',
				);
				const hermesManual = installHarnessAdapter({ ...base, target: "hermes", mode: "cli" });
				expect(hermesManual.ok).toBe(true);
				expect(hermesManual.manualRequired).toBe(true);
				expect(hermesManual.notes.join("\n")).toContain("config.yaml");
				let hermes = inspectHarnessAdapters(home, "linux").find(s => s.harness === "hermes")!;
				expect(isStatusSatisfiedForMode(hermes, "cli")).toBe(false);

				writeFileSync(join(home, ".hermes", "config.yaml"), "memory_enabled: false\n");
				installHarnessAdapter({ ...base, target: "hermes", mode: "cli" });
				hermes = inspectHarnessAdapters(home, "linux").find(s => s.harness === "hermes")!;
				expect(hermes.currentMode).toBe("cli");
				expect(isStatusSatisfiedForMode(hermes, "cli")).toBe(true);
				const unsupportedHermes = installHarnessAdapter({ ...base, target: "hermes", mode: "mcp" });
				expect(unsupportedHermes.ok).toBe(false);
				expect(unsupportedHermes.notes.join("\n")).toContain("native");
				expect(unsupportedHermes.notes.join("\n")).toContain("cli");
			} finally {
				cleanup();
			}
		});
	});

	test("detects the four domestic tools with scoped env configuration paths", () => {
		withoutEnv(["XDG_CONFIG_HOME", "APPDATA", "LOCALAPPDATA", "KIMI_CODE_HOME", "MINIMAX_DATA_DIR"], () => {
			const { root, cleanup } = tempDir("clue-v2-cn-tools-");
			try {
				const home = join(root, "home");
				const memory = join(root, "memory");
				for (const dir of [".workbuddy-ai", ".codebuddy", ".kimi-code", ".minimax"]) {
					mkdirSync(join(home, dir), { recursive: true });
				}
				let statuses = inspectHarnessAdapters(home, "linux");
				for (const target of ["workbuddy", "codebuddy", "kimi", "minimax"] as const) {
					expect(statuses.find(s => s.harness === target)?.detected).toBe(true);
				}
				expect(getAdapterSpec("workbuddy").mcpConfigPath?.(home, "linux")).toBe(join(home, ".workbuddy-ai", "mcp.json"));
				expect(getAdapterSpec("codebuddy").mcpConfigPath?.(home, "linux")).toBe(join(home, ".codebuddy", ".mcp.json"));
				expect(getAdapterSpec("kimi").mcpConfigPath?.(home, "linux")).toBe(join(home, ".kimi-code", "mcp.json"));
				expect(getAdapterSpec("minimax").mcpConfigPath?.(home, "linux")).toBe(join(home, ".minimax", "mcp.json"));

				const base = { homeDir: home, clueHome: memory, clueBin: "/opt/bin/clue", platform: "linux" };
				for (const target of ["workbuddy", "codebuddy"] as const) {
					expect(installHarnessAdapter({ ...base, target }).ok).toBe(true);
					const cfg = readJsonObject(join(home, target === "workbuddy" ? ".workbuddy-ai" : ".codebuddy", target === "workbuddy" ? "mcp.json" : ".mcp.json"));
					expect(cfg.mcpServers.clue.type).toBe("stdio");
					expect(cfg.mcpServers.clue.args).toEqual(["mcp"]);
					expect(cfg.mcpServers.clue.env.CLUE_HARNESS).toBe(target);
				}
				expect(existsSync(join(home, ".agents", "skills", "clue", "SKILL.md"))).toBe(true);

				const legacyCodebuddy = join(home, ".codebuddy", "mcp.json");
				rmSync(join(home, ".codebuddy", ".mcp.json"), { force: true });
				writeFileSync(legacyCodebuddy, '{\n  // legacy comment\n  "mcpServers": {}\n}\n');
				expect(getAdapterSpec("codebuddy").mcpConfigPath?.(home, "linux")).toBe(legacyCodebuddy);
				installHarnessAdapter({ ...base, target: "codebuddy" });
				const legacyCfg = readJsonObject(legacyCodebuddy);
				expect(legacyCfg.mcpServers.clue.type).toBe("stdio");
				expect(readFileSync(legacyCodebuddy, "utf8")).toContain("// legacy comment");

				const kimiCustom = join(home, "kimi-custom");
				mkdirSync(kimiCustom, { recursive: true });
				process.env.KIMI_CODE_HOME = kimiCustom;
				expect(getAdapterSpec("kimi").mcpConfigPath?.(home, "linux")).toBe(join(kimiCustom, "mcp.json"));
				process.env.KIMI_CODE_HOME = join(root, "outside-kimi");
				expect(getAdapterSpec("kimi").mcpConfigPath?.(home, "linux")).toBe(join(home, ".kimi-code", "mcp.json"));
				rmSync(join(home, ".kimi-code"), { recursive: true, force: true });
				mkdirSync(join(home, ".kimi"), { recursive: true });
				expect(getAdapterSpec("kimi").mcpConfigPath?.(home, "linux")).toBe(join(home, ".kimi", "mcp.json"));
				expect(inspectHarnessAdapters(home, "linux").find(s => s.harness === "kimi")?.detected).toBe(true);

				const minimaxCustom = join(home, "minimax-custom");
				mkdirSync(minimaxCustom, { recursive: true });
				process.env.MINIMAX_DATA_DIR = minimaxCustom;
				expect(getAdapterSpec("minimax").mcpConfigPath?.(home, "linux")).toBe(join(minimaxCustom, "mcp.json"));
				process.env.MINIMAX_DATA_DIR = join(root, "outside-minimax");
				expect(getAdapterSpec("minimax").mcpConfigPath?.(home, "linux")).toBe(join(home, ".minimax", "mcp.json"));

				const home2 = join(root, "home2");
				const envMinimax = join(home2, "custom-data");
				mkdirSync(envMinimax, { recursive: true });
				process.env.MINIMAX_DATA_DIR = envMinimax;
				statuses = inspectHarnessAdapters(home2, "linux");
				expect(statuses.find(s => s.harness === "minimax")?.detected).toBe(true);
				expect(getAdapterSpec("minimax").mcpConfigPath?.(home2, "linux")).toBe(join(envMinimax, "mcp.json"));
			} finally {
				cleanup();
			}
		});
	});

	test("mode switching converges, previews identically in dry-run, and preserves user config", () => {
		withoutEnv(["XDG_CONFIG_HOME", "APPDATA", "LOCALAPPDATA", "KIMI_CODE_HOME", "MINIMAX_DATA_DIR"], () => {
			const { root, cleanup } = tempDir("clue-v2-mode-switch-");
			try {
				const home = join(root, "home");
				const memory = join(root, "memory");
				mkdirSync(join(home, ".claude"), { recursive: true });
				const settingsPath = join(home, ".claude", "settings.json");
				const claudeMcpPath = join(home, ".claude.json");
				writeFileSync(
					settingsPath,
					JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "echo keep-user-hook" }] }] } }),
				);
				writeFileSync(
					claudeMcpPath,
					'{\n  // keep claude comment\n  "mcpServers": { "other": { "command": "/other" } },\n  "theme": "dark"\n}\n',
				);
				const base = { target: "claude" as const, homeDir: home, clueHome: memory, clueBin: "/opt/bin/clue", platform: "linux" };
				expect(installHarnessAdapter({ ...base, mode: "native" }).ok).toBe(true);
				const beforeDry = readFileSync(settingsPath, "utf8");
				const dry = installHarnessAdapter({ ...base, mode: "mcp", dryRun: true });
				expect(dry.ok).toBe(true);
				expect(dry.changes.some(c => c.includes("remove") && c.includes("clue hook"))).toBe(true);
				expect(dry.changes.some(c => c.includes("clue MCP"))).toBe(true);
				expect(readFileSync(settingsPath, "utf8")).toBe(beforeDry);

				const real = installHarnessAdapter({ ...base, mode: "mcp" });
				expect(real.ok).toBe(true);
				const normalize = (changes: string[]): string[] =>
					changes
						.map(change => (change.startsWith("backup ") ? `${change.split(".clue-bak-")[0]}.clue-bak-*` : change))
						.sort();
				expect(normalize(real.changes)).toEqual(normalize(dry.changes));
				const settings = readJsonObject(settingsPath);
				expect(settings.hooks.Stop[0].hooks[0].command).toBe("echo keep-user-hook");
				expect(JSON.stringify(settings)).not.toContain("clue hook");
				const claudeMcp = readJsonObject(claudeMcpPath);
				expect(claudeMcp.theme).toBe("dark");
				expect(claudeMcp.mcpServers.other.command).toBe("/other");
				expect(claudeMcp.mcpServers.clue.args).toEqual(["mcp"]);
				expect(claudeMcp.mcpServers.clue.env.CLUE_BOOT_CHANNEL).toBe("mcp");
				expect(readFileSync(claudeMcpPath, "utf8")).toContain("// keep claude comment");
				let claude = inspectHarnessAdapters(home, "linux").find(s => s.harness === "claude")!;
				expect(claude.currentMode).toBe("mcp");
				expect(claude.mcpProfile).toBe("full");
				expect(isStatusSatisfiedForMode(claude, "mcp")).toBe(true);

				expect(installHarnessAdapter({ ...base, mode: "mcp-compact" }).ok).toBe(true);
				const compactMcp = readJsonObject(claudeMcpPath);
				expect(compactMcp.mcpServers.clue.args).toEqual(["mcp", "--profile", "compact"]);
				expect(compactMcp.mcpServers.clue.env.CLUE_BOOT_CHANNEL).toBe("mcp");
				claude = inspectHarnessAdapters(home, "linux").find(s => s.harness === "claude")!;
				expect(claude.mcpProfile).toBe("compact");
				expect(claude.currentMode).toBe("mcp-compact");
				expect(isStatusSatisfiedForMode(claude, "mcp-compact")).toBe(true);

				expect(installHarnessAdapter({ ...base, mode: "cli" }).ok).toBe(true);
				expect(JSON.stringify(readJsonObject(settingsPath))).not.toContain("clue hook");
				expect(readJsonObject(claudeMcpPath).mcpServers.clue).toBeUndefined();
				expect(readJsonObject(claudeMcpPath).mcpServers.other.command).toBe("/other");
				claude = inspectHarnessAdapters(home, "linux").find(s => s.harness === "claude")!;
				expect(claude.currentMode).toBe("cli");
				expect(isStatusSatisfiedForMode(claude, "cli")).toBe(true);
				expect(existsSync(join(home, ".agents", "skills", "clue", "SKILL.md"))).toBe(true);

				expect(installHarnessAdapter({ ...base, mode: "native" }).ok).toBe(true);
				claude = inspectHarnessAdapters(home, "linux").find(s => s.harness === "claude")!;
				expect(claude.currentMode).toBe("native");
				expect(claude.mcpProfile).toBe("full");
				expect(isStatusSatisfiedForMode(claude, "native")).toBe(true);
				expect(readJsonObject(claudeMcpPath).mcpServers.clue.env.CLUE_BOOT_CHANNEL).toBe("hook");

				mkdirSync(join(home, ".gemini"), { recursive: true });
				const agyBase = { target: "agy" as const, homeDir: home, clueHome: memory, clueBin: "/opt/bin/clue", platform: "linux" };
				installHarnessAdapter({ ...agyBase, mode: "native" });
				const agyDir = join(home, ".gemini", "config", "plugins", "clue");
				expect(existsSync(join(agyDir, "hooks.json"))).toBe(true);
				expect(installHarnessAdapter({ ...agyBase, mode: "mcp" }).ok).toBe(true);
				expect(existsSync(join(agyDir, "hooks.json"))).toBe(false);
				expect(existsSync(join(agyDir, "plugin.json"))).toBe(true);
				expect(existsSync(join(agyDir, "mcp_config.json"))).toBe(true);
				const agyMcp = readJsonObject(join(agyDir, "mcp_config.json"));
				expect(agyMcp.mcpServers.clue.env.CLUE_BOOT_CHANNEL).toBe("mcp");
				let agy = inspectHarnessAdapters(home, "linux").find(s => s.harness === "agy")!;
				expect(agy.currentMode).toBe("mcp");
				expect(isStatusSatisfiedForMode(agy, "mcp")).toBe(true);
				expect(installHarnessAdapter({ ...agyBase, mode: "cli" }).ok).toBe(true);
				agy = inspectHarnessAdapters(home, "linux").find(s => s.harness === "agy")!;
				expect(agy.hookWired).toBe(false);
				expect(agy.mcpWired).toBe(false);
				expect(agy.currentMode).toBe("cli");
				expect(isStatusSatisfiedForMode(agy, "cli")).toBe(true);

				mkdirSync(join(home, ".codex"), { recursive: true });
				const codexBase = { target: "codex" as const, homeDir: home, clueHome: memory, clueBin: "/opt/bin/clue", platform: "linux" };
				writeFileSync(
					join(home, ".codex", "hooks.json"),
					JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "echo codex-keep" }] }] } }),
				);
				installHarnessAdapter({ ...codexBase, mode: "native" });
				expect(installHarnessAdapter({ ...codexBase, mode: "mcp-compact" }).ok).toBe(true);
				const codexToml = readFileSync(join(home, ".codex", "config.toml"), "utf8");
				const parsedToml = Bun.TOML.parse(codexToml) as {
					mcp_servers?: Record<string, { args?: string[]; env?: Record<string, string> }>;
				};
				expect(parsedToml.mcp_servers?.clue?.args).toEqual(["mcp", "--profile", "compact"]);
				expect(parsedToml.mcp_servers?.clue?.env?.CLUE_BOOT_CHANNEL).toBe("mcp");
				const codexHooks = readJsonObject(join(home, ".codex", "hooks.json"));
				expect(codexHooks.hooks.Stop[0].hooks[0].command).toBe("echo codex-keep");
				expect(JSON.stringify(codexHooks)).not.toContain("clue hook");
				const codexStatus = inspectHarnessAdapters(home, "linux").find(s => s.harness === "codex")!;
				expect(codexStatus.mcpProfile).toBe("compact");
				expect(codexStatus.currentMode).toBe("mcp-compact");
				expect(isStatusSatisfiedForMode(codexStatus, "mcp-compact")).toBe(true);
			} finally {
				cleanup();
			}
		});
	});

	test("custom MCP and CLI state drive shared-skill liveness", () => {
		withoutEnv(["XDG_CONFIG_HOME", "APPDATA", "LOCALAPPDATA", "KIMI_CODE_HOME", "MINIMAX_DATA_DIR"], () => {
			const { root, cleanup } = tempDir("clue-v2-custom-state-");
			try {
				const home = join(root, "home");
				const memory = join(root, "memory");
				const cfg = join(root, "custom-mcp.json");
				mkdirSync(home, { recursive: true });
				writeFileSync(cfg, '{\n  // custom comment\n  "mcpServers": { "other": { "command": "/other" }, "clue": { "custom": "keep" } }\n}\n');
				const installed = installCustomMcpAdapter({
					configPath: cfg,
					mode: "mcp-compact",
					includeType: true,
					clueBin: "/opt/bin/clue",
					homeDir: home,
					clueHome: memory,
				});
				expect(installed.ok).toBe(true);
				const config = readJsonObject(cfg);
				expect(readFileSync(cfg, "utf8")).toContain("// custom comment");
				expect(config.mcpServers.other.command).toBe("/other");
				expect(config.mcpServers.clue.custom).toBe("keep");
				expect(config.mcpServers.clue.type).toBe("stdio");
				expect(config.mcpServers.clue.args).toEqual(["mcp", "--profile", "compact"]);
				expect(config.mcpServers.clue.env.CLUE_BOOT_CHANNEL).toBe("mcp");
				expect(config.mcpServers.clue.env.CLUE_HOME).toBe(memory);
				expect(existsSync(join(home, ".agents", "skills", "clue", "SKILL.md"))).toBe(true);
				let state = readAdapterState(memory);
				expect(state.customMcp).toHaveLength(1);
				expect(state.customMcp[0]!.path).toBe(cfg);
				expect(state.customMcp[0]!.rootKey).toBe("mcpServers");
				expect(state.customMcp[0]!.mode).toBe("mcp-compact");
				expect(state.customMcp[0]!.includeType).toBe(true);
				expect(state.customMcp[0]!.installedAt.length).toBeGreaterThan(0);
				expect(inspectAdapterState(memory).reliable).toBe(true);

				const dry = uninstallCustomMcpAdapter({ configPath: cfg, homeDir: home, clueHome: memory, dryRun: true });
				expect(dry.ok).toBe(true);
				expect(dry.changes.some(change => change.includes("remove clue MCP"))).toBe(true);
				expect(readJsonObject(cfg).mcpServers.clue).not.toBeUndefined();
				expect(readAdapterState(memory).customMcp).toHaveLength(1);

				expect(installCliSkillOnly({ homeDir: home, clueHome: memory }).ok).toBe(true);
				expect(readAdapterState(memory).cliSkillEnabled).toBe(true);
				const removedCustom = uninstallCustomMcpAdapter({ configPath: cfg, homeDir: home, clueHome: memory });
				expect(removedCustom.ok).toBe(true);
				expect(readJsonObject(cfg).mcpServers.clue).toBeUndefined();
				expect(readJsonObject(cfg).mcpServers.other.command).toBe("/other");
				expect(readAdapterState(memory).customMcp).toEqual([]);
				expect(existsSync(join(home, ".agents", "skills", "clue", "SKILL.md"))).toBe(true);
				expect(removedCustom.notes.join("\n")).toContain("keep shared skill");

				const removedCli = uninstallCliSkillOnly({ homeDir: home, clueHome: memory });
				expect(removedCli.ok).toBe(true);
				expect(readAdapterState(memory).cliSkillEnabled).toBe(false);
				expect(existsSync(join(home, ".agents", "skills", "clue", "SKILL.md"))).toBe(false);

				const home2 = join(root, "home2");
				const memory2 = join(root, "memory2");
				const cfg2 = join(root, "custom-only.json");
				mkdirSync(home2, { recursive: true });
				installCustomMcpAdapter({
					configPath: cfg2,
					rootKey: "servers",
					mode: "mcp",
					clueBin: "/opt/bin/clue",
					homeDir: home2,
					clueHome: memory2,
				});
				expect(readJsonObject(cfg2).servers.clue.args).toEqual(["mcp"]);
				const removedOnly = uninstallCustomMcpAdapter({ configPath: cfg2, homeDir: home2, clueHome: memory2 });
				expect(removedOnly.ok).toBe(true);
				expect(readJsonObject(cfg2).servers.clue).toBeUndefined();
				expect(existsSync(join(home2, ".agents", "skills", "clue", "SKILL.md"))).toBe(false);

				const home3 = join(root, "home3");
				const memory3 = join(root, "memory3");
				mkdirSync(home3, { recursive: true });
				installCliSkillOnly({ homeDir: home3, clueHome: memory3 });
				const noChanges = uninstallHarnessAdapter({ target: "zed", homeDir: home3, clueHome: memory3, platform: "linux" });
				expect(noChanges.ok).toBe(true);
				expect(noChanges.changes).toHaveLength(0);
				expect(noChanges.notes.join("\n")).not.toContain("keep shared skill");
				expect(existsSync(join(home3, ".agents", "skills", "clue", "SKILL.md"))).toBe(true);

				const skipHome = join(root, "skip-home");
				const skipMemory = join(root, "skip-memory");
				mkdirSync(join(skipHome, ".cursor"), { recursive: true });
				installHarnessAdapter({
					target: "cursor",
					homeDir: skipHome,
					clueHome: skipMemory,
					clueBin: "/opt/bin/clue",
					platform: "linux",
				});
				const skipped = uninstallHarnessAdapter({
					target: "cursor",
					homeDir: skipHome,
					clueHome: skipMemory,
					platform: "linux",
					skipSharedSkillCleanup: true,
				});
				expect(skipped.ok).toBe(true);
				expect(skipped.changes.length).toBeGreaterThan(0);
				expect(skipped.notes.join("\n")).not.toContain("keep shared skill");
				const cleanupResult = cleanupSharedSkillIfUnused({
					homeDir: skipHome,
					clueHome: skipMemory,
					platform: "linux",
				});
				expect(cleanupResult.ok).toBe(true);
				expect(cleanupResult.changes.some(change => change.startsWith("remove skill"))).toBe(true);
				expect(existsSync(join(skipHome, ".agents", "skills", "clue", "SKILL.md"))).toBe(false);
			} finally {
				cleanup();
			}
		});
	});

	test("CLI custom/cli installs and uninstall --all clean once without repeated keep messages", () => {
		const { root, cleanup } = tempDir("clue-v2-cli-state-");
		try {
			const home = join(root, "home");
			const memory = join(root, "memory");
			const cfg = join(root, "cli-custom.json");
			mkdirSync(home, { recursive: true });
			writeFileSync(cfg, '{\n  "servers": { "other": { "command": "/other" } }\n}\n');
			const extraEnv: Record<string, string | undefined> = {
				XDG_CONFIG_HOME: join(home, ".config"),
				XDG_DATA_HOME: join(home, ".local", "share"),
				APPDATA: join(home, "AppData", "Roaming"),
				LOCALAPPDATA: join(home, "AppData", "Local"),
			};
			const custom = runCli(
				[
					"install",
					"custom",
					"--mcp-config",
					cfg,
					"--root-key",
					"servers",
					"--mode",
					"mcp-compact",
					"--type-stdio",
					"--bin",
					"/opt/bin/clue",
				],
				{ home, memory, cwd: root, extraEnv },
			);
			expect(custom.status).toBe(0);
			expect(readJsonObject(cfg).servers.clue.type).toBe("stdio");
			expect(readJsonObject(cfg).servers.clue.args).toEqual(["mcp", "--profile", "compact"]);
			expect(readAdapterState(memory).customMcp[0]!.rootKey).toBe("servers");

			const cli = runCli(["install", "cli"], { home, memory, cwd: root, extraEnv });
			expect(cli.status).toBe(0);
			expect(readAdapterState(memory).cliSkillEnabled).toBe(true);

			const cursor = runCli(["install", "cursor", "--bin", "/opt/bin/clue"], { home, memory, cwd: root, extraEnv });
			expect(cursor.status).toBe(0);
			expect(readJsonObject(join(home, ".cursor", "mcp.json")).mcpServers.clue).not.toBeUndefined();

			const all = runCli(["uninstall", "--all"], { home, memory, cwd: root, extraEnv });
			expect(all.status).toBe(0);
			expect(readJsonObject(cfg).servers.clue).toBeUndefined();
			expect(readJsonObject(cfg).servers.other.command).toBe("/other");
			expect(readJsonObject(join(home, ".cursor", "mcp.json")).mcpServers.clue).toBeUndefined();
			const state = readAdapterState(memory);
			expect(state.customMcp).toEqual([]);
			expect(state.cliSkillEnabled).toBe(false);
			expect(existsSync(join(home, ".agents", "skills", "clue", "SKILL.md"))).toBe(false);
			expect(all.stdout).not.toContain("keep shared skill");

			const empty = runCli(["uninstall", "--all"], { home, memory, cwd: root, extraEnv });
			expect(empty.status).toBe(0);
			expect(empty.stdout).not.toContain("keep shared skill");
		} finally {
			cleanup();
		}
	});

	test("doctor --adapters reports per-harness capabilities (boot injection, turn notices, tool logs)", () => {
		const { root, cleanup } = tempDir("clue-v2-doctor-caps-");
		try {
			const home = join(root, "home");
			const memory = join(root, "memory");
			mkdirSync(join(home, ".omp"), { recursive: true });
			mkdirSync(join(home, ".cursor"), { recursive: true });
			mkdirSync(join(home, ".gemini", "antigravity"), { recursive: true });
			const extraEnv = {
				XDG_CONFIG_HOME: join(home, ".config"),
				XDG_DATA_HOME: join(home, ".local", "share"),
				APPDATA: join(home, "AppData", "Roaming"),
				LOCALAPPDATA: join(home, "AppData", "Local"),
			};
			expect(runCli(["install", "omp", "--bin", "/opt/bin/clue"], { home, memory, cwd: root, extraEnv }).status).toBe(0);
			expect(runCli(["install", "cursor", "--bin", "/opt/bin/clue"], { home, memory, cwd: root, extraEnv }).status).toBe(0);

			const docText = runCli(["doctor", "--adapters"], { home, memory, cwd: root, extraEnv });
			expect(docText.status).toBe(0);
			expect(docText.stdout).toContain("开场注入 ✓ · 每轮提醒 ✓ · 工具记录 ✓");
			expect(docText.stdout).toContain("开场注入 ✗ · 每轮提醒 ✗ · 工具记录 ✗");

			const docJson = runCli(["doctor", "--adapters", "--json"], { home, memory, cwd: root, extraEnv });
			const parsed = JSON.parse(docJson.stdout) as {
				adapters: Array<{
					harness: string;
					capabilities: { bootInject: boolean; turnNotice: boolean; userNotices: string; toolRecords: boolean };
				}>;
			};
			const byName = new Map(parsed.adapters.map(a => [a.harness, a.capabilities]));
			expect(byName.get("omp")).toEqual({ bootInject: true, turnNotice: true, userNotices: "direct", toolRecords: true });
			expect(byName.get("agy")).toEqual({ bootInject: true, turnNotice: true, userNotices: "via-model", toolRecords: true });
			expect(byName.get("cursor")).toEqual({ bootInject: false, turnNotice: false, userNotices: "none", toolRecords: false });
		} finally {
			cleanup();
		}
	});
});
