import { describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const CLI = resolve(import.meta.dir, "..", "src", "cli.ts");

function sandbox() {
	const root = mkdtempSync(join(tmpdir(), "clue-setup-test-"));
	const home = join(root, "home");
	const memory = join(root, "memory");
	mkdirSync(home, { recursive: true });
	return { root, home, memory };
}

function setupTestEnv(home: string, memory: string, path?: string): Record<string, string | undefined> {
	const env: Record<string, string | undefined> = {
		...process.env,
		HOME: home,
		USERPROFILE: home,
		CLUE_HOME: memory,
		XDG_CONFIG_HOME: join(home, ".config"),
		XDG_DATA_HOME: join(home, ".local", "share"),
		APPDATA: join(home, "AppData", "Roaming"),
		LOCALAPPDATA: join(home, "AppData", "Local"),
		CLUE_LANG: "zh",
	};
	for (const key of ["CLUE_ROLE", "CLUE_HARNESS", "CLUE_CLEAN", "CLUE_MODE"]) delete env[key];
	for (const key of Object.keys(env)) {
		if (
			key.startsWith("WORKBUDDY_") ||
			key.startsWith("CODEBUDDY_") ||
			key.startsWith("KIMI_CODE_") ||
			key === "MINIMAX_DATA_DIR"
		) {
			delete env[key];
		}
	}
	if (path) env.PATH = path;
	return env;
}

function runSetupCli(root: string, home: string, memory: string, args: string[] = [], path?: string) {
	return spawnSync(process.execPath, [CLI, "setup", ...args], {
		encoding: "utf8",
		timeout: 30000,
		cwd: root,
		env: setupTestEnv(home, memory, path),
	});
}

function shellQuote(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

function runInteractiveSetupCli(root: string, home: string, memory: string, input: string) {
	const env = setupTestEnv(home, memory);
	const outFile = join(root, "interactive.log");
	const command = `${shellQuote(process.execPath)} ${shellQuote(CLI)} setup`;
	const scriptCommand =
		process.platform === "darwin"
			? `script -q /dev/null ${command}`
			: `script -q -e -c ${shellQuote(command)} /dev/null`;
	const shellCommand = `(sleep 0.3; printf '%s' ${shellQuote(input)}; sleep 0.1) | ${scriptCommand} > ${shellQuote(outFile)} 2>&1`;
	const result = spawnSync("sh", ["-c", shellCommand], {
		cwd: root,
		env,
		encoding: "utf8",
		timeout: 30000,
	});
	return {
		status: result.status,
		stdout: existsSync(outFile) ? readFileSync(outFile, "utf8") : (result.stdout ?? ""),
		stderr: result.stderr ?? "",
	};
}

describe("clue setup onboarding", () => {
	test("dry-run is read-only and emits one JSON report", () => {
		const { root, home, memory } = sandbox();
		try {
			mkdirSync(join(home, ".claude"));
			const result = runSetupCli(root, home, memory, ["--dry-run", "--json"]);
			expect(result.status).toBe(0);
			const report = JSON.parse(result.stdout);
			expect(report.ok).toBe(true);
			expect(report.dryRun).toBe(true);
			expect(report.adapters.map((item: { harness: string }) => item.harness)).toEqual(["claude"]);
			expect(existsSync(memory)).toBe(false);
			expect(existsSync(join(home, ".claude", "settings.json"))).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 30000);

	test("sets up every detected tool, preserves private config, and is idempotent", () => {
		const { root, home, memory } = sandbox();
		try {
			for (const dir of [".claude", ".codex", ".gemini", ".omp", ".pi", ".config/opencode", ".hermes"]) {
				mkdirSync(join(home, dir), { recursive: true });
			}
			const first = runSetupCli(root, home, memory, ["--yes", "--json"]);
			expect(first.status).toBe(0);
			const report = JSON.parse(first.stdout);
			expect(report.ok).toBe(true);
			expect(report.adapters).toHaveLength(7);
			expect(report.adapters.find((item: { harness: string }) => item.harness === "hermes").status).toBe("manual");
			expect(report.storage.status).toBe("verified");
			expect(report.index.status).toBe("applied");
			expect(existsSync(join(home, ".omp", "agent", "extensions", "clue-memory.ts"))).toBe(true);
			expect(existsSync(join(home, ".pi", "agent", "extensions", "clue-memory.ts"))).toBe(true);
			const tracked = execFileSync("git", ["-C", memory, "ls-files"], { encoding: "utf8" }).trim().split("\n").sort();
			expect(tracked).toEqual([".gitignore", "briefs.json", "memories.jsonl"]);

			writeFileSync(join(memory, "clue.config.json"), '{"limits":{"bootCoreChars":1800}}\n');
			const second = runSetupCli(root, home, memory, ["--yes", "--json"]);
			expect(second.status).toBe(0);
			expect(JSON.parse(second.stdout).ok).toBe(true);
			expect(execFileSync("git", ["-C", memory, "rev-list", "--count", "HEAD"], { encoding: "utf8" }).trim()).toBe("1");
			expect(execFileSync("git", ["-C", memory, "ls-files"], { encoding: "utf8" })).not.toContain("clue.config.json");
			expect(readFileSync(join(memory, "clue.config.json"), "utf8")).toContain("1800");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 30000);

	test("installs without harnesses but strict mode reports the missing tools", () => {
		const { root, home, memory } = sandbox();
		try {
			const result = runSetupCli(root, home, memory, ["--yes", "--json"]);
			expect(result.status).toBe(0);
			const report = JSON.parse(result.stdout);
			expect(report.ok).toBe(true);
			expect(report.adapters).toEqual([]);
			expect(existsSync(join(memory, ".git", "HEAD"))).toBe(true);

			const strict = runSetupCli(root, home, memory, ["--yes", "--strict", "--json"]);
			expect(strict.status).toBe(1);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 30000);

	test("preflight failure causes zero writes and strict mode rejects manual steps", () => {
		const { root, home, memory } = sandbox();
		try {
			mkdirSync(memory, { recursive: true });
			writeFileSync(join(memory, "memories.jsonl"), "{broken json\n");
			mkdirSync(join(home, ".claude"));
			const failed = runSetupCli(root, home, memory, ["--yes", "--json"]);
			expect(failed.status).toBe(1);
			const report = JSON.parse(failed.stdout);
			expect(report.preflight.ok).toBe(false);
			expect(report.storage.status).toBe("skipped");
			expect(existsSync(join(home, ".claude", "settings.json"))).toBe(false);
			expect(existsSync(join(memory, ".git"))).toBe(false);

			const strictRoot = mkdtempSync(join(tmpdir(), "clue-setup-strict-"));
			try {
				const strictHome = join(strictRoot, "home");
				mkdirSync(join(strictHome, ".hermes"), { recursive: true });
				const strict = runSetupCli(strictRoot, strictHome, join(strictRoot, "memory"), ["--yes", "--strict", "--json"]);
				expect(strict.status).toBe(1);
				const strictReport = JSON.parse(strict.stdout);
				expect(strictReport.adapters[0].status).toBe("manual");
				expect(strictReport.ok).toBe(false);
			} finally {
				rmSync(strictRoot, { recursive: true, force: true });
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 30000);

	test("strict dry-run respects already-wired Hermes and rejects duplicate extensions", () => {
		const { root, home, memory } = sandbox();
		try {
			mkdirSync(join(home, ".hermes"), { recursive: true });
			writeFileSync(join(home, ".hermes", "config.yaml"), 'memory_enabled: false\nhooks:\n  pre_llm_call:\n    - command: "clue hook prompt --harness hermes"\n');
			const wired = runSetupCli(root, home, memory, ["--strict", "--dry-run", "--json"]);
			expect(wired.status).toBe(0);
			expect(JSON.parse(wired.stdout).adapters[0].status).toBe("planned");

			const piDir = join(home, ".pi", "agent", "extensions");
			mkdirSync(piDir, { recursive: true });
			writeFileSync(join(piDir, "clue-memory.ts"), "// generated\n");
			writeFileSync(join(piDir, "other-clue.ts"), "import { buildBootSnapshot } from 'clue';\n");
			const duplicate = runSetupCli(root, home, memory, ["--dry-run", "--json"]);
			expect(duplicate.status).toBe(1);
			expect(JSON.parse(duplicate.stdout).adapters.find((item: { harness: string }) => item.harness === "pi").status).toBe("failed");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 30000);

	test("unreadable memory paths produce a JSON failure report", () => {
		const { root, home, memory } = sandbox();
		try {
			mkdirSync(join(memory, "memories.jsonl"), { recursive: true });
			mkdirSync(join(home, ".claude"));
			const result = runSetupCli(root, home, memory, ["--yes", "--json"]);
			expect(result.status).toBe(1);
			const report = JSON.parse(result.stdout);
			expect(report.preflight.ok).toBe(false);
			expect(report.storage.status).toBe("skipped");
			expect(existsSync(join(home, ".claude", "settings.json"))).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 30000);

	test("missing Git fails before creating memory or adapter files", () => {
		const { root, home, memory } = sandbox();
		try {
			mkdirSync(join(home, ".claude"));
			const result = runSetupCli(root, home, memory, ["--yes", "--json"], "/nonexistent");
			expect(result.status).toBe(1);
			const report = JSON.parse(result.stdout);
			expect(report.preflight.errors.join(" ")).toContain("Git");
			expect(existsSync(memory)).toBe(false);
			expect(existsSync(join(home, ".claude", "settings.json"))).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 30000);

	test("legacy stores require explicit migration instead of silent setup changes", () => {
		const { root, home, memory } = sandbox();
		try {
			mkdirSync(memory, { recursive: true });
			writeFileSync(join(memory, "PROFILE.md"), "# Preferences\n- Keep replies concise.\n");
			mkdirSync(join(home, ".claude"));
			const result = runSetupCli(root, home, memory, ["--yes", "--json"]);
			expect(result.status).toBe(1);
			const report = JSON.parse(result.stdout);
			expect(report.preflight.errors.join(" ")).toContain("clue migrate");
			expect(existsSync(join(memory, "memories.jsonl"))).toBe(false);
			expect(existsSync(join(home, ".claude", "settings.json"))).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 30000);

	test("non-TTY setup without explicit authorization only discovers and writes nothing", () => {
		const { root, home, memory } = sandbox();
		try {
			mkdirSync(join(home, ".claude"), { recursive: true });
			mkdirSync(join(home, ".cursor"), { recursive: true });
			const text = runSetupCli(root, home, memory, []);
			expect(text.status).toBe(0);
			expect(text.stdout).toContain("claude");
			expect(text.stdout).toContain("cursor");
			expect(text.stdout).toContain("clue setup --yes");
			expect(text.stdout).toContain("交互选择接入方式");
			expect(existsSync(memory)).toBe(false);
			expect(existsSync(join(home, ".claude", "settings.json"))).toBe(false);
			expect(existsSync(join(home, ".claude.json"))).toBe(false);
			expect(existsSync(join(home, ".cursor", "mcp.json"))).toBe(false);
			expect(existsSync(join(home, ".agents", "skills", "clue", "SKILL.md"))).toBe(false);

			const json = runSetupCli(root, home, memory, ["--json"]);
			expect(json.status).toBe(0);
			const payload = JSON.parse(json.stdout) as {
				actionRequired: boolean;
				discovery: {
					preflight: { ok: boolean };
					adapters: Array<{ harness: string; recommendedMode: string; supportedModes: string[] }>;
					genericOptions: Array<{ id: string }>;
					customMcp: unknown[];
					cliSkillEnabled: boolean;
				};
			};
			expect(payload.actionRequired).toBe(true);
			expect(payload.discovery.preflight.ok).toBe(true);
			expect(payload.discovery.adapters.map(item => item.harness)).toEqual(["claude", "cursor"]);
			expect(payload.discovery.adapters.find(item => item.harness === "cursor")?.recommendedMode).toBe("mcp");
			expect(payload.discovery.adapters.find(item => item.harness === "cursor")?.supportedModes).toEqual([
				"native",
				"mcp",
				"mcp-compact",
				"cli",
			]);
			expect(payload.discovery.genericOptions.map(item => item.id)).toEqual(["custom-mcp", "cli"]);
			expect(payload.discovery.customMcp).toEqual([]);
			expect(payload.discovery.cliSkillEnabled).toBe(false);
			expect(existsSync(memory)).toBe(false);
			expect(existsSync(join(home, ".claude", "settings.json"))).toBe(false);

			const explicitDiscover = runSetupCli(root, home, memory, ["--discover", "--json"]);
			expect(explicitDiscover.status).toBe(0);
			const report = JSON.parse(explicitDiscover.stdout) as { preflight: { ok: boolean }; adapters: Array<{ harness: string }> };
			expect(report.preflight.ok).toBe(true);
			expect(report.adapters.map(item => item.harness)).toEqual(["claude", "cursor"]);
			expect(existsSync(memory)).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 30000);

	test("setup --modes switches selected integrations and verifies each chosen mode", () => {
		const { root, home, memory } = sandbox();
		try {
			for (const dir of [".claude", ".cursor", ".hermes"]) {
				mkdirSync(join(home, dir), { recursive: true });
			}
			const native = runSetupCli(root, home, memory, ["--yes", "--targets", "claude", "--json"]);
			expect(native.status).toBe(0);
			expect(JSON.parse(native.stdout).ok).toBe(true);
			expect(existsSync(join(home, ".claude", "settings.json"))).toBe(true);
			expect(readFileSync(join(home, ".claude", "settings.json"), "utf8")).toMatch(/hook session-start --harness claude/);

			const switched = runSetupCli(root, home, memory, [
				"--yes",
				"--modes",
				"claude:mcp,cursor:mcp-compact,hermes:cli",
				"--json",
			]);
			expect(switched.status).toBe(0);
			const report = JSON.parse(switched.stdout) as {
				ok: boolean;
				adapters: Array<{ harness: string; status: string }>;
			};
			expect(report.ok).toBe(true);
			expect(report.adapters.map(item => item.harness)).toEqual(["claude", "hermes", "cursor"]);
			expect(report.adapters.every(item => item.status === "verified")).toBe(true);

			expect(readFileSync(join(home, ".claude", "settings.json"), "utf8")).not.toMatch(/hook (?:session-start|prompt) --harness claude/);
			const claudeMcp = JSON.parse(readFileSync(join(home, ".claude.json"), "utf8")) as {
				mcpServers: Record<string, { args: string[]; env: Record<string, string> }>;
			};
			expect(claudeMcp.mcpServers.clue!.args.slice(-1)).toEqual(["mcp"]);
			expect(claudeMcp.mcpServers.clue!.env.CLUE_BOOT_CHANNEL).toBe("mcp");

			const cursorMcp = JSON.parse(readFileSync(join(home, ".cursor", "mcp.json"), "utf8")) as {
				mcpServers: Record<string, { args: string[]; env: Record<string, string> }>;
			};
			expect(cursorMcp.mcpServers.clue!.args.slice(-3)).toEqual(["mcp", "--profile", "compact"]);
			expect(cursorMcp.mcpServers.clue!.env.CLUE_BOOT_CHANNEL).toBe("mcp");
			expect(existsSync(join(home, ".hermes", "skills", "clue", "SKILL.md"))).toBe(true);
			expect(existsSync(join(home, ".agents", "skills", "clue", "SKILL.md"))).toBe(true);
			expect(existsSync(join(home, ".hermes", "config.yaml"))).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 30000);

	test("setup --mcp-config previews in dry-run and installs custom MCP with selected profile", () => {
		const { root, home, memory } = sandbox();
		try {
			const configPath = join(root, "custom-mcp.json");
			writeFileSync(configPath, '{\n  // keep\n  "mcpServers": { "other": { "command": "/other" } }\n}\n');
			const before = readFileSync(configPath, "utf8");
			const dry = runSetupCli(root, home, memory, ["--dry-run", "--mcp-config", configPath, "--json"]);
			expect(dry.status).toBe(0);
			const dryReport = JSON.parse(dry.stdout) as {
				dryRun: boolean;
				ok: boolean;
				customMcp?: { status: string; configPath: string };
			};
			expect(dryReport.dryRun).toBe(true);
			expect(dryReport.ok).toBe(true);
			expect(dryReport.customMcp?.status).toBe("planned");
			expect(readFileSync(configPath, "utf8")).toBe(before);
			expect(existsSync(memory)).toBe(false);

			const real = runSetupCli(root, home, memory, [
				"--yes",
				"--mode",
				"mcp-compact",
				"--mcp-config",
				configPath,
				"--json",
			]);
			expect(real.status).toBe(0);
			const report = JSON.parse(real.stdout) as {
				ok: boolean;
				customMcp?: { status: string; configPath: string };
			};
			expect(report.ok).toBe(true);
			expect(report.customMcp?.status).toBe("verified");
			const config = JSON.parse(readFileSync(configPath, "utf8").replace(/^\s*\/\/.*$/gm, "")) as {
				mcpServers: Record<string, { command?: string; args: string[]; env: Record<string, string> }>;
			};
			expect(config.mcpServers.clue!.args.slice(-3)).toEqual(["mcp", "--profile", "compact"]);
			expect(config.mcpServers.clue!.env.CLUE_BOOT_CHANNEL).toBe("mcp");
			expect(config.mcpServers.other!.command).toBe("/other");
			expect(readFileSync(configPath, "utf8")).toContain("// keep");
			expect(existsSync(join(memory, ".adapters.json"))).toBe(true);
			expect(existsSync(join(memory, ".git", "HEAD"))).toBe(true);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 30000);

	test("setup --mcp-config without --yes only configures the custom MCP file", () => {
		const { root, home, memory } = sandbox();
		try {
			mkdirSync(join(home, ".claude"), { recursive: true });
			const configPath = join(root, "custom-only.json");
			writeFileSync(configPath, '{\n  "mcpServers": { "other": { "command": "/other" } }\n}\n');
			const result = runSetupCli(root, home, memory, ["--mcp-config", configPath, "--json"]);
			expect(result.status).toBe(0);
			const report = JSON.parse(result.stdout) as {
				ok: boolean;
				adapters: unknown[];
				customMcp?: { status: string };
			};
			expect(report.ok).toBe(true);
			expect(report.adapters).toEqual([]);
			expect(report.customMcp?.status).toBe("verified");
			const config = JSON.parse(readFileSync(configPath, "utf8")) as {
				mcpServers: Record<string, { command?: string; args?: string[] }>;
			};
			expect(config.mcpServers.clue!.args?.slice(-1)).toEqual(["mcp"]);
			expect(config.mcpServers.other!.command).toBe("/other");
			expect(existsSync(join(home, ".claude", "settings.json"))).toBe(false);
			expect(existsSync(join(home, ".claude.json"))).toBe(false);
			expect(existsSync(join(memory, ".git", "HEAD"))).toBe(true);
			const text = runSetupCli(root, home, join(root, "memory-text"), [
				"--mcp-config",
				configPath,
			]);
			expect(text.status).toBe(0);
			expect(text.stdout).toContain("请新开一个 AI 会话开始使用。");
			expect(text.stdout).not.toContain("安装 AI 工具后重新运行 clue setup");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 30000);

	test("TTY wizard supports cancel with zero writes and enter-to-install recommended", () => {
		if (process.platform !== "darwin" && process.platform !== "linux") return;
		const probe = spawnSync("sh", ["-c", "command -v script"], { encoding: "utf8" });
		if (probe.status !== 0) return;
		const { root, home, memory } = sandbox();
		try {
			mkdirSync(join(home, ".claude"), { recursive: true });
			mkdirSync(join(home, ".cursor"), { recursive: true });
			const cancelled = runInteractiveSetupCli(root, home, memory, "4\n");
			expect(cancelled.status).toBe(0);
			expect(cancelled.stdout).toContain("[1 / 回车] 一键按推荐安装（直接配置以上全部工具）");
			expect(cancelled.stdout).toContain("[2] 逐个选择接入方式或跳过（native / mcp / mcp-compact / cli / skip）");
			expect(cancelled.stdout).toContain("[3] 添加自定义 MCP 配置文件路径");
			expect(cancelled.stdout).toContain("[4] 取消（不修改任何文件）");
			expect(cancelled.stdout).toContain("已取消，未修改任何文件");
			expect(existsSync(memory)).toBe(false);
			expect(existsSync(join(home, ".claude", "settings.json"))).toBe(false);
			expect(existsSync(join(home, ".cursor", "mcp.json"))).toBe(false);

			const accepted = runInteractiveSetupCli(root, home, memory, "\n");
			expect(accepted.status).toBe(0);
			expect(accepted.stdout).toContain("clue setup 完成");
			expect(existsSync(memory)).toBe(true);
			expect(existsSync(join(home, ".claude", "settings.json"))).toBe(true);
			expect(existsSync(join(home, ".cursor", "mcp.json"))).toBe(true);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 30000);
});
