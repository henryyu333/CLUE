import { describe, expect, test } from "bun:test";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { inspectHarnessAdapters, installHarnessAdapter, isClueGuardHook, isClueHook, isCompiledBinary } from "../src/adapters/install.ts";
import { ensureMemoryGit, isHarnessInternalDir, resolveProjectIdentity } from "../src/core/index.ts";
import { deriveProjectFromPath, indexRecallSessions, isTempDirectory, recallSessions } from "../src/recall/index.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");

describe("cross-platform paths, Git settings, and Windows recall parity", () => {
	test("handles Windows drive-letter casing, plugin dirs, encoded folders, and temp noise", () => {
		const winHome = "C:\\Users\\Alice";
		expect(isHarnessInternalDir("c:\\users\\alice\\.gemini\\config\\plugins\\clue", winHome)).toBe(true);
		expect(resolveProjectIdentity("c:\\users\\alice", undefined, {}, undefined, winHome).projectKey).toBeNull();
		expect(resolveProjectIdentity("c:\\users\\alice\\workspace", undefined, {}, undefined, winHome).projectKey).toBeNull();
		expect(resolveProjectIdentity("c:\\users\\alice\\.gemini\\config\\plugins\\clue", undefined, {}, undefined, winHome).projectKey).toBeNull();

		expect(deriveProjectFromPath("c:\\users\\alice", undefined, undefined, {}, undefined, winHome)).toBe("global");
		expect(deriveProjectFromPath("c:\\users\\alice\\workspace\\demo-app", undefined, undefined, {}, undefined, winHome)).toBe("demo-app");
		expect(deriveProjectFromPath("c:\\users\\alice\\AIProjects\\demo", undefined, undefined, {}, undefined, winHome)).toBe("aiprojects/demo");
		expect(deriveProjectFromPath("C--Users-alice-workspace-demo-app", undefined, undefined, {}, undefined, winHome)).toBe("demo-app");

		expect(isTempDirectory("C:\\Users\\Alice\\AppData\\Local\\Temp\\clue-123")).toBe(true);
		expect(isTempDirectory("C:\\Windows\\Temp\\scratch")).toBe(true);
		expect(isTempDirectory("D:\\temp\\job")).toBe(true);
	});

	test("infers project from Windows paths in AGY transcripts and flags Windows Claude temp folders as noise", () => {
		const fakeHome = mkdtempSync(join(tmpdir(), "clue-win-recall-"));
		const recallDb = join(fakeHome, "recall.db");
		try {
			const agyLogs = join(fakeHome, ".gemini", "antigravity-cli", "brain", "win-conv-1", ".system_generated", "logs");
			mkdirSync(agyLogs, { recursive: true });
			const agyLines = [
				JSON.stringify({
					type: "USER_INPUT",
					source: "USER_EXPLICIT",
					created_at: "2026-12-10T10:00:00Z",
					content: "Check C:\\Users\\Alice\\workspace\\demo-app\\main.go and C:\\Users\\Alice\\workspace\\demo-app\\ui\\panel.go",
				}),
				JSON.stringify({
					type: "PLANNER_RESPONSE",
					created_at: "2026-12-10T10:00:05Z",
					content: "Updated C:/Users/Alice/workspace/demo-app/internal/memory.go for winprojectmarker.",
				}),
			];
			writeFileSync(join(agyLogs, "transcript_full.jsonl"), `${agyLines.join("\n")}\n`, "utf8");

			const claudeWinTemp = join(fakeHome, ".claude", "projects", "C--Users-Alice-AppData-Local-Temp-helper123");
			mkdirSync(claudeWinTemp, { recursive: true });
			writeFileSync(
				join(claudeWinTemp, "tmp.jsonl"),
				JSON.stringify({
					type: "user",
					timestamp: "2026-12-10T10:05:00Z",
					message: { role: "user", content: "wintempnoisesentinel" },
				}),
				"utf8",
			);

			indexRecallSessions(recallDb, { homeDir: fakeHome });
			const agyHits = recallSessions(recallDb, { query: "winprojectmarker", project: "demo-app" });
			expect(agyHits).toHaveLength(1);
			expect(agyHits[0]!.project).toBe("demo-app");

			expect(recallSessions(recallDb, { query: "wintempnoisesentinel" })).toHaveLength(0);
			expect(recallSessions(recallDb, { query: "wintempnoisesentinel", includeNoise: true })).toHaveLength(1);
		} finally {
			rmSync(fakeHome, { recursive: true, force: true });
		}
	});

	test("configures core.autocrlf=false and core.quotepath=false on new memory git repos", () => {
		const memDir = mkdtempSync(join(tmpdir(), "clue-git-cfg-"));
		try {
			ensureMemoryGit(memDir);
			const autocrlf = execFileSync("git", ["-C", memDir, "config", "--get", "core.autocrlf"], { encoding: "utf8" }).trim();
			const quotepath = execFileSync("git", ["-C", memDir, "config", "--get", "core.quotepath"], { encoding: "utf8" }).trim();
			expect(autocrlf).toBe("false");
			expect(quotepath).toBe("false");
		} finally {
			rmSync(memDir, { recursive: true, force: true });
		}
	});
});

describe("cross-platform adapter wiring and standalone binary behavior", () => {
	test("wires Windows standalone binary hooks per shell, strips legacy guard hooks, stays idempotent, and installs compiled OMP", () => {
		const fakeHome = mkdtempSync(join(tmpdir(), "clue-win-adapter-"));
		try {
			expect(isCompiledBinary("/$bunfs/root/clue")).toBe(true);
			expect(isCompiledBinary("B:\\~BUN\\root\\clue.exe")).toBe(true);
			expect(isCompiledBinary("/Users/alice/workspace/clue/src/adapters/install.ts")).toBe(false);

			const exePath = "C:\\Users\\用户 space\\Apps\\clue.exe";
			// Seed an old guard hook plus duplicate/CR-corrupted SessionStart hooks in Claude settings
			mkdirSync(join(fakeHome, ".claude"), { recursive: true });
			writeFileSync(
				join(fakeHome, ".claude", "settings.json"),
				JSON.stringify({
					hooks: {
						PreToolUse: [{ hooks: [{ type: "command", command: '"C:/Users/Alice/clue.exe" hook guard --harness claude' }] }],
						SessionStart: [
							{ hooks: [{ type: "command", command: "C:/Users/Alice/.local/bin/clue.cmd hook session-start --harness claude" }] },
							{ hooks: [{ type: "command", command: "C:/Users/Alice/.local/bin/clue\r hook session-start --harness claude" }] },
							{ hooks: [{ type: "command", command: "C:/Users/Alice/.local/bin/clue hook session-start --harness claude" }] },
						],
					},
				}),
				"utf8",
			);

			const claudeRes = installHarnessAdapter({
				target: "claude",
				homeDir: fakeHome,
				clueHome: join(fakeHome, ".clue"),
				platform: "win32",
				compiled: true,
				execPath: exePath,
			});
			expect(claudeRes.ok).toBe(true);
			expect(claudeRes.changes.some(c => c.includes("remove 1 obsolete"))).toBe(true);

			const claudeSettings = JSON.parse(readFileSync(join(fakeHome, ".claude", "settings.json"), "utf8"));
			expect(claudeSettings.hooks.PreToolUse).toBeUndefined();
			expect(claudeSettings.hooks.SessionStart).toHaveLength(1);
			const claudeHookCmd = claudeSettings.hooks.SessionStart[0].hooks[0].command as string;
			// Claude on Windows uses Git Bash -> forward slashes + double quotes
			const expectedHomeArg = ` --home "${join(fakeHome, ".clue").replaceAll("\\", "/")}"`;
			expect(claudeHookCmd).toBe(`"C:/Users/用户 space/Apps/clue.exe" hook session-start --harness claude${expectedHomeArg}`);
			expect(isClueHook(claudeHookCmd)).toBe(true);
			expect(isClueGuardHook('"C:/Users/Alice/clue.exe" hook guard')).toBe(true);

			const claudeMcp = JSON.parse(readFileSync(join(fakeHome, ".claude.json"), "utf8")).mcpServers.clue;
			expect(claudeMcp.command).toBe(exePath);
			expect(claudeMcp.args).toEqual(["mcp"]);

			// Second install must be idempotent (no new backup files)
			const filesBefore = readdirSync(join(fakeHome, ".claude")).length;
			const claudeRes2 = installHarnessAdapter({
				target: "claude",
				homeDir: fakeHome,
				clueHome: join(fakeHome, ".clue"),
				platform: "win32",
				compiled: true,
				execPath: exePath,
			});
			expect(claudeRes2.changes.some(c => c.startsWith("backup "))).toBe(false);
			expect(readdirSync(join(fakeHome, ".claude")).length).toBe(filesBefore);

			// Codex/AGY on Windows with no-space binary path avoid unnecessary quotes (works across CMD & PowerShell)
			const simpleExe = "C:\\Tools\\clue.exe";
			installHarnessAdapter({
				target: "codex",
				homeDir: fakeHome,
				clueHome: join(fakeHome, ".clue"),
				platform: "win32",
				compiled: true,
				execPath: simpleExe,
			});
			const codexHooks = JSON.parse(readFileSync(join(fakeHome, ".codex", "hooks.json"), "utf8"));
			const codexHome = join(fakeHome, ".clue").replaceAll("/", "\\");
			const formattedCodexHome = /^[a-zA-Z0-9_.:\\-]+$/.test(codexHome) ? codexHome : `"${codexHome}"`;
			const expectedCodexHomeArg = ` --home ${formattedCodexHome}`;
			expect(codexHooks.hooks.UserPromptSubmit[0].hooks[0].command).toBe(
				`C:\\Tools\\clue.exe hook prompt --harness codex --with-boot${expectedCodexHomeArg}`,
			);
			const codexToml = readFileSync(join(fakeHome, ".codex", "config.toml"), "utf8");
			expect(codexToml).toContain(`command = ${JSON.stringify(simpleExe)}`);
			expect(codexToml).toContain('args = ["mcp"]');

			// OpenCode plugin uses single executable with empty prefix args
			installHarnessAdapter({
				target: "opencode",
				homeDir: fakeHome,
				clueHome: join(fakeHome, ".clue"),
				platform: "win32",
				compiled: true,
				execPath: exePath,
			});
			const ocPlugin = readFileSync(join(fakeHome, ".config", "opencode", "plugins", "clue-memory.js"), "utf8");
			expect(ocPlugin).toContain(`const CLUE_COMMAND = ${JSON.stringify(exePath)};`);
			expect(ocPlugin).toContain("const CLUE_ARGS = [];");

			// Standalone installs the embedded, self-contained OMP extension.
			const ompRes = installHarnessAdapter({
				target: "omp",
				homeDir: fakeHome,
				platform: "win32",
				compiled: true,
				execPath: exePath,
				extensionContent: 'var HARNESS = "__CLUE_INSTALL_HARNESS__";',
			});
			expect(ompRes.ok).toBe(true);
			const ompExt = readFileSync(join(fakeHome, ".omp", "agent", "extensions", "clue-memory.js"), "utf8");
			expect(ompExt).toContain('var HARNESS = "omp"');
			expect(ompExt).not.toContain(REPO_ROOT);
			expect(existsSync(join(fakeHome, ".omp", "agent", "extensions", "clue-memory.ts"))).toBe(false);

			// inspectHarnessAdapters detects wired Windows hooks cleanly
			const statuses = inspectHarnessAdapters(fakeHome);
			expect(statuses.find(s => s.harness === "claude")?.hookWired).toBe(true);
			expect(statuses.find(s => s.harness === "codex")?.hookWired).toBe(true);
			expect(statuses.find(s => s.harness === "opencode")?.hookWired).toBe(true);
		} finally {
			rmSync(fakeHome, { recursive: true, force: true });
		}
	});

	test("source extension install keeps the Pi TUI loader out of OMP and OpenCode", () => {
		const fakeHome = mkdtempSync(join(tmpdir(), "clue-source-ext-"));
		try {
			const common = { homeDir: fakeHome, clueHome: join(fakeHome, ".clue"), platform: process.platform, compiled: false };
			expect(installHarnessAdapter({ ...common, target: "omp" }).ok).toBe(true);
			expect(installHarnessAdapter({ ...common, target: "pi" }).ok).toBe(true);
			expect(installHarnessAdapter({ ...common, target: "opencode" }).ok).toBe(true);
			const ompExtension = readFileSync(join(fakeHome, ".omp", "agent", "extensions", "clue-memory.ts"), "utf8");
			expect(ompExtension).toContain('const HARNESS = "omp";');
			expect(ompExtension).not.toContain("@earendil-works/pi-tui");
			expect(ompExtension).not.toContain("__CLUE_PI_TUI_IMPORT__");
			const piExtension = readFileSync(join(fakeHome, ".pi", "agent", "extensions", "clue-memory.ts"), "utf8");
			expect(piExtension).toContain('const HARNESS = "pi";');
			expect(piExtension).toContain('import("@earendil-works/pi-tui")');
			expect(piExtension).not.toContain("__CLUE_PI_TUI_IMPORT__");
			const opencodePlugin = readFileSync(join(fakeHome, ".config", "opencode", "plugins", "clue-memory.js"), "utf8");
			expect(opencodePlugin).not.toContain("@earendil-works/pi-tui");
		} finally {
			rmSync(fakeHome, { recursive: true, force: true });
		}
	});

	test("switches generated extensions between source and bundled modes without duplicates", () => {
		const fakeHome = mkdtempSync(join(tmpdir(), "clue-extension-switch-"));
		try {
			const common = { homeDir: fakeHome, clueHome: join(fakeHome, ".clue"), platform: process.platform, execPath: "/opt/bin/clue" };
			const bundled = installHarnessAdapter({ ...common, target: "pi", compiled: true, extensionContent: 'var HARNESS = "__CLUE_INSTALL_HARNESS__";' });
			expect(bundled.ok).toBe(true);
			expect(existsSync(join(fakeHome, ".pi", "agent", "extensions", "clue-memory.js"))).toBe(true);

			const source = installHarnessAdapter({ ...common, target: "pi", compiled: false });
			expect(source.ok).toBe(true);
			expect(existsSync(join(fakeHome, ".pi", "agent", "extensions", "clue-memory.ts"))).toBe(true);
			expect(existsSync(join(fakeHome, ".pi", "agent", "extensions", "clue-memory.js"))).toBe(false);

			const bundledAgain = installHarnessAdapter({ ...common, target: "pi", compiled: true, extensionContent: 'var HARNESS = "__CLUE_INSTALL_HARNESS__";' });
			expect(bundledAgain.ok).toBe(true);
			expect(existsSync(join(fakeHome, ".pi", "agent", "extensions", "clue-memory.js"))).toBe(true);
			expect(existsSync(join(fakeHome, ".pi", "agent", "extensions", "clue-memory.ts"))).toBe(false);
		} finally {
			rmSync(fakeHome, { recursive: true, force: true });
		}
	});

	test("bundled migration dry-run does not flag the generated source extension as a duplicate", () => {
		const fakeHome = mkdtempSync(join(tmpdir(), "clue-extension-dry-run-"));
		try {
			const dir = join(fakeHome, ".pi", "agent", "extensions");
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, "clue-memory.ts"), "// Generated by `clue install pi`.\n");
			const result = installHarnessAdapter({
				target: "pi",
				homeDir: fakeHome,
				clueHome: join(fakeHome, ".clue"),
				platform: process.platform,
				compiled: true,
				execPath: "/opt/bin/clue",
				extensionContent: 'var HARNESS = "__CLUE_INSTALL_HARNESS__";',
				dryRun: true,
			});
			expect(result.ok).toBe(true);
			expect(result.notes.join("\n")).not.toContain("double-inject");
			expect(existsSync(join(dir, "clue-memory.ts"))).toBe(true);
			expect(existsSync(join(dir, "clue-memory.js"))).toBe(false);

			writeFileSync(join(dir, "clue-memory.ts"), "import { buildBootSnapshot } from 'user-extension';\n");
			const unmanaged = installHarnessAdapter({
				target: "pi",
				homeDir: fakeHome,
				clueHome: join(fakeHome, ".clue"),
				platform: process.platform,
				compiled: true,
				execPath: "/opt/bin/clue",
				extensionContent: 'var HARNESS = "__CLUE_INSTALL_HARNESS__";',
				dryRun: true,
			});
			expect(unmanaged.notes.join("\n")).toContain("double-inject");
		} finally {
			rmSync(fakeHome, { recursive: true, force: true });
		}
	});

	test("first CLI run initializes the memory Git repository before doctor checks it", () => {
		const sandbox = mkdtempSync(join(tmpdir(), "clue-first-run-"));
		const home = join(sandbox, "home");
		const clueHome = join(sandbox, "memory");
		mkdirSync(home, { recursive: true });
		const env = { ...process.env, HOME: home, USERPROFILE: home, CLUE_HOME: clueHome };
		try {
			const doctor = spawnSync(process.execPath, [join(REPO_ROOT, "src", "cli.ts"), "doctor", "--adapters", "--json"], {
				env,
				encoding: "utf8",
			});
			expect(doctor.status).toBe(0);
			const report = JSON.parse(doctor.stdout);
			expect(report.ok).toBe(true);
			expect(report.checks.find((check: { name: string }) => check.name === "Git repo").ok).toBe(true);
			expect(existsSync(join(clueHome, ".git"))).toBe(true);

			const secondDoctor = spawnSync(process.execPath, [join(REPO_ROOT, "src", "cli.ts"), "doctor", "--json"], {
				env,
				encoding: "utf8",
			});
			expect(secondDoctor.status).toBe(0);
			const commits = execFileSync("git", ["-C", clueHome, "rev-list", "--count", "HEAD"], { encoding: "utf8" }).trim();
			expect(commits).toBe("1");
		} finally {
			rmSync(sandbox, { recursive: true, force: true });
		}
	});

	test(
		"compiles to a standalone binary that runs CLI, stdin JSON, MCP stdio, and adapter install outside the repo",
		() => {
			const sandbox = mkdtempSync(join(tmpdir(), "clue 用户 bin "));
			const home = join(sandbox, "home");
			const clueHome = join(sandbox, "memory");
			const outBase = join(sandbox, "clue");
			const binPath = process.platform === "win32" ? `${outBase}.exe` : outBase;
			mkdirSync(home, { recursive: true });

			const existingBunBuilds = new Set(readdirSync(REPO_ROOT));
			try {
				try {
					execFileSync(process.execPath, ["run", "build"], {
						cwd: REPO_ROOT,
						encoding: "utf8",
					});
				} finally {
					// Bun leaves its hidden .*.bun-build compile intermediate in cwd; remove only files this build made.
					for (const name of readdirSync(REPO_ROOT)) {
						if (!/^\..+\.bun-build$/.test(name) || existingBunBuilds.has(name)) continue;
						rmSync(join(REPO_ROOT, name), { recursive: true, force: true });
					}
				}
				copyFileSync(join(REPO_ROOT, "dist", process.platform === "win32" ? "clue.exe" : "clue"), binPath);
				expect(existsSync(binPath)).toBe(true);

				const env = {
					...process.env,
					HOME: home,
					USERPROFILE: home,
					CLUE_HOME: clueHome,
				};

				// 1. CLI status + version from outside the repo
				const ver = execFileSync(binPath, ["version"], { cwd: sandbox, env, encoding: "utf8" }).trim();
				expect(ver).toMatch(/^clue \d+\.\d+\.\d+/);

				const status = JSON.parse(execFileSync(binPath, ["status", "--json"], { cwd: sandbox, env, encoding: "utf8" }));
				expect(status.health.metrics.totalActive).toBe(0);
				expect(existsSync(join(clueHome, ".git", "HEAD"))).toBe(true);

				// 2. Stdin JSON remember (x2) + list + undo (tests Unicode & pipe integrity without shell wrappers)
				execFileSync(binPath, ["remember"], {
					cwd: sandbox,
					env,
					encoding: "utf8",
					input: JSON.stringify({
						kind: "decision",
						scope: "demo-app",
						title: "单文件端到端验证",
						body: "独立二进制可直接通过管道写入中文记忆并提交 Git。",
					}),
				});
				execFileSync(binPath, ["remember"], {
					cwd: sandbox,
					env,
					encoding: "utf8",
					input: JSON.stringify({
						kind: "pitfall",
						scope: "demo-app",
						title: "临时待撤回条目",
						body: "用于验证独立二进制执行逻辑撤回。",
					}),
				});
				const listed = JSON.parse(execFileSync(binPath, ["list", "--json"], { cwd: sandbox, env, encoding: "utf8" }));
				expect(listed.memories).toHaveLength(2);
				expect(listed.memories.some((m: { title: string }) => m.title === "单文件端到端验证")).toBe(true);

				execFileSync(binPath, ["undo"], { cwd: sandbox, env, encoding: "utf8" });
				const afterUndo = JSON.parse(execFileSync(binPath, ["list", "--json"], { cwd: sandbox, env, encoding: "utf8" }));
				expect(afterUndo.memories).toHaveLength(1);
				expect(afterUndo.memories[0].title).toBe("单文件端到端验证");

				// 3. Install embedded adapters (SKILL.md + templates) without reading repo files
				for (const target of ["agy", "claude", "codex", "hermes", "opencode", "omp", "pi"] as const) {
					execFileSync(binPath, ["install", target], { cwd: sandbox, env, encoding: "utf8" });
				}
				expect(readFileSync(join(home, ".claude", "skills", "clue", "SKILL.md"), "utf8")).toContain("clue");
				const piExtension = readFileSync(join(home, ".pi", "agent", "extensions", "clue-memory.js"), "utf8");
				expect(piExtension).toContain('var HARNESS = "pi"');
				expect(piExtension).toContain('import("@earendil-works/pi-tui")');
				expect(piExtension).not.toContain("__CLUE_PI_TUI_IMPORT__");
				expect(piExtension).not.toContain(REPO_ROOT);
				const ompExtension = readFileSync(join(home, ".omp", "agent", "extensions", "clue-memory.js"), "utf8");
				expect(ompExtension).toContain('var HARNESS = "omp"');
				expect(ompExtension).not.toContain("@earendil-works/pi-tui");
				expect(ompExtension).not.toContain("__CLUE_PI_TUI_IMPORT__");
				expect(ompExtension).not.toContain(REPO_ROOT);
				const opencodePlugin = readFileSync(join(home, ".config", "opencode", "plugins", "clue-memory.js"), "utf8");
				expect(opencodePlugin).not.toContain("@earendil-works/pi-tui");
				const nodeSmoke = JSON.parse(execFileSync("node", [join(REPO_ROOT, "tests", "helpers", "node-runtime-smoke.ts"), REPO_ROOT, sandbox, join(home, ".pi", "agent", "extensions", "clue-memory.js")], {
					cwd: sandbox,
					env,
					encoding: "utf8",
					timeout: 20000,
				}));
				expect(nodeSmoke.runtime).toBe("node");
				expect(nodeSmoke.tools).toBeGreaterThanOrEqual(15);

				// 4. Wired MCP server answers JSON-RPC initialize directly via the standalone binary
				const claudeMcp = JSON.parse(readFileSync(join(home, ".claude.json"), "utf8")).mcpServers.clue;
				expect(claudeMcp.args).toEqual(["mcp"]);
				const mcpResp = execFileSync(claudeMcp.command, claudeMcp.args, {
					cwd: sandbox,
					env: { ...env, ...claudeMcp.env },
					encoding: "utf8",
					input: '{"jsonrpc":"2.0","id":1,"method":"initialize"}\n',
					timeout: 10000,
				});
				expect(mcpResp).toContain('"name":"clue"');

				// 5. Wired OpenCode plugin loads and injects <clue-memory> using the standalone binary
				const pluginUrl = pathToFileURL(join(home, ".config", "opencode", "plugins", "clue-memory.js")).href;
				const pluginOut = execFileSync(
					process.execPath,
					[
						"-e",
						`const { ClueMemoryPlugin, default: plugin } = await import(${JSON.stringify(pluginUrl)});
						 const hooks = await ClueMemoryPlugin({ directory: ${JSON.stringify(home)} });
						 const out = { system: [] };
						 await hooks["experimental.chat.system.transform"]({ sessionID: "s1" }, out);
						 const handlers = {};
						 await plugin.setup({ location: { directory: ${JSON.stringify(home)} }, session: { hook(name, fn) { handlers[name] = fn; } } });
						 const input = { sessionID: "s2", prompt: { text: "整理一下记忆" } };
						 await handlers.prompt(input);
						 const event = { sessionID: "s2", system: [] };
						 await handlers.context(event);
						 await handlers.context(event);
						 if (event.system.length !== 2 || !event.system[0].text.includes("<clue-memory ") || !event.system[1].text.includes("记忆体检与整理")) throw Error("OpenCode 2 injection mismatch");
						 if (input.prompt.text !== "整理一下记忆") throw Error("original user text changed");
						 console.log(JSON.stringify(out));`,
					],
					{ cwd: sandbox, env, encoding: "utf8", timeout: 10000 },
				);
				expect(JSON.parse(pluginOut).system[0]).toContain("<clue-memory ");

				// 6. Wired Claude SessionStart hook runs via shell
				const claudeSettings = JSON.parse(readFileSync(join(home, ".claude", "settings.json"), "utf8"));
				const hookCmd = claudeSettings.hooks.SessionStart[0].hooks[0].command as string;
				const shellBin =
					process.platform === "win32"
						? resolve(
								dirname(execFileSync("where.exe", ["git.exe"], { env, encoding: "utf8" }).trim().split(/\r?\n/)[0]!),
								"..",
								"bin",
								"bash.exe",
							)
						: "/bin/sh";
				const hookOut = execFileSync(shellBin, ["-c", hookCmd], {
					cwd: sandbox,
					env,
					input: JSON.stringify({ cwd: home }),
					encoding: "utf8",
					timeout: 10000,
				});
				expect(JSON.parse(hookOut).hookSpecificOutput.hookEventName).toBe("SessionStart");
		} finally {
			rmSync(sandbox, { recursive: true, force: true });
		}
	},
	30000,
);
});

function isolatedCliEnv(home: string, memory: string): Record<string, string | undefined> {
	const env: Record<string, string | undefined> = {
		...process.env,
		HOME: home,
		USERPROFILE: home,
		CLUE_HOME: memory,
		XDG_CONFIG_HOME: join(home, ".config"),
		XDG_DATA_HOME: join(home, ".local", "share"),
		APPDATA: join(home, "AppData", "Roaming"),
		LOCALAPPDATA: join(home, "AppData", "Local"),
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
	return env;
}

interface CliRunResult {
	status: number | null;
	stdout: string;
	stderr: string;
	elapsedMs: number;
}

function spawnCliWithOpenStdin(
	args: string[],
	cwd: string,
	env: Record<string, string | undefined>,
	initialInput = "",
): Promise<CliRunResult> {
	const started = Date.now();
	const child = spawn(process.execPath, [join(REPO_ROOT, "src", "cli.ts"), ...args], {
		cwd,
		env,
		stdio: ["pipe", "pipe", "pipe"],
	});
	let stdout = "";
	let stderr = "";
	child.stdout?.on("data", chunk => {
		stdout += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
	});
	child.stderr?.on("data", chunk => {
		stderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
	});
	if (initialInput) child.stdin?.write(initialInput);
	const killTimer = setTimeout(() => {
		child.kill("SIGKILL");
	}, 12000);
	const { promise, resolve } = Promise.withResolvers<CliRunResult>();
	const finish = (status: number | null, extra = ""): void => {
		clearTimeout(killTimer);
		child.stdin?.destroy?.();
		resolve({ status, stdout, stderr: `${stderr}${extra}`, elapsedMs: Date.now() - started });
	};
	child.on("close", code => finish(code));
	child.on("error", error => finish(null, error.message));
	return promise;
}

function spawnCliWithChunks(
	args: string[],
	cwd: string,
	env: Record<string, string | undefined>,
	chunks: string[],
): Promise<CliRunResult> {
	const started = Date.now();
	const child = spawn(process.execPath, [join(REPO_ROOT, "src", "cli.ts"), ...args], {
		cwd,
		env,
		stdio: ["pipe", "pipe", "pipe"],
	});
	let stdout = "";
	let stderr = "";
	child.stdout?.on("data", chunk => {
		stdout += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
	});
	child.stderr?.on("data", chunk => {
		stderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
	});
	let idx = 0;
	const pump = (): void => {
		if (idx >= chunks.length) {
			child.stdin?.end();
			return;
		}
		child.stdin?.write(chunks[idx++]!);
		setTimeout(pump, 15);
	};
	pump();
	const killTimer = setTimeout(() => {
		child.kill("SIGKILL");
	}, 12000);
	const { promise, resolve } = Promise.withResolvers<CliRunResult>();
	const finish = (status: number | null, extra = ""): void => {
		clearTimeout(killTimer);
		child.stdin?.destroy?.();
		resolve({ status, stdout, stderr: `${stderr}${extra}`, elapsedMs: Date.now() - started });
	};
	child.on("close", code => finish(code));
	child.on("error", error => finish(null, error.message));
	return promise;
}

describe("deterministic stdin handling", () => {
	test("non-reading commands exit promptly with open stdin; explicit stdin times out and hook returns {}", async () => {
		const sandbox = mkdtempSync(join(tmpdir(), "clue-stdin-open-"));
		const home = join(sandbox, "home");
		const memory = join(sandbox, "memory");
		mkdirSync(home, { recursive: true });
		const env = isolatedCliEnv(home, memory);
		try {
			const seeded = spawnSync(process.execPath, [join(REPO_ROOT, "src", "cli.ts"), "remember"], {
				cwd: sandbox,
				env,
				encoding: "utf8",
				input: JSON.stringify({ kind: "decision", title: "seed", body: "seed body" }),
			});
			expect(seeded.status).toBe(0);

			const openCases: Array<[string, string[]]> = [
				["remember", ["remember", "--kind", "decision", "--title", "flag title", "--body", "flag body"]],
				["update", ["update", "1", "--body", "updated without stdin"]],
				["brief", ["brief"]],
				["dream-apply", ["dream", "--apply"]],
			];
			for (const [label, args] of openCases) {
				const res = await spawnCliWithOpenStdin(args, sandbox, env);
				expect(`${label}:${res.status}`).toBe(`${label}:0`);
				expect(res.elapsedMs).toBeLessThan(2000);
			}

			const chunked = await spawnCliWithChunks(
				["remember", "--stdin"],
				sandbox,
				env,
				['{"kind":"pitfall","title":"chunked",', '"body":"chunked stdin body"}'],
			);
			expect(chunked.status).toBe(0);
			const listed = JSON.parse(
				execFileSync(process.execPath, [join(REPO_ROOT, "src", "cli.ts"), "list", "--json"], {
					cwd: sandbox,
					env,
					encoding: "utf8",
				}),
			) as { memories: Array<{ title: string }> };
			expect(listed.memories.some(memoryItem => memoryItem.title === "chunked")).toBe(true);

			const half = await spawnCliWithOpenStdin(["remember", "--stdin"], sandbox, env, '{"kind":"decision","title":"half');
			expect(half.status).not.toBe(0);
			expect(half.stderr).toContain("stdin");
			expect(half.elapsedMs).toBeGreaterThanOrEqual(4500);

			const hook = await spawnCliWithOpenStdin(["hook", "prompt", "--harness", "claude"], sandbox, env, '{"prompt":"half');
			expect(hook.status).toBe(0);
			expect(hook.stdout.trim()).toBe("{}");
			expect(hook.elapsedMs).toBeLessThan(3500);
		} finally {
			rmSync(sandbox, { recursive: true, force: true });
		}
	}, 30000);
});
