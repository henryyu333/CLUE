import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// ---------------------------------------------------------------------------
// Per-conversation scratch state for CLI-hook harnesses (one process per hook call).

const HOOK_STATE_DIR = join(tmpdir(), "clue-hook-dedup");
const HOOK_STATE_TTL_MS = 3 * 24 * 60 * 60 * 1000;

function hookStateFile(prefix: string, scopeKey: string): string {
	mkdirSync(HOOK_STATE_DIR, { recursive: true });
	return join(HOOK_STATE_DIR, `${prefix}-${createHash("sha1").update(scopeKey).digest("hex").slice(0, 16)}.json`);
}

function readHookState<T>(prefix: string, scopeKey: string): T | null {
	try {
		const file = hookStateFile(prefix, scopeKey);
		return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as T) : null;
	} catch {
		return null;
	}
}

function writeHookState(prefix: string, scopeKey: string, value: unknown): void {
	try {
		const target = hookStateFile(prefix, scopeKey);
		const tmp = `${target}.tmp.${process.pid}.${Date.now()}`;
		writeFileSync(tmp, JSON.stringify(value), "utf8");
		try {
			renameSync(tmp, target);
		} catch {
			try {
				rmSync(tmp, { force: true });
			} catch {
				// ignore
			}
		}
		if (Math.random() < 0.05) {
			const now = Date.now();
			for (const name of readdirSync(HOOK_STATE_DIR)) {
				const full = join(HOOK_STATE_DIR, name);
				try {
					if (now - statSync(full).mtimeMs > HOOK_STATE_TTL_MS) rmSync(full, { force: true });
				} catch {
					// File may have been cleaned up concurrently.
				}
			}
		}
	} catch {
		// Scratch state must never fail a hook.
	}
}

export { readHookState, writeHookState };

/** Hook and recall may run in separate processes. Never persist the raw prompt. */
export function currentHookPrompt(home: string, harness: string | undefined, session: string | undefined) {
	if (!harness || !session) return undefined;
	const sessionId = session.startsWith(`${harness}:`) ? session : `${harness}:${session}`;
	const turn = readHookState<{ digest?: string; at?: number }>("turn", `${home}\0${sessionId}`);
	if (!turn?.digest || !turn.at || Date.now() - turn.at > HOOK_STATE_TTL_MS) return undefined;
	return { sessionId, digest: turn.digest };
}
