import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { t } from "../core/i18n.ts";
import { TOOL_HARNESSES } from "../recall/tool-records.ts";
import {
	hasYamlUncommentedPattern,
	isRecord,
	parseJsonc,
	parseTomlStringArray,
	readTomlTableSection,
	stripYamlComments,
} from "./patchers.ts";
import {
	ADAPTER_TARGETS,
	genericSkillPath,
	getAdapterSpec,
	getRecommendedIntegrationMode,
	getSupportedIntegrationModes,
	INTEGRATION_MODE_DESCRIPTIONS,
	isIntegrationMode,
	type AdapterTier,
	type InstallTarget,
	type IntegrationMode,
} from "./registry.ts";

export { ADAPTER_TARGETS, INTEGRATION_MODE_DESCRIPTIONS, isIntegrationMode, type AdapterTier, type InstallTarget, type IntegrationMode } from "./registry.ts";

export interface AdapterCapabilities {
	/** Automatic boot snapshot injection (pinned core + title index + brief). */
	bootInject: boolean;
	/** Per-turn intent hints (start / wrap-up / dream / explicit memory edit). */
	turnNotice: boolean;
	/** How user-facing notices (tidy reminders, integrity alerts) are delivered. */
	userNotices: "direct" | "via-model" | "none";
	/** Whether clue can read tool calls from this harness's raw logs (`--include-tools`, `--file`, `--commit`). */
	toolRecords: boolean;
}

export interface HarnessAdapterStatus {
	harness: InstallTarget;
	tier: AdapterTier;
	detected: boolean;
	hookWired: boolean | null;
	skillWired: boolean | null;
	mcpWired: boolean | null;
	mcpProfile: "full" | "compact" | null;
	nativeMemoryDisabled: boolean | null;
	warnings: string[];
	wired: boolean;
	currentMode: IntegrationMode | null;
	supportedModes: readonly IntegrationMode[];
	recommendedMode: IntegrationMode;
	recommendationReason: string;
	capabilities: AdapterCapabilities;
	detail: string;
}

const DIRECT_NOTICE_HARNESSES = new Set<InstallTarget>(["omp", "pi", "claude", "codex"]);

function computeCapabilities(
	target: InstallTarget,
	tier: AdapterTier,
	currentMode: IntegrationMode | null,
	wired: boolean,
): AdapterCapabilities {
	const nativeActive = wired ? currentMode === "native" && tier !== "mcp-only" : tier !== "mcp-only";
	const userNotices: AdapterCapabilities["userNotices"] = !nativeActive
		? "none"
		: DIRECT_NOTICE_HARNESSES.has(target)
			? "direct"
			: "via-model";
	return {
		bootInject: nativeActive,
		turnNotice: nativeActive,
		userNotices,
		toolRecords: TOOL_HARNESSES.includes(target),
	};
}

export function formatAdapterCapabilities(cap: AdapterCapabilities): string {
	const mark = (ok: boolean) => (ok ? "✓" : "✗");
	return t(
		`开场注入 ${mark(cap.bootInject)} · 每轮提醒 ${mark(cap.turnNotice)} · 工具记录 ${mark(cap.toolRecords)}`,
		`boot ${mark(cap.bootInject)} · turn-hints ${mark(cap.turnNotice)} · tool-logs ${mark(cap.toolRecords)}`,
	);
}

export const CLUE_HOOK_PATTERN = /\bclue(?:\.(?:exe|cmd))?\\?["']?\s+hook\b|[/\\]cli\.ts\\?["']?\s+hook\b/i;
export const CLUE_GUARD_PATTERN = /\bclue(?:\.(?:exe|cmd))?\\?["']?\s+hook\s+guard\b|[/\\]cli\.ts\\?["']?\s+hook\s+guard\b/i;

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

/**
 * Codex runs a hook only after the user approves its exact definition, and records the approval as a
 * hash in config.toml. Any change to the command silently disables the hook until it is approved again.
 */
function codexHookApproved(hooksPath: string, configToml: string): boolean {
	const raw = readText(hooksPath);
	if (raw === null) return true;
	let root: unknown;
	try {
		root = parseJsonc(raw);
	} catch {
		return true;
	}
	const groups = isRecord(root) && isRecord(root.hooks) ? root.hooks.UserPromptSubmit : undefined;
	if (!Array.isArray(groups)) return true;
	for (const group of groups) {
		for (const hook of isRecord(group) && Array.isArray(group.hooks) ? group.hooks : []) {
			if (!isRecord(hook) || typeof hook.command !== "string" || !isClueHook(hook.command)) continue;
			// Keys must stay in alphabetical order: Codex hashes the canonical JSON form.
			const definition = JSON.stringify({
				event_name: "user_prompt_submit",
				hooks: [{ async: hook.async === true, command: hook.command, timeout: hook.timeout ?? 600, type: "command" }],
			});
			if (!configToml.includes(createHash("sha256").update(definition).digest("hex"))) return false;
		}
	}
	return true;
}

function jsonClueValue(path: string, rootPath: readonly string[]): { wired: boolean; value: unknown } {
	const raw = readText(path);
	if (raw === null) return { wired: false, value: undefined };
	try {
		let cur: unknown = parseJsonc(raw);
		for (const seg of rootPath) {
			if (!isRecord(cur)) return { wired: false, value: undefined };
			cur = cur[seg];
		}
		if (!isRecord(cur) || !Object.prototype.hasOwnProperty.call(cur, "clue")) {
			return { wired: false, value: undefined };
		}
		return { wired: true, value: cur.clue };
	} catch {
		return { wired: false, value: undefined };
	}
}

function jsonHasClueServer(path: string, rootPath: readonly string[]): boolean {
	return jsonClueValue(path, rootPath).wired;
}

function mcpProfileFromArgs(args: unknown): "full" | "compact" {
	if (!Array.isArray(args)) return "full";
	const tokens = args.map(value => String(value ?? "").trim());
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i]!.toLowerCase();
		if (token === "--profile=compact") return "compact";
		if (token === "--profile" && tokens[i + 1]?.toLowerCase() === "compact") return "compact";
	}
	return "full";
}

function jsonMcpProfile(path: string, rootPath: readonly string[]): "full" | "compact" | null {
	const found = jsonClueValue(path, rootPath);
	if (!found.wired) return null;
	return mcpProfileFromArgs(isRecord(found.value) ? found.value.args : undefined);
}

function findGooseClueBlock(raw: string): { clueIndent: number; lines: string[] } | null {
	const lines = stripYamlComments(raw).split(/\r?\n/);
	const extIdx = lines.findIndex(line => /^extensions:\s*(?:\{\s*\})?\s*$/.test(line.trimEnd()));
	if (extIdx < 0) return null;
	let childIndent = -1;
	for (let i = extIdx + 1; i < lines.length; i++) {
		const line = lines[i]!;
		const trimmed = line.trim();
		if (!trimmed) continue;
		if (!/^\s/.test(line)) break;
		const indent = line.match(/^(\s*)/)?.[1]?.length ?? 0;
		if (childIndent < 0) childIndent = indent;
		if (indent === childIndent && /^clue:\s*$/.test(trimmed)) {
			const body: string[] = [];
			for (let j = i + 1; j < lines.length; j++) {
				const next = lines[j]!;
				const nextTrimmed = next.trim();
				if (!nextTrimmed) {
					body.push(next);
					continue;
				}
				const nextIndent = next.match(/^(\s*)/)?.[1]?.length ?? 0;
				if (nextIndent <= childIndent) break;
				body.push(next);
			}
			return { clueIndent: childIndent, lines: body };
		}
	}
	return null;
}

function gooseHasClueExtension(raw: string): boolean {
	return findGooseClueBlock(raw) !== null;
}

function parseYamlScalarArray(raw: string): unknown {
	const trimmed = raw.trim();
	if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return null;
	try {
		return JSON.parse(trimmed) as unknown;
	} catch {
		const values: string[] = [];
		const re = /"((?:\\.|[^"])*)"|'([^']*)'/g;
		let match: RegExpExecArray | null = re.exec(trimmed);
		while (match) {
			if (match[1] !== undefined) {
				try {
					values.push(JSON.parse(`"${match[1]}"`) as string);
				} catch {
					values.push(match[1]);
				}
			} else if (match[2] !== undefined) {
				values.push(match[2]);
			}
			match = re.exec(trimmed);
		}
		return values;
	}
}

function gooseMcpProfile(raw: string): "full" | "compact" | null {
	const block = findGooseClueBlock(raw);
	if (!block) return null;
	let args: unknown = undefined;
	for (const line of block.lines) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		const indent = line.match(/^(\s*)/)?.[1]?.length ?? 0;
		if (indent <= block.clueIndent) continue;
		const match = line.match(/^\s*args:\s*(.*)$/);
		if (!match) continue;
		args = parseYamlScalarArray(match[1]!);
		break;
	}
	return mcpProfileFromArgs(args);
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

function inferCurrentMode(
	hookWired: boolean | null,
	mcpWired: boolean | null,
	mcpProfile: "full" | "compact" | null,
	skillWired: boolean | null,
): IntegrationMode | null {
	if (hookWired === true) return "native";
	if (mcpWired === true) return mcpProfile === "compact" ? "mcp-compact" : "mcp";
	if (skillWired === true) return "cli";
	return null;
}

export function isStatusSatisfiedForMode(status: HarnessAdapterStatus, mode: IntegrationMode): boolean {
	if (mode === "native") {
		return status.tier === "mcp-only"
			? status.mcpWired === true && status.skillWired === true
			: status.hookWired === true && status.skillWired === true && status.mcpWired !== false;
	}
	if (mode === "mcp") {
		return (
			status.mcpWired === true &&
			status.mcpProfile === "full" &&
			status.skillWired === true &&
			status.hookWired !== true
		);
	}
	if (mode === "mcp-compact") {
		return (
			status.mcpWired === true &&
			status.mcpProfile === "compact" &&
			status.skillWired === true &&
			status.hookWired !== true
		);
	}
	return status.skillWired === true && status.hookWired !== true && status.mcpWired !== true;
}

export function inspectHarnessAdapters(homeDir = homedir(), platform = process.platform): HarnessAdapterStatus[] {
	const genericSkill = genericSkillPath(homeDir);
	const genericSkillExists = existsSync(genericSkill);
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
			mcpProfile: "full" | "compact" | null;
			nativeMemoryDisabled: boolean | null;
			staleGuard: boolean;
			hookApproved?: boolean;
		},
	): HarnessAdapterStatus {
		const spec = getAdapterSpec(target);
		const recommended = getRecommendedIntegrationMode(spec);
		const warnings: string[] = [];
		if (fields.staleGuard) warnings.push("stale-guard-hook");
		if (fields.hookApproved === false) warnings.push("codex-hook-untrusted");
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
				fields.hookApproved === false
					? t(
							"Codex 尚未批准当前的 clue hook，不会执行；请在 Codex 里输入 /hooks 批准",
							"Codex has not approved the current clue hook, so it will not run; enter /hooks in Codex to approve it",
						)
					: "",
				fields.nativeMemoryDisabled === false ? "warning: native memory is ON" : "",
				fields.staleGuard ? `obsolete guard hook present (re-run \`clue install ${target}\`)` : "",
			]
				.filter(Boolean)
				.join(" · ");
		}
		const currentMode = inferCurrentMode(fields.hookWired, fields.mcpWired, fields.mcpProfile, fields.skillWired);
		const capabilities = computeCapabilities(target, spec.tier, currentMode, wired);
		return {
			harness: target,
			tier: spec.tier,
			detected: fields.detected,
			hookWired: fields.hookWired,
			skillWired: fields.skillWired,
			mcpWired: fields.mcpWired,
			mcpProfile: fields.mcpProfile,
			nativeMemoryDisabled: fields.nativeMemoryDisabled,
			warnings,
			wired,
			currentMode,
			supportedModes: [...getSupportedIntegrationModes(spec)],
			recommendedMode: recommended.mode,
			recommendationReason: recommended.reason,
			capabilities,
			detail,
		};
	}

	return ADAPTER_TARGETS.map(target => {
		const spec = getAdapterSpec(target);
		const detected = spec.detect(homeDir, platform);
		const hostSkills = spec.hostSkillPaths(homeDir, platform);
		if (spec.tier === "mcp-only") {
			const mcpConfig = spec.mcpConfigPath?.(homeDir, platform) ?? "";
			const rootPath = spec.mcpRootPath ?? ["mcpServers"];
			let mcpWired: boolean;
			let mcpProfile: "full" | "compact" | null = null;
			if (spec.mcpKind === "yaml") {
				const rawMcp = readText(mcpConfig);
				mcpWired = rawMcp !== null && gooseHasClueExtension(rawMcp);
				mcpProfile = mcpWired ? gooseMcpProfile(rawMcp ?? "") : null;
			} else {
				mcpWired = jsonHasClueServer(mcpConfig, rootPath);
				mcpProfile = mcpWired ? jsonMcpProfile(mcpConfig, rootPath) : null;
			}
			const skillWired = genericSkillExists || hostSkills.some(existsSync);
			return buildStatus(target, {
				detected,
				hookWired: null,
				skillWired,
				mcpWired,
				mcpProfile,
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
				skillWired: wiredExt || genericSkillExists,
				mcpWired: null,
				mcpProfile: null,
				nativeMemoryDisabled: null,
				staleGuard: false,
			});
		}
		if (target === "agy") {
			const hooks = join(agyPluginDir, "hooks.json");
			const mcp = join(agyPluginDir, "mcp_config.json");
			const mcpWired = jsonHasClueServer(mcp, ["mcpServers"]);
			return buildStatus(target, {
				detected,
				hookWired: fileHasClueHook(hooks),
				skillWired: existsSync(join(agyPluginDir, "skills", "clue", "SKILL.md")) || genericSkillExists,
				mcpWired,
				mcpProfile: mcpWired ? jsonMcpProfile(mcp, ["mcpServers"]) : null,
				nativeMemoryDisabled: null,
				staleGuard: fileHasClueGuardHook(hooks),
			});
		}
		if (target === "claude") {
			const mcp = join(homeDir, ".claude.json");
			const mcpWired = jsonHasClueServer(mcp, ["mcpServers"]);
			return buildStatus(target, {
				detected,
				hookWired: fileHasClueHook(claudeSettings),
				skillWired: existsSync(join(homeDir, ".claude", "skills", "clue", "SKILL.md")) || genericSkillExists,
				mcpWired,
				mcpProfile: mcpWired ? jsonMcpProfile(mcp, ["mcpServers"]) : null,
				nativeMemoryDisabled: claudeNativeOff,
				staleGuard: fileHasClueGuardHook(claudeSettings),
			});
		}
		if (target === "codex") {
			const tomlPath = join(homeDir, ".codex", "config.toml");
			const tomlRaw = readText(tomlPath) ?? "";
			const section = readTomlTableSection(tomlRaw, "mcp_servers.clue");
			const mcpWired = section !== null;
			let mcpProfile: "full" | "compact" | null = null;
			if (mcpWired) {
				const args = section?.args ? parseTomlStringArray(section.args) : null;
				mcpProfile = mcpProfileFromArgs(args ?? undefined);
			}
			const hookWired = fileHasClueHook(codexHooks);
			return buildStatus(target, {
				detected,
				hookWired,
				hookApproved: hookWired ? codexHookApproved(codexHooks, tomlRaw) : undefined,
				skillWired: existsSync(join(homeDir, ".codex", "skills", "clue", "SKILL.md")) || genericSkillExists,
				mcpWired,
				mcpProfile,
				nativeMemoryDisabled: null,
				staleGuard: fileHasClueGuardHook(codexHooks),
			});
		}
		// hermes
		const hermesRaw = readText(hermesCfg);
		return buildStatus(target, {
			detected,
			hookWired: hermesRaw !== null && hasYamlUncommentedPattern(hermesRaw, CLUE_HOOK_PATTERN),
			skillWired: existsSync(join(homeDir, ".hermes", "skills", "clue", "SKILL.md")) || genericSkillExists,
			mcpWired: null,
			mcpProfile: null,
			nativeMemoryDisabled: hermesNativeOff,
			staleGuard: hermesRaw !== null && hasYamlUncommentedPattern(hermesRaw, CLUE_GUARD_PATTERN),
		});
	});
}
