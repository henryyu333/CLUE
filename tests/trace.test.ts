import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	buildBootSnapshot, buildSessionTrace, ensureClueStorage, formatSessionTrace, getMemoriesByIds,
	loadClueConfig, recordSessionBoot, rememberMemory, searchMemories, updateMemory,
} from "../src/core/index.ts";

let root: string;
const invoker = { harness: "pi", session: "room" };
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "clue-trace-")); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("hook traces keep original bodies, title-only visibility and character count across edits", () => {
	const home = join(root, "memory");
	const config = loadClueConfig(home);
	const paths = ensureClueStorage(config);
	const pinned = rememberMemory(config, paths, { kind: "preference", title: "time", body: "prefer 24h clocks 𠮷", pinned: true }, { invoker });
	const item = rememberMemory(config, paths, { kind: "decision", scope: "global", title: "old title", body: "body outside boot visibility" }, { invoker });
	const env = { ...process.env, HOME: root, USERPROFILE: root, CLUE_HOME: home, CLUE_ROLE: "", CLUE_MODE: "normal" };
	const hook = execFileSync(process.execPath, ["src/cli.ts", "hook", "session-start", "--harness", "claude"], {
		env, input: JSON.stringify({ session_id: "room", cwd: root }), encoding: "utf8",
	});
	const sent = JSON.parse(hook).hookSpecificOutput.additionalContext;
	const session = "claude:room";
	searchMemories(paths, { query: "old title", session });
	getMemoriesByIds(paths, [pinned.memory!.id], true, session);
	const trace = () => buildSessionTrace(config, paths, { session, project: null });
	const before = trace();
	expect(before.boot?.chars).toBe([...sent].length);
	expect(before.coreMemories[0]?.line).toContain("prefer 24h clocks");
	expect(before.indexMemories[0]?.line).toContain("old title");
	expect(JSON.stringify(before)).not.toContain("body outside boot visibility");
	expect(readFileSync(paths.statsPath, "utf8")).not.toContain("prefer 24h clocks");
	expect(updateMemory(config, paths, { id: pinned.memory!.id, forcePin: true, body: "other pane" }, { invoker }).ok).toBe(true);
	expect(updateMemory(config, paths, { id: item.memory!.id, title: "new title" }, { invoker }).ok).toBe(true);
	expect(buildBootSnapshot(config, paths, root).block).toContain("other pane");
	expect(trace()).toEqual(before);
	expect(buildSessionTrace(config, paths, { project: null, session: "room" })).toEqual(before);
	const unknown = buildSessionTrace(config, paths, { project: null, session: "missing" });
	expect(formatSessionTrace(unknown)).toContain("未知");
	expect(unknown.coreMemories).toEqual([]);
	recordSessionBoot(paths, session, { ...before.boot!, revision: "a".repeat(40) });
	expect(trace().restored).toBe(false);
	expect(formatSessionTrace(trace())).not.toContain("other pane");
});

test("clean and core-only startup stay separate for clients sharing a raw id", () => {
	const config = loadClueConfig(root);
	const paths = ensureClueStorage(config);
	rememberMemory(config, paths, { kind: "preference", title: "core", body: "visible", pinned: true }, { invoker });
	rememberMemory(config, paths, { kind: "decision", title: "ordinary", body: "not part of core" }, { invoker });
	const lookup = (session: string) => buildSessionTrace(config, paths, { session, project: null });
	for (const [session, mode] of [["pi:s", "clean"], ["omp:s", "core-only"]] as const) {
		const snap = buildBootSnapshot(config, paths, root, { channel: "native", mode });
		recordSessionBoot(paths, session, snap.record);
	}
	expect(lookup("pi:s").boot?.chars).toBe(0);
	expect(lookup("pi:s").coreMemories).toEqual([]);
	expect(lookup("omp:s").boot?.mode).toBe("core-only");
	expect(lookup("omp:s").indexMemories).toEqual([]);
	expect(lookup("omp:s").coreMemories[0]?.line).toContain("visible");
	expect(lookup("s").boot).toBeNull();
});
