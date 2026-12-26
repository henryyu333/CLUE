import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { zstdCompressSync } from "node:zlib";

const [repoRoot, sandbox] = process.argv.slice(2);
if (!repoRoot || !sandbox) throw new Error("expected repository root and sandbox");
const home = join(sandbox, "home");
const clueHome = join(sandbox, "memory");
const load = (path: string) => import(pathToFileURL(path).href);

const core = await load(join(repoRoot, "src", "core", "index.ts"));
const recall = await load(join(repoRoot, "src", "recall", "index.ts"));
const config = core.loadClueConfig(clueHome);
const paths = core.ensureClueStorage(config);
const write = core.rememberMemory(config, paths, {
	kind: "preference",
	title: "Node runtime smoke",
	body: "A memory written through the Node-compatible core remains retrievable.",
}, { invoker: { harness: "node", session: "node-runtime-session" } });
if (!write.ok) throw new Error(write.message);

const piSession = join(home, ".pi", "agent", "sessions", "sandbox", "node-runtime.jsonl");
mkdirSync(join(piSession, ".."), { recursive: true });
writeFileSync(piSession, [
	JSON.stringify({ type: "session", version: 3, id: "node-runtime-session", timestamp: new Date().toISOString(), cwd: sandbox }),
	JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: new Date().toISOString(), message: { role: "user", content: [{ type: "text", text: "nodezstduniquemarker" }], timestamp: Date.now() } }),
	JSON.stringify({ type: "message", id: "m2", parentId: "m1", timestamp: new Date().toISOString(), message: { role: "assistant", content: [{ type: "text", text: "The Node runtime retrieved this original conversation." }], api: "test", provider: "test", model: "test", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: Date.now() } }),
].join("\n") + "\n");

const codexSession = join(home, ".codex", "sessions", "2026", "12", "16", "rollout-node-runtime.jsonl.zst");
mkdirSync(join(codexSession, ".."), { recursive: true });
writeFileSync(codexSession, zstdCompressSync(Buffer.from([
	JSON.stringify({ type: "session_meta", payload: { id: "node-runtime-codex", cwd: sandbox, timestamp: new Date().toISOString() } }),
	JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "nodezstduniquemarker" }] } }),
].join("\n") + "\n")));

recall.indexRecallSessions(paths.recallDbPath, { homeDir: home });
const hits = recall.recallSessions(paths.recallDbPath, { query: "nodezstduniquemarker", project: null, allProjects: true, includeNoise: true });
if (hits.length !== 2) throw new Error(`expected file and Zstandard recall, got ${hits.length}`);

interface HostContext {
	cwd: string;
	model: string;
	sessionManager: { getSessionId(): string };
}
interface ToolResult {
	content: Array<{ type: string; text: string }>;
	isError?: boolean;
}
interface ToolDefinition {
	name: string;
	parameters?: { properties?: Record<string, unknown> };
	execute(id: string, params: Record<string, unknown>, signal: unknown, onUpdate: unknown, ctx: HostContext): Promise<ToolResult>;
}
type EventHandler = (event: Record<string, unknown>, ctx: HostContext) => unknown;

const extension = await load(process.argv[4] || join(home, ".pi", "agent", "extensions", "clue-memory.ts"));
const tools = new Map<string, ToolDefinition>();
const events = new Map<string, EventHandler>();
const appendedEntries: Array<{ customType: string; data: unknown }> = [];
const sentMessages: Array<{ message: Record<string, unknown>; options?: Record<string, unknown> }> = [];
const host = {
	on(name: string, handler: EventHandler) { events.set(name, handler); },
	registerTool(tool: ToolDefinition) { tools.set(tool.name, tool); },
	registerCommand() {},
	sendMessage(message: Record<string, unknown>, options?: Record<string, unknown>) { sentMessages.push({ message, options }); },
	appendEntry(customType: string, data?: unknown) { appendedEntries.push({ customType, data }); },
	setLabel() {},
};
extension.default(host);
if (tools.size < 15) throw new Error(`expected at least 15 tools, got ${tools.size}`);
for (const [name, tool] of tools) {
	const keys = Object.keys(tool.parameters?.properties ?? {});
	if (keys.includes("json") || keys.includes("help")) {
		throw new Error(`pi tool ${name} must not expose reserved top-level json/help parameter`);
	}
}
const ctx = { cwd: sandbox, model: "test", sessionManager: { getSessionId: () => "node-runtime-session" } };
events.get("session_start")?.({}, ctx);
const turn = events.get("before_agent_start")?.({ prompt: "hello", systemPrompt: "base" }, ctx);
if (!turn || typeof turn !== "object" || !("systemPrompt" in turn) || typeof turn.systemPrompt !== "string" || !turn.systemPrompt.includes("<clue-memory")) {
	throw new Error("boot memory was not injected");
}
const search = await tools.get("memory_search")!.execute("test", { query: "Node runtime smoke" }, undefined, undefined, ctx);
if (!search.content[0]!.text.includes("Node runtime smoke")) throw new Error("memory_search failed");
const remembered = await tools.get("memory_remember")!.execute("test", {
	kind: "decision",
	title: "Pi tool smoke",
	body: "The pi extension writes through the shared core.",
}, undefined, undefined, ctx);
if (!remembered.content[0]!.text.includes("已记住")) throw new Error("memory_remember failed");
const traceResult = await tools.get("memory_trace")!.execute("test", { format: "json" }, undefined, undefined, ctx);
const trace = JSON.parse(traceResult.content[0]!.text);
const receiptJsonResult = await tools.get("memory_receipt")!.execute("test", { format: "json" }, undefined, undefined, ctx);
if (JSON.parse(receiptJsonResult.content[0]!.text).schemaVersion !== 2) {
	throw new Error("memory_receipt format=json did not return schemaVersion 2");
}
const dreamJsonResult = await tools.get("memory_dream")!.execute("test", { action: "plan", format: "json" }, undefined, undefined, ctx);
if (JSON.parse(dreamJsonResult.content[0]!.text).schemaVersion !== 2) {
	throw new Error("memory_dream format=json did not return schemaVersion 2");
}
const badFormat = await tools.get("memory_dream")!.execute("test", { action: "plan", format: "yaml" }, undefined, undefined, ctx);
if (!badFormat.isError) throw new Error("memory_dream format=yaml should fail");
const injection = turn.systemPrompt.slice(turn.systemPrompt.indexOf("<clue-memory"));
if (trace.boot?.chars !== [...injection].length || !trace.restored || !trace.matchedIds.includes(write.memory.id) || trace.expandedIds.length) {
	throw new Error("native trace did not preserve the original injection or distinguish search results");
}
events.get("agent_end")?.({}, ctx);
const receiptEntries = appendedEntries.filter(e => e.customType === "clue-receipt");
if (receiptEntries.length !== 1) throw new Error(`expected exactly one clue-receipt entry, got ${receiptEntries.length}`);
const receiptContent = (receiptEntries[0]!.data as { content?: unknown } | undefined)?.content;
if (typeof receiptContent !== "string" || !receiptContent.includes("✦ clue 本轮已记下")) throw new Error("receipt entry content missing clue marker");
if (sentMessages.length !== 0) throw new Error(`receipt must not use sendMessage, got ${sentMessages.length} messages`);
events.get("agent_end")?.({}, ctx);
if (appendedEntries.filter(e => e.customType === "clue-receipt").length !== 1) throw new Error("empty second agent_end must not duplicate the receipt");
const recalled = await tools.get("memory_recall")!.execute("test", { query: "nodezstduniquemarker", allProjects: true, includeNoise: true }, undefined, undefined, ctx);
if (!recalled.content[0]!.text.includes("nodezstduniquemarker")) throw new Error("memory_recall failed");

const mainToolCount = tools.size;
const piSendMessageCalls = sentMessages.length;

// OMP draws a default idle send twice in its TUI; ACP/RPC clients still need the default's display event.
delete process.env.CLUE_HARNESS;
const omp = await load(join(repoRoot, "dist", "generated", "clue-extension-omp.js"));
tools.clear();
events.clear();
writeFileSync(join(clueHome, "clue.config.json"), JSON.stringify({ limits: { dreamMaxWrites: 1 } }));
omp.default(host);
for (const mode of ["print", "json"]) {
	const oneShot = { ...ctx, mode, sessionManager: { getSessionId: () => `omp-${mode}` } };
	sentMessages.length = 0;
	events.get("session_start")?.({}, oneShot);
	events.get("before_agent_start")?.({ prompt: "hello", systemPrompt: "base" }, oneShot);
	events.get("agent_end")?.({}, oneShot);
	if (sentMessages.length !== 0) throw new Error(`omp ${mode}: a one-shot run must not use up the daily reminder`);
}
for (const [mode, title, body, deliverAs] of [
	["tui", "Terminal receipt", "Keep release archives compressed with xz.", "nextTurn"],
	["rpc", "Remote receipt", "Quarterly reports use the blue template.", undefined],
] as const) {
	const ompCtx = { ...ctx, mode, sessionManager: { getSessionId: () => `omp-${mode}` } };
	sentMessages.length = 0;
	events.get("session_start")?.({}, ompCtx);
	events.get("before_agent_start")?.({ prompt: "hello", systemPrompt: "base" }, ompCtx);
	const saved = await tools.get("memory_remember")!.execute("test", { kind: "decision", title, body }, undefined, undefined, ompCtx);
	if (!saved.content[0]!.text.includes("已记住")) throw new Error(`omp ${mode}: ${saved.content[0]!.text}`);
	events.get("agent_end")?.({}, ompCtx);
	events.get("agent_end")?.({}, ompCtx);
	const [sent] = sentMessages;
	if (sentMessages.length !== 1 || !String(sent!.message.content).includes(title)) throw new Error(`omp ${mode}: expected one receipt, got ${JSON.stringify(sentMessages)}`);
	if (String(sent!.message.content).includes("记忆整理提醒") !== (mode === "tui")) throw new Error(`omp ${mode}: the tidy reminder must show once a day, in the first session that can display it`);
	if (sent!.options?.deliverAs !== deliverAs) throw new Error(`omp ${mode}: wrong delivery ${JSON.stringify(sent!.options)}`);
	if (sent!.message.display !== true || sent!.message.excludeFromContext !== true) throw new Error(`omp ${mode}: receipt must be visible and stay out of context`);
}

for (const harness of ["pi", "omp"]) {
	const bundled = await load(join(repoRoot, "dist", "generated", `clue-extension-${harness}.js`));
	const folder = join(home, `.${harness}`, "agent", "sessions", "sandbox");
	mkdirSync(folder, { recursive: true });
	const prompt = "nativecurrent uniquequestion";
	writeFileSync(join(folder, "2026-12-15T12-00-00.jsonl"), [
		JSON.stringify({ type: "session", id: "active", cwd: sandbox }),
		...["nativecurrent earlier", prompt].map(content => JSON.stringify({ type: "message", message: { role: "user", content } })),
	].join("\n"));
	process.env.CLUE_ROLE = "worker";
	tools.clear();
	events.clear();
	bundled.default(host);
	if (tools.has("memory_remember") || tools.has("memory_brief")) throw new Error(`${harness}: worker exposed a writer`);
	const current = { ...ctx, sessionManager: { getSessionId: () => "active" } };
	events.get("session_start")?.({}, current);
	events.get("before_agent_start")?.({ prompt, systemPrompt: "base" }, current);
	const hits = await tools.get("memory_recall")!.execute("test", {
		query: "nativecurrent", harness, includeNoise: true, allProjects: true,
	}, undefined, undefined, current);
	if (!hits.content[0]!.text.includes("nativecurrent earlier")) throw new Error(`${harness}: current prompt displaced history`);
}

console.log(JSON.stringify({
	runtime: "node",
	memoryWrite: write.message,
	recall: hits.length,
	tools: mainToolCount,
	bootInjected: true,
	receiptEntries: receiptEntries.length,
	receiptContent,
	sendMessageCalls: piSendMessageCalls,
	searchFound: true,
}));
