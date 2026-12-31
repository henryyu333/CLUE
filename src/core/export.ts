import { formatProjectBrief, getProjectBrief } from "./brief.ts";
import type { ClueConfig, CluePaths } from "./config.ts";
import { t } from "./i18n.ts";
import { MEMORY_KIND_LABEL, listActiveMemories, partitionBootMemories } from "./memory.ts";
import { redactSecrets } from "./security.ts";

export interface WebExportBundle {
	projectKey: string | null;
	generatedAt: string;
	charCount: number;
	text: string;
}

/**
 * Generates a compact, secret-scrubbed plain-text context pack ready to paste into web chat tools
 * (e.g. Gemini / ChatGPT) so cloud chats understand your setup, taste, and active project context.
 */
export function buildWebExportBundle(
	config: ClueConfig,
	paths: CluePaths,
	projectKey: string | null,
): WebExportBundle {
	const brief = getProjectBrief(paths.briefsPath, projectKey);
	const { core } = partitionBootMemories(config, paths, projectKey);
	const coreIds = new Set(core.map(m => m.id));
	const others = listActiveMemories(paths, { scope: projectKey ?? "global" })
		.filter(m => !coreIds.has(m.id))
		.slice(0, 18);

	const parts: string[] = [
		`# Local Context Snapshot (project: ${projectKey ?? "global"})`,
		"Below is a compact snapshot of my preferences, active project brief, and key learnings:",
	];

	if (brief) {
		parts.push(`## Active Project (${brief.project})\n${formatProjectBrief(brief)}`);
	}
	if (core.length > 0) {
		parts.push(
			"## Core Preferences & Anchors\n" +
				core.map(m => `- [${MEMORY_KIND_LABEL[m.kind]}] ${m.body}`).join("\n"),
		);
	}
	if (others.length > 0) {
		parts.push(
			"## Decisions & Pitfalls\n" +
				others.map(m => t(`- [${MEMORY_KIND_LABEL[m.kind]} · ${m.scope}] **${m.title}**：${m.body}`, `- [${MEMORY_KIND_LABEL[m.kind]} · ${m.scope}] **${m.title}**: ${m.body}`)).join("\n"),
		);
	}

	const scrubbed = redactSecrets(parts.join("\n\n"));
	return {
		projectKey,
		generatedAt: new Date().toISOString(),
		charCount: [...scrubbed].length,
		text: scrubbed,
	};
}
