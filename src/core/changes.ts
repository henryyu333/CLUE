import type { CluePaths } from "./config.ts";
import { findReverted, readMemoryLog, type ParsedMemoryCommit } from "./git.ts";

export interface MemoryChange {
	commit: string;
	date: string;
	action: string;
	ids: number[];
	kind?: string;
	scope: string;
	title: string;
	detail?: string;
	harness: string;
	session: string;
	reverted: boolean;
	/** Pass to `clue undo` to flip this change (undo it, or bring it back). Null when later edits depend on it. */
	undo: string | null;
}

function touchedKeys(c: ParsedMemoryCommit, action: string): string[] {
	const keys = [...(c.ids ?? []), ...(c.id === undefined ? [] : [c.id])].map(String);
	if (action === "brief") keys.push(`brief:${c.scope}`);
	for (const scope of c.briefScopes ?? []) keys.push(`brief:${scope}`);
	return keys;
}

/** Every memory change across all sessions and tools, newest first, with what can still be undone. */
export function listMemoryChanges(paths: CluePaths, opts: { limit?: number; before?: string } = {}): MemoryChange[] {
	const log = readMemoryLog(paths.home);
	const revertedBy = findReverted(log);
	const later = new Set<string>();
	// A hand edit names no entries, so nothing before it can be proven untouched.
	let opaqueLater = false;
	const out: MemoryChange[] = [];

	for (let i = log.length - 1; i > 0; i--) {
		const c = log[i]!;
		if (!c.action) {
			if (c.reverts.length === 0) opaqueLater = true;
			continue;
		}
		const keys = touchedKeys(c, c.action);
		const reverter = revertedBy.get(c.sha);
		const free = !opaqueLater && keys.every(k => !later.has(k));
		const undo = !free ? null : !reverter ? c.sha : c.action === "unpack" ? null : reverter.sha;
		if (!reverter) for (const k of keys) later.add(k);
		out.push({
			commit: c.sha,
			date: c.date,
			action: c.action,
			ids: [...new Set([...(c.ids ?? []), ...(c.id === undefined ? [] : [c.id])])],
			kind: c.kind,
			scope: c.scope,
			title: c.title,
			detail: c.detail,
			harness: c.harness,
			session: c.session,
			reverted: reverter !== undefined,
			undo,
		});
	}

	const { before } = opts;
	const start = before ? out.findIndex(c => c.commit.startsWith(before)) + 1 : 0;
	if (before && start === 0) return [];
	return out.slice(start, start + Math.max(1, opts.limit ?? 50));
}
