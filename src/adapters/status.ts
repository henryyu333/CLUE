import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { hasYamlUncommentedPattern, isRecord, parseJsonc, readTomlTableSection, stripYamlComments } from "./patchers.ts";
import {
	ADAPTER_TARGETS,
	genericSkillPath,
	getAdapterSpec,
	type AdapterTier,
	type InstallTarget,
} from "./registry.ts";

export { ADAPTER_TARGETS, type AdapterTier, type InstallTarget } from "./registry.ts";

export interface HarnessAdapterStatus {
	harness: InstallTarget;
	tier: AdapterTier;
	detected: boolean;
	hookWired: boolean | null;
	skillWired: boolean | null;
	mcpWired: boolean | null;
	nativeMemoryDisabled: boolean | null;
	warnings: string[];
	wired: boolean;
	detail: string;
}

const CLUE_HOOK_PATTERN = /\bclue(?:\.(?:exe|cmd))?\\?["']?\s+hook\b|[/\\]cli\.ts\\?["']?\s+hook\b/i;
const CLUE_GUARD_PATTERN = /\bclue(?:\.(?:exe|cmd))?\\?["']?\s+hook\s+guard\b|[/\\]cli\.ts\\?["']?\s+hook\s+guard\b/i;

export function isClueHook(command: string): boolean {
	return CLUE_HOOK_PATTERN.test(command);
}

export function isClueGuardHook(command: string): boolean {
	return CLUE_GUARD_PATTERN.test(command);
}

function readText(path: string): string | null {
	try {
		return existsSync(path) ? readFileSync(path, "utf8") : null;
	} catch {
		return null;
	}
}

function fileHasClueHook(path: string): boolean {
	const raw = readText(path);
	return raw !== null && isClueHook(raw);
}

function fileHasClueGuardHook(path: string): boolean {
	const raw = readText(path);
	return raw !== null && isClueGuardHook(raw);
}

function jsonHasClueServer(path: string, rootPath: readonly string[]): boolean {
	const raw = readText(path);
	if (raw === null) return false;
	try {
		let cur: unknown = parseJsonc(raw);
		for (const seg of rootPath) {
			if (!isRecord(cur)) return false;
			cur = cur[seg];
		}
		return isRecord(cur) && Object.prototype.hasOwnProperty.call(cur, "clue");
	} catch {
		return false;
	}
}

function gooseHasClueExtension(path: string): boolean {
	const raw = readText(path);
	if (raw === null) return false;
	const lines = stripYamlComments(raw).split(/\r?\n/);
	const extIdx = lines.findIndex(l => /^extensions:\s*(?:\{\s*\})?\s*$/.test(l.trimEnd()));
	if (extIdx < 0) return false;
	let childIndent = -1;
	for (let i = extIdx + 1; i < lines.length; i++) {
		const line = lines[i]!;
		const trimmed = line.trim();
		if (!trimmed) continue;
		if (!/^\s/.test(line)) break;
		const indent = line.match(/^(\s*)/)?.[1]?.length ?? 0;
		if (childIndent < 0) childIndent = indent;
		if (indent === childIndent && /^clue:\s*$/.test(trimmed)) return true;
	}
	return false;
}

function jsonBooleanSetting(path: string, key: string): boolean | null {
	const raw = readText(path);
	if (raw === null) return null;
	try {
		const parsed = parseJsonc(raw);
		if (isRecord(parsed) && typeof parsed[key] === "boolean") return parsed[key] as boolean;
	} catch {
		// missing or unreadable settings
	}
	return null;
}

function yamlNativeMemoryDisabled(path: string): boolean | null {
	const raw = readText(path);
	if (raw === null) return null;
	if (hasYamlUncommentedPattern(raw, /^[ \t]*memory_enabled:[ \t]*false[ \t]*$/m)) return true;
	if (hasYamlUncommentedPattern(raw, /^[ \t]*memory_enabled:[ \t]*true[ \t]*$/m)) return false;
	return null;
}

function findExtensionFile(homeDir: string, target: "omp" | "pi"): string {
	const dir = join(homeDir, `.${target}`, "agent", "extensions");
	return ["ts", "js"].map(ext => join(dir, `clue-memory.${ext}`)).find(existsSync) ?? "";
}

export function inspectHarnessAdapters(homeDir = homedir(), platform = process.platform): HarnessAdapterStatus[] {
	const genericSkill = genericSkillPath(homeDir);
	const agyPluginDir = join(homeDir, ".gemini", "config", "plugins", "clue");
	const claudeSettings = join(homeDir, ".claude", "settings.json");
	const codexHooks = join(homeDir, ".codex", "hooks.json");
	const hermesCfg = join(homeDir, ".hermes", "config.yaml");
	const claudeNativeOff = (() => {
		const value = jsonBooleanSetting(claudeSettings, "autoMemoryEnabled");
		return value === null ? null : value === false;
	})();
	const hermesNativeOff = yamlNativeMemoryDisabled(hermesCfg);

	function buildStatus(
		target: InstallTarget,
		fields: {
			detected: boolean;
			hookWired: boolean | null;
			skillWired: boolean | null;
			mcpWired: boolean | null;
			nativeMemoryDisabled: boolean | null;
			staleGuard: boolean;
		},
	): HarnessAdapterStatus {
		const spec = getAdapterSpec(target);
		const warnings: string[] = [];
		if (fields.staleGuard) warnings.push("stale-guard-hook");
		if (fields.nativeMemoryDisabled === false) warnings.push("native-memory-on");
		if (fields.hookWired === true && fields.mcpWired === false) warnings.push("mcp-not-wired");
		const wired = spec.tier === "mcp-only" ? fields.mcpWired === true : fields.hookWired === true;
		let detail: string;
		if (!fields.detected) {
			detail = "not installed";
		} else if (!wired) {
			detail = `not wired (run \`clue install ${target}\`)`;
		} else {
			detail = [
				"wired",
				fields.skillWired === true ? "skill OK" : "",
				fields.mcpWired === true ? "mcp OK" : "",
				fields.nativeMemoryDisabled === false ? "warning: native memory is ON" : "",
				fields.staleGuard ? `obsolete guard hook present (re-run \`clue install ${target}\`)` : "",
			]
				.filter(Boolean)
				.join(" · ");
		}
		return {
			harness: target,
			tier: spec.tier,
			detected: fields.detected,
			hookWired: fields.hookWired,
			skillWired: fields.skillWired,
			mcpWired: fields.mcpWired,
			nativeMemoryDisabled: fields.nativeMemoryDisabled,
			warnings,
			wired,
			detail,
		};
	}

	return ADAPTER_TARGETS.map(target => {
		const spec = getAdapterSpec(target);
		const detected = spec.detect(homeDir, platform);
		const hostSkills = spec.hostSkillPaths(homeDir, platform);
		if (spec.tier === "mcp-only") {
			const mcpConfig = spec.mcpConfigPath?.(homeDir, platform) ?? "";
			let mcpWired: boolean;
			if (spec.mcpKind === "yaml") mcpWired = gooseHasClueExtension(mcpConfig);
			else mcpWired = jsonHasClueServer(mcpConfig, spec.mcpRootPath ?? ["mcpServers"]);
			const skillWired = existsSync(genericSkill) || hostSkills.some(existsSync);
			return buildStatus(target, {
				detected,
				hookWired: null,
				skillWired,
				mcpWired,
				nativeMemoryDisabled: null,
				staleGuard: false,
			});
		}
		if (spec.tier === "extension") {
			let wiredExt = false;
			if (target === "omp" || target === "pi") {
				wiredExt = Boolean(findExtensionFile(homeDir, target));
			} else if (target === "opencode") {
				wiredExt = existsSync(join(homeDir, ".config", "opencode", "plugins", "clue-memory.js"));
			}
			return buildStatus(target, {
				detected,
				hookWired: wiredExt,
				skillWired: wiredExt,
				mcpWired: null,
				nativeMemoryDisabled: null,
				staleGuard: false,
			});
		}
		if (target === "agy") {
			const hooks = join(agyPluginDir, "hooks.json");
			const mcp = join(agyPluginDir, "mcp_config.json");
			return buildStatus(target, {
				detected,
				hookWired: fileHasClueHook(hooks),
				skillWired: existsSync(join(agyPluginDir, "skills", "clue", "SKILL.md")),
				mcpWired: jsonHasClueServer(mcp, ["mcpServers"]),
				nativeMemoryDisabled: null,
				staleGuard: fileHasClueGuardHook(hooks),
			});
		}
		if (target === "claude") {
			return buildStatus(target, {
				detected,
				hookWired: fileHasClueHook(claudeSettings),
				skillWired: existsSync(join(homeDir, ".claude", "skills", "clue", "SKILL.md")),
				mcpWired: jsonHasClueServer(join(homeDir, ".claude.json"), ["mcpServers"]),
				nativeMemoryDisabled: claudeNativeOff,
				staleGuard: fileHasClueGuardHook(claudeSettings),
			});
		}
		if (target === "codex") {
			const tomlRaw = readText(join(homeDir, ".codex", "config.toml")) ?? "";
			return buildStatus(target, {
				detected,
				hookWired: fileHasClueHook(codexHooks),
				skillWired: existsSync(join(homeDir, ".codex", "skills", "clue", "SKILL.md")),
				mcpWired: readTomlTableSection(tomlRaw, "mcp_servers.clue") !== null,
				nativeMemoryDisabled: null,
				staleGuard: fileHasClueGuardHook(codexHooks),
			});
		}
		// hermes
		const hermesRaw = readText(hermesCfg);
		return buildStatus(target, {
			detected,
			hookWired: hermesRaw !== null && hasYamlUncommentedPattern(hermesRaw, CLUE_HOOK_PATTERN),
			skillWired: existsSync(join(homeDir, ".hermes", "skills", "clue", "SKILL.md")),
			mcpWired: null,
			nativeMemoryDisabled: hermesNativeOff,
			staleGuard: hermesRaw !== null && hasYamlUncommentedPattern(hermesRaw, CLUE_GUARD_PATTERN),
		});
	});
}
