import { createHash } from "node:crypto";
import type { ClueMode } from "./config.ts";
import { t } from "./i18n.ts";
import { charCount } from "./text.ts";
import type { Memory } from "./memory-store.ts";

export function traceSessionKey(harness: string | undefined, session: string | undefined): string {
	const id = session?.trim() ?? "";
	if (!id || !harness || harness === "cli" || id.startsWith(`${harness}:`)) return id;
	return `${harness}:${id}`;
}

export function formatCoreLine(m: Memory, mcp = false): string {
	const boundary = !m.boundary ? "" : mcp ? ` (when: ${m.boundary})` : t(`（适用：${m.boundary}）`, ` (applies to: ${m.boundary})`);
	return `- [#${m.id}] ${m.body}${boundary}`;
}

/** Local trace receipt: no copy of the prompt, brief, session excerpts or memory bodies. */
export interface BootRecord {
	at: string;
	project: string | null;
	mode: ClueMode;
	channel: "native" | "hook" | "mcp" | "cli";
	revision: string | null;
	chars: number;
	coreIds: number[];
	indexIds: number[];
	visibleHash: string;
	truncated: boolean;
}

export function visibleHash(lines: readonly string[]): string {
	return createHash("sha256").update(lines.join("\n")).digest("hex");
}

export function bootRecord(
	block: string,
	settings: Pick<BootRecord, "project" | "mode" | "channel" | "revision">,
	core: readonly { id: number; line: string }[],
	index: readonly { id: number; line: string }[],
	truncated = false,
): BootRecord {
	return {
		...settings, at: new Date().toISOString(), chars: charCount(block), truncated,
		coreIds: core.map(row => row.id), indexIds: index.map(row => row.id),
		visibleHash: visibleHash([...core.map(row => row.line), ...index.map(row => row.line)]),
	};
}
