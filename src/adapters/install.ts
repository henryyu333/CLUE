import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolveClueHome } from "../core/config.ts";
import { normalizePathForCompare } from "../core/project.ts";
import { ADAPTER_TARGETS, isClueGuardHook, isClueHook, type InstallTarget } from "./status.ts";
export { ADAPTER_TARGETS, inspectHarnessAdapters, isClueGuardHook, isClueHook, type HarnessAdapterStatus, type InstallTarget } from "./status.ts";
import SKILL_MD from "./SKILL.md" with { type: "text" };
import OPENCODE_PLUGIN_TMPL from "./templates/opencode-plugin.js.tmpl" with { type: "text" };
import PI_EXTENSION_TMPL from "./templates/pi-extension.ts.tmpl" with { type: "text" };

export interface InstallOptions {
	target: InstallTarget;
	clueBin?: string;
	homeDir?: string;
	clueHome?: string;
	dryRun?: boolean;
	/** Optional overrides used by tests to verify cross-platform and compiled-binary wiring. */
	platform?: string;
	compiled?: boolean;
	execPath?: string;
	/** Generated extension content for compiled-mode tests outside a Bun executable. */
	extensionContent?: string;
}

export interface InstallResult {
	ok: boolean;
	target: InstallTarget;
	changes: string[];
	notes: string[];
}

const MODULE_PATH = typeof import.meta.path === "string" ? import.meta.path : fileURLToPath(import.meta.url);
const SRC_DIR = resolve(dirname(MODULE_PATH), "..");
const EXTENSION_FILE = "clue-memory";
const TEMPLATES = {
	"opencode-plugin.js.tmpl": OPENCODE_PLUGIN_TMPL,
	"pi-extension.ts.tmpl": PI_EXTENSION_TMPL,
} as const;
type TemplateName = keyof typeof TEMPLATES;

export function isCompiledBinary(metaPath = MODULE_PATH): boolean {
	return /^\/\$bunfs\//i.test(metaPath) || /^[a-z]:[\\/]+~bun[\\/]/i.test(metaPath);
}

function backupFile(filePath: string, dryRun: boolean): string | null {
	if (!existsSync(filePath)) return null;
	const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
	const bak = `${filePath}.clue-bak-${stamp}`;
	if (!dryRun) copyFileSync(filePath, bak);
	return bak;
}

function installSkillFile(destPath: string, dryRun: boolean): string {
	// A skill dir or file the user links to a shared location (or back to this repo) is user-managed: never write through it.
	const linked = [dirname(destPath), destPath].find(p => existsSync(p) && lstatSync(p).isSymbolicLink());
	if (linked) return `skip skill (symlinked, managed by you): ${linked}`;
	if (!dryRun) {
		mkdirSync(dirname(destPath), { recursive: true });
		writeFileSync(destPath, SKILL_MD, "utf8");
	}
	return `install skill -> ${destPath}`;
}

function renderTemplate(name: TemplateName, vars: Record<string, string>): string {
	let text: string = TEMPLATES[name];
	for (const [k, v] of Object.entries(vars)) text = text.replaceAll(`__${k}__`, v);
	return text;
}

/** Other files in an extension dir that also wire clue (e.g. hand-written predecessors) would double-inject. */
function otherClueExtensions(dir: string, ownFile: string, ignored: string[] = []): string[] {
	if (!existsSync(dir)) return [];
	const out: string[] = [];
	const ignoredSet = new Set(ignored);
	for (const ent of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, ent.name);
		if (!ent.isFile() || ent.name === ownFile || ignoredSet.has(full) || !/\.(?:ts|js|mjs)$/.test(ent.name)) continue;
		const text = readFileSync(join(dir, ent.name), "utf8");
		if (text.includes("buildBootSnapshot") || text.includes("<clue-memory") || /clue\b.*\bhook prompt/.test(text)) {
			out.push(join(dir, ent.name));
		}
	}
	return out;
}

/** Hook config shape shared by Claude Code and Codex: `{ hooks: { <Event>: [{ matcher?, hooks: [{ command }] }] } }`. */
interface HookGroup {
	hooks?: Array<{ command?: unknown; [key: string]: unknown }>;
	[key: string]: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function hookGroups(value: unknown): HookGroup[] {
	return Array.isArray(value) ? value.filter(isRecord) : [];
}

type HookShellStyle = "posix" | "win-bash" | "win-cmd";

function formatShellArg(arg: string, style: HookShellStyle): string {
	if (style === "win-bash") {
		return `"${arg.replaceAll("\\", "/").replaceAll('"', '\\"')}"`;
	}
	if (style === "win-cmd") {
		const normalized = arg.replaceAll("/", "\\");
		if (/^[a-zA-Z0-9_.:\\-]+$/.test(normalized)) return normalized;
		return `"${normalized.replaceAll('"', '\\"')}"`;
	}
	if (/^[a-zA-Z0-9_./~:-]+$/.test(arg)) return arg;
	return `'${arg.replaceAll("'", "'\\''")}'`;
}

function resolveClueInvocation(params: {
	clueBin?: string;
	home: string;
	platform: string;
	compiled: boolean;
	execPath: string;
	srcDir: string;
}): { command: string; prefixArgs: string[]; defaultHookCmd: string | null } {
	if (params.clueBin) {
		const abs = params.clueBin.startsWith("~/") ? join(params.home, params.clueBin.slice(2)) : params.clueBin;
		return { command: abs, prefixArgs: [], defaultHookCmd: null };
	}
	if (params.compiled) {
		return { command: params.execPath, prefixArgs: [], defaultHookCmd: null };
	}
	if (params.platform === "win32") {
		for (const candidate of [join(params.home, ".local", "bin", "clue.exe"), join(params.home, ".bun", "bin", "clue.exe")]) {
			if (existsSync(candidate)) {
				return { command: candidate, prefixArgs: [], defaultHookCmd: null };
			}
		}
		return { command: params.execPath, prefixArgs: [join(params.srcDir, "cli.ts")], defaultHookCmd: null };
	}
	return { command: join(params.home, ".local", "bin", "clue"), prefixArgs: [], defaultHookCmd: "~/.local/bin/clue" };
}

function buildHookCommandPrefix(
	inv: { command: string; prefixArgs: string[]; defaultHookCmd: string | null },
	target: InstallTarget,
	platform: string,
): string {
	if (inv.defaultHookCmd && platform !== "win32") return inv.defaultHookCmd;
	const style: HookShellStyle = platform === "win32" ? (target === "claude" ? "win-bash" : "win-cmd") : "posix";
	return [inv.command, ...inv.prefixArgs].map(a => formatShellArg(a, style)).join(" ");
}

function withClueHome(command: string, clueHome: string, target: InstallTarget, platform: string): string {
	const defaultHome = join(homedir(), ".clue");
	const caseInsensitive = platform === "win32" || process.platform === "win32";
	if (normalizePathForCompare(resolve(clueHome), caseInsensitive) === normalizePathForCompare(resolve(defaultHome), caseInsensitive)) {
		return command;
	}
	const style: HookShellStyle = platform === "win32" ? (target === "claude" ? "win-bash" : "win-cmd") : "posix";
	return `${command} --home ${formatShellArg(clueHome, style)}`;
}

/** Drop hook entries that call the removed `clue hook guard` subcommand; returns how many were removed. */
function stripGuardHooks(hooks: Record<string, unknown>): number {
	let removed = 0;
	for (const [event, value] of Object.entries(hooks)) {
		if (!Array.isArray(value)) continue;
		const groups = hookGroups(value)
			.map(g => {
				if (!Array.isArray(g.hooks)) return g;
				const kept = g.hooks.filter(h => !isClueGuardHook(String(h?.command ?? "")));
				removed += g.hooks.length - kept.length;
				return { ...g, hooks: kept };
			})
			.filter(g => !Array.isArray(g.hooks) || g.hooks.length > 0);
		if (groups.length === 0) delete hooks[event];
		else hooks[event] = groups;
	}
	return removed;
}

function mergeJsonHooks(
	path: string,
	wanted: Array<{ event: string; command: string }>,
	dryRun: boolean,
	extra?: (cfg: Record<string, unknown>) => void,
): string[] {
	const changes: string[] = [];
	const prevRaw = existsSync(path) ? readFileSync(path, "utf8") : null;
	const parsed: unknown = prevRaw !== null ? JSON.parse(prevRaw) : {};
	const cfg = isRecord(parsed) ? parsed : {};
	const hooks = isRecord(cfg.hooks) ? cfg.hooks : {};
	cfg.hooks = hooks;
	const removed = stripGuardHooks(hooks);
	if (removed > 0) changes.push(`remove ${removed} obsolete \`clue hook guard\` entr${removed === 1 ? "y" : "ies"}`);
	for (const { event, command } of wanted) {
		let seen = false;
		const deduped: HookGroup[] = [];
		for (const g of hookGroups(hooks[event])) {
			if (!Array.isArray(g.hooks)) {
				deduped.push(g);
				continue;
			}
			const nextHooks: Array<{ command?: unknown; [key: string]: unknown }> = [];
			for (const h of g.hooks) {
				if (isClueHook(String(h?.command ?? ""))) {
					if (!seen) {
						seen = true;
						nextHooks.push({ ...h, command });
					}
				} else {
					nextHooks.push(h);
				}
			}
			if (nextHooks.length > 0) deduped.push({ ...g, hooks: nextHooks });
		}
		if (!seen) deduped.push({ hooks: [{ type: "command", command, timeout: 5 }] } as HookGroup);
		hooks[event] = deduped;
	}
	extra?.(cfg);
	const nextRaw = `${JSON.stringify(cfg, null, 2)}\n`;
	if (prevRaw === nextRaw) return changes;
	const bak = backupFile(path, dryRun);
	if (bak) changes.push(`backup ${bak}`);
	if (!dryRun) {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, nextRaw, "utf8");
	}
	changes.push(`update ${path}`);
	return changes;
}

function mergeJsonMcpServer(path: string, command: string, args: string[], harness: string, dryRun: boolean, includeType = false, clueHome?: string): string[] {
	const changes: string[] = [];
	const parsed: unknown = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
	const cfg = isRecord(parsed) ? parsed : {};
	const servers = isRecord(cfg.mcpServers) ? cfg.mcpServers : {};
	const existing = isRecord(servers.clue) ? servers.clue : null;
	const existingEnv = existing && isRecord(existing.env) ? existing.env : null;
	const env = { ...(existingEnv ?? {}), CLUE_HARNESS: harness, ...(clueHome ? { CLUE_HOME: clueHome } : {}) };
	const desired = includeType
		? { ...(existing ?? {}), type: "stdio", command, args, env }
		: { ...(existing ?? {}), command, args, env };
	if (
		existing &&
		existing.command === desired.command &&
		Array.isArray(existing.args) &&
		JSON.stringify(existing.args) === JSON.stringify(args) &&
		existingEnv?.CLUE_HARNESS === harness &&
		(!clueHome || existingEnv?.CLUE_HOME === clueHome)
	) {
		return changes;
	}
	const bak = backupFile(path, dryRun);
	if (bak) changes.push(`backup ${bak}`);
	servers.clue = desired;
	cfg.mcpServers = servers;
	if (!dryRun) {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
	}
	changes.push(`wire clue MCP -> ${path}`);
	return changes;
}

function mergeCodexTomlMcp(path: string, command: string, args: string[], dryRun: boolean, clueHome?: string): string[] {
	const changes: string[] = [];
	const current = existsSync(path) ? readFileSync(path, "utf8") : "";
	const parsed: unknown = current.trim() ? Bun.TOML.parse(current) : {};
	if (!isRecord(parsed)) throw new Error(`${path} 必须是 TOML 对象`);
	const servers = isRecord(parsed.mcp_servers) ? parsed.mcp_servers : {};
	const existing = isRecord(servers.clue) ? servers.clue : null;
	const existingEnv = existing && isRecord(existing.env) ? existing.env : null;
	const env = { ...(existingEnv ?? {}), CLUE_HARNESS: "codex", ...(clueHome ? { CLUE_HOME: clueHome } : {}) };
	const desired = { ...(existing ?? {}), command, args, env };
	if (
		existing?.command === command &&
		Array.isArray(existing.args) &&
		JSON.stringify(existing.args) === JSON.stringify(args) &&
		JSON.stringify(existingEnv) === JSON.stringify(env)
	) {
		return changes;
	}
	const bak = backupFile(path, dryRun);
	if (bak) changes.push(`backup ${bak}`);
	servers.clue = desired;
	parsed.mcp_servers = servers;
	const nextContent = Bun.TOML.stringify(parsed);
	Bun.TOML.parse(nextContent);
	if (!dryRun) {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, nextContent, "utf8");
	}
	changes.push(`${existing ? "repair" : "wire"} clue MCP -> ${path}`);
	return changes;
}

function compiledExtension(target: "pi" | "omp"): string {
	const path = join(import.meta.dir, "clue-extension.txt");
	const asset = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
	const extension = asset[target];
	if (typeof extension !== "string") throw new Error(`compiled extension asset missing ${target}`);
	return extension;
}

export function installHarnessAdapter(opts: InstallOptions): InstallResult {
	const home = opts.homeDir ?? homedir();
	const platform = opts.platform ?? process.platform;
	const compiled = opts.compiled ?? isCompiledBinary();
	const execPath = opts.execPath ?? process.execPath;
	const inv = resolveClueInvocation({ clueBin: opts.clueBin, home, platform, compiled, execPath, srcDir: SRC_DIR });
	const command = inv.command;
	const prefixArgs = inv.prefixArgs;
	const clueHome = opts.clueHome ?? resolveClueHome();
	const hookCommand = buildHookCommandPrefix(inv, opts.target, platform);
	const mcpArgs = [...prefixArgs, "mcp"];
	const dryRun = opts.dryRun === true;
	const changes: string[] = [];
	const notes: string[] = [];
	const target = opts.target;

	if (target === "agy") {
		const pluginDir = join(home, ".gemini", "config", "plugins", "clue");
		const hooksContent = {
			"clue-memory": {
				SessionStart: [{ type: "command", command: withClueHome(`${hookCommand} hook session-start --harness agy`, clueHome, target, platform), timeout: 5 }],
				PreInvocation: [{ type: "command", command: withClueHome(`${hookCommand} hook prompt --harness agy`, clueHome, target, platform), timeout: 5 }],
			},
		};
		const mcpContent = {
			mcpServers: {
				clue: {
					command,
					args: mcpArgs,
					env: { CLUE_HARNESS: "agy", CLUE_HOME: clueHome },
				},
			},
		};
		if (!dryRun) {
			mkdirSync(pluginDir, { recursive: true });
			writeFileSync(join(pluginDir, "plugin.json"), `${JSON.stringify({ name: "clue" }, null, 2)}\n`, "utf8");
			writeFileSync(join(pluginDir, "hooks.json"), `${JSON.stringify(hooksContent, null, 2)}\n`, "utf8");
			writeFileSync(join(pluginDir, "mcp_config.json"), `${JSON.stringify(mcpContent, null, 2)}\n`, "utf8");
		}
		changes.push(
			`write ${pluginDir}/plugin.json + hooks.json + mcp_config.json`,
			installSkillFile(join(pluginDir, "skills", "clue", "SKILL.md"), dryRun),
		);
		notes.push("Verify with `agy plugin list`.");
	} else if (target === "claude") {
		changes.push(
			...mergeJsonHooks(
				join(home, ".claude", "settings.json"),
				[
					{ event: "SessionStart", command: withClueHome(`${hookCommand} hook session-start --harness claude`, clueHome, target, platform) },
					{ event: "UserPromptSubmit", command: withClueHome(`${hookCommand} hook prompt --harness claude`, clueHome, target, platform) },
				],
				dryRun,
				cfg => {
					if (cfg.autoMemoryEnabled === undefined) cfg.autoMemoryEnabled = false;
				},
			),
			...mergeJsonMcpServer(join(home, ".claude.json"), command, mcpArgs, "claude", dryRun, true, clueHome),
			installSkillFile(join(home, ".claude", "skills", "clue", "SKILL.md"), dryRun),
		);
	} else if (target === "codex") {
		changes.push(
			...mergeJsonHooks(
				join(home, ".codex", "hooks.json"),
				[{ event: "UserPromptSubmit", command: withClueHome(`${hookCommand} hook prompt --harness codex --with-boot`, clueHome, target, platform) }],
				dryRun,
			),
			...mergeCodexTomlMcp(join(home, ".codex", "config.toml"), command, mcpArgs, dryRun, clueHome),
			installSkillFile(join(home, ".codex", "skills", "clue", "SKILL.md"), dryRun),
		);
	} else if (target === "hermes") {
		changes.push(installSkillFile(join(home, ".hermes", "skills", "clue", "SKILL.md"), dryRun));
		notes.push(
			"Add to ~/.hermes/config.yaml (and remove any old `clue hook guard` pre_tool_call entry):",
			`memory:\n  memory_enabled: false\n  user_profile_enabled: false\nhooks:\n  pre_llm_call:\n    - command: ${JSON.stringify(withClueHome(`${hookCommand} hook prompt --harness hermes --with-boot`, clueHome, target, platform))}\n      timeout: 5`,
		);
	} else {
		const extensionTarget = target === "omp" || target === "pi";
		if (extensionTarget && compiled) {
			const dir = join(home, `.${target}`, "agent", "extensions");
			const dest = join(dir, `${EXTENSION_FILE}.js`);
			const legacy = join(dir, `${EXTENSION_FILE}.ts`);
			const bak = backupFile(dest, dryRun);
			if (bak) changes.push(`backup ${bak}`);
			if (!dryRun) {
				mkdirSync(dir, { recursive: true });
				const extension = (opts.extensionContent ?? compiledExtension(target === "pi" ? "pi" : "omp"))
					.replaceAll('"__CLUE_INSTALL_HARNESS__"', JSON.stringify(target))
					.replaceAll('"__CLUE_INSTALL_HOME__"', JSON.stringify(clueHome));
				writeFileSync(dest, `// Generated by \`clue install ${target}\`. Re-run the install command after upgrading clue; do not edit by hand.\n${extension}`, "utf8");
				if (existsSync(legacy) && readFileSync(legacy, "utf8").startsWith("// Generated by `clue install")) {
					const legacyBak = backupFile(legacy, false);
					if (legacyBak) changes.push(`backup ${legacyBak}`);
					rmSync(legacy, { force: true });
					changes.push(`remove generated source extension ${legacy}`);
				}
			}
			changes.push(`write ${dest}`);
			const legacyGenerated = existsSync(legacy) && readFileSync(legacy, "utf8").startsWith("// Generated by `clue install");
			const dupes = otherClueExtensions(dir, `${EXTENSION_FILE}.js`, legacyGenerated ? [legacy] : []);
			if (dupes.length > 0) notes.push(`⚠️ These files also wire clue and will double-inject memory; remove them: ${dupes.join(", ")}`);
			return { ok: true, target, changes, notes };
		}
		const coreSpec = platform === "win32" ? pathToFileURL(join(SRC_DIR, "core", "index.ts")).href : join(SRC_DIR, "core", "index.ts");
		const recallSpec = platform === "win32" ? pathToFileURL(join(SRC_DIR, "recall", "index.ts")).href : join(SRC_DIR, "recall", "index.ts");
		const vars = {
			CLUE_CORE: JSON.stringify(coreSpec),
			CLUE_RECALL: JSON.stringify(recallSpec),
			CLUE_COMMAND: JSON.stringify(command),
			CLUE_ARGS: JSON.stringify(prefixArgs),
			CLUE_HOME: JSON.stringify(clueHome),
			CLUE_PI_TUI_IMPORT: target === "pi" ? '() => import("@earendil-works/pi-tui")' : "undefined",
			HARNESS: target,
		};
		const spec: { dir: string; file: string; template: TemplateName } =
			target === "opencode"
				? { dir: join(home, ".config", "opencode", "plugins"), file: `${EXTENSION_FILE}.js`, template: "opencode-plugin.js.tmpl" }
				: { dir: join(home, target === "omp" ? ".omp" : ".pi", "agent", "extensions"), file: `${EXTENSION_FILE}.ts`, template: "pi-extension.ts.tmpl" };
		const dest = join(spec.dir, spec.file);
		const bak = backupFile(dest, dryRun);
		if (bak) changes.push(`backup ${bak}`);
		if (!dryRun) {
			mkdirSync(spec.dir, { recursive: true });
			writeFileSync(dest, renderTemplate(spec.template, vars), "utf8");
			if (extensionTarget) {
				const generatedJs = join(spec.dir, `${EXTENSION_FILE}.js`);
				if (existsSync(generatedJs) && readFileSync(generatedJs, "utf8").startsWith("// Generated by `clue install")) {
					const jsBak = backupFile(generatedJs, false);
					if (jsBak) changes.push(`backup ${jsBak}`);
					rmSync(generatedJs, { force: true });
					changes.push(`remove generated bundled extension ${generatedJs}`);
				}
			}
		}
		changes.push(`write ${dest}`);
		const generatedJs = join(spec.dir, `${EXTENSION_FILE}.js`);
		const bundledGenerated = existsSync(generatedJs) && readFileSync(generatedJs, "utf8").startsWith("// Generated by `clue install");
		const dupes = otherClueExtensions(spec.dir, spec.file, bundledGenerated ? [generatedJs] : []);
		if (dupes.length > 0) {
			notes.push(`⚠️ These files also wire clue and will double-inject memory; remove them: ${dupes.join(", ")}`);
		}
	}
	return { ok: true, target, changes, notes };
}
