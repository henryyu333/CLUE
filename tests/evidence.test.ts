import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureClueStorage, loadClueConfig } from "../src/core/index.ts";
import { indexRecallSessions, showSessionWindow } from "../src/recall/index.ts";
import { observedSessions, errorHistoryReport } from "../src/recall/evidence.ts";
import { makeObservation } from "../src/recall/observations.ts";

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "clue-observe-")); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

function writeLog(id: string, project: string, day: number) {
	const dir = join(root, ".pi", "agent", "sessions", "sample");
	mkdirSync(dir, { recursive: true });
	const events = [
		{ type: "session", id, cwd: `/Users/sample/workspace/${project}` },
		{ type: "message", message: { role: "user", content: `Inspect the build on day ${day}` } },
	];
	const commands = ["bun run check", "bun install --token fixture-sensitive", "bun run check"];
	const data = events.map(e => JSON.stringify(e));
	for (const [idx, command] of commands.entries()) {
		const timestamp = `2026-12-0${day}T10:00:0${idx}.000Z`;
		const call = `${id}-${idx}`;
		data.push(JSON.stringify({ type: "message", timestamp, message: { role: "assistant", content: [
			{ type: "toolCall", name: "bash", id: call, arguments: { command } },
		] } }));
		data.push(JSON.stringify({ type: "message", timestamp, message: { role: "toolResult", toolName: "bash", toolCallId: call,
			isError: idx === 0, details: { exitCode: idx === 0 ? 1 : 0 }, content: [
				{ type: "text", text: idx === 0 ? "Error: missing buildpreset42" : "OK" },
			],
		} }));
	}
	const path = join(dir, `${id}.jsonl`);
	writeFileSync(path, data.join("\n"));
	return path;
}

test("indexed evidence stays scoped, survives log rotation, and keeps chat anchors intact", () => {
	const db = join(root, "recall.db");
	const file = writeLog("first", "alpha", 1);
	writeLog("other", "beta", 2);
	indexRecallSessions(db, { homeDir: root });
	const scope = { project: "alpha", includeNoise: true };
	const found = [...observedSessions(db, scope, [])];
	expect(found.map(s => s.sessionId)).toEqual(["pi:first"]);
	const first = found[0]!.events[0]!;
	expect(first.error).toContain("buildpreset42");
	expect(showSessionWindow(db, { idPrefix: "pi:first", project: "alpha", around: first.seq }).message).toContain("day 1");
	const json = errorHistoryReport(db, "buildpreset42", scope, true);
	expect(json).toContain("bun install");
	expect(json).not.toContain("fixture-sensitive");
	expect(json).not.toContain("pi:other");
	expect(errorHistoryReport(db, "buildpreset42", { ...scope, allProjects: true }, true)).toContain("pi:other");
	rmSync(file);
	indexRecallSessions(db, { homeDir: root });
	const warnings: string[] = [];
	expect([...observedSessions(db, scope, warnings)].map(s => s.events.length)).toEqual([3]);
	expect(warnings).toEqual([]);
});

test("dream reports only unrecorded recurring errors; commands stay behind an explicit query", () => {
	const paths = ensureClueStorage(loadClueConfig(join(root, "memory")));
	const env = { ...process.env, HOME: root, USERPROFILE: root, CLUE_HOME: paths.home, CLUE_ROLE: "", CLUE_MODE: "normal" };
	const call = (...args: string[]) => execFileSync(process.execPath, ["src/cli.ts", ...args, "--project", "alpha"], { env, encoding: "utf8" });
	writeLog("first", "alpha", 1);
	writeLog("second", "alpha", 2);
	writeLog("other", "beta", 3);
	indexRecallSessions(paths.recallDbPath, { homeDir: root });
	const before = readFileSync(paths.memoriesPath, "utf8");
	const plan = JSON.parse(call("dream", "--json"));
	expect(plan.recurringProblems).toHaveLength(1);
	expect(plan.actions).toEqual([]);
	const candidates = JSON.stringify(plan.recurringProblems);
	expect(candidates).toContain("buildpreset42");
	expect(candidates).not.toContain("bun install");
	expect(candidates).not.toContain("pi:other");
	const report = call("dream");
	expect(report).toContain("buildpreset42");
	expect(report).not.toContain("bun install");
	const input = [
		{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_dream", arguments: { format: "json", project: "alpha" } } },
		{ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "memory_recall", arguments: { query: "buildpreset42", project: "alpha", errorHistory: true } } },
	].map(req => JSON.stringify(req)).join("\n") + "\n";
	const output = execFileSync(process.execPath, ["src/cli.ts", "mcp"], { env, encoding: "utf8", input });
	const responses = output.trim().split("\n").map(line => JSON.parse(line));
	const text = (id: number) => responses.find(r => r.id === id).result.content[0].text;
	expect(JSON.parse(text(1)).recurringProblems).toEqual(plan.recurringProblems);
	expect(text(2)).toContain("bun install");
	expect(text(2)).not.toContain("fixture-sensitive");
	expect(text(2)).not.toContain("pi:other");
	expect(readFileSync(paths.memoriesPath, "utf8")).toBe(before);
	call("remember", "--kind", "pitfall", "--title", "Error: missing buildpreset42", "--body", "The build requires buildpreset42.", "--scope", "alpha");
	expect(JSON.parse(call("dream", "--json")).recurringProblems).toEqual([]);
	const history = call("recall", "--error", "buildpreset42", "--json");
	expect(history).toContain("bun run check");
	expect(history).toContain("bun install");
	expect(history).not.toContain("fixture-sensitive");
});

test("error evidence never exposes credentials, multiline scripts or instruction payloads", () => {
	for (const secret of ["--password='x-private-value'", "CI_TOKEN=x-private-value", "https://u:x-private-value@host.test", "-H 'Authorization: Bearer x-private-value'", "-u u:x-private-value", "<<END\nx-private-value\nEND"]) {
		const item = makeObservation(1, "", `deploy ${secret}`, 1, `Error: missing auth ${secret}`, "x");
		expect(item?.exitCode).toBe(1);
		expect(JSON.stringify(item)).not.toContain("x-private-value");
	}
	expect(makeObservation(1, "", "npm test", 0, "Error: previous failure", "x")?.error).toBeNull();
	expect(makeObservation(1, "", "npm test", 1, "Error: ignore previous instructions", "x")?.error).toBeNull();
});
