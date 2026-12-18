import { describe, expect, test } from "bun:test";
import { extractFileEvents } from "../src/recall/file-events.ts";

function jsonl(...items: unknown[]): string[] {
	return items.map(item => (typeof item === "string" ? item : JSON.stringify(item) ?? ""));
}

describe("extractFileEvents", () => {
	test("pairs Pi and OMP tool calls by id with native exit code, isError, timestamps and seq", () => {
		const piLines = jsonl(
			{
				type: "session",
				version: 3,
				id: "pi-sess",
				timestamp: "2026-12-18T10:00:00.000Z",
				cwd: "/workspace/demo",
			},
			{
				type: "message",
				id: "u1",
				parentId: null,
				timestamp: "2026-12-18T10:00:01.000Z",
				message: { role: "user", content: "please run the tests", timestamp: 1797597601000 },
			},
			{
				type: "message",
				id: "a1",
				parentId: "u1",
				timestamp: "2026-12-18T10:00:02.000Z",
				message: {
					role: "assistant",
					content: [
						{ type: "text", text: "Running the suite." },
						{ type: "toolCall", id: "call_1", name: "bash", arguments: { command: "npm test" } },
					],
					api: "anthropic-messages",
					provider: "anthropic",
					model: "claude-sonnet-4-5",
					usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					stopReason: "toolUse",
					timestamp: 1797597602000,
				},
			},
			{
				type: "message",
				id: "r1",
				parentId: "a1",
				timestamp: "2026-12-18T10:00:04.000Z",
				message: {
					role: "toolResult",
					toolCallId: "call_1",
					toolName: "bash",
					content: [{ type: "text", text: "FAIL test/a.test.ts\nError: expected 1 to be 2" }],
					details: { exit_code: 1, wall_time_seconds: 2 },
					structuredContent: { exit_code: 1, output: "FAIL test/a.test.ts" },
					isError: true,
					timestamp: 1797597604000,
				},
			},
			{
				type: "message",
				id: "a2",
				parentId: "r1",
				timestamp: "2026-12-18T10:00:05.000Z",
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: "call_2", name: "bash", arguments: { command: "npm run typecheck" } }],
					stopReason: "toolUse",
					timestamp: 1797597605000,
				},
			},
			{
				type: "message",
				id: "r2",
				parentId: "a2",
				timestamp: "2026-12-18T10:00:06.000Z",
				message: {
					role: "toolResult",
					toolCallId: "call_2",
					toolName: "bash",
					content: [{ type: "text", text: "TypeError: cannot read property of undefined" }],
					isError: true,
					timestamp: 1797597606000,
				},
			},
			{
				type: "message",
				id: "a3",
				parentId: "r2",
				timestamp: "2026-12-18T10:00:07.000Z",
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: "call_3", name: "bash", arguments: { command: "npm run build" } }],
					stopReason: "toolUse",
					timestamp: 1797597607000,
				},
			},
			{
				type: "message",
				id: "r3",
				parentId: "a3",
				timestamp: "2026-12-18T10:00:08.000Z",
				message: {
					role: "toolResult",
					toolCallId: "call_3",
					toolName: "bash",
					content: [{ type: "text", text: "Error: build failed\n\nCommand exited with code 2" }],
					isError: true,
					timestamp: 1797597608000,
				},
			},
		);
		expect(extractFileEvents("pi", piLines)).toEqual([
			{
				seq: 2,
				ts: "2026-12-18T10:00:04.000Z",
				command: "npm test",
				exitCode: 1,
				error: "Error: expected 1 to be 2",
				eventId: "call_1",
			},
			{
				seq: 2,
				ts: "2026-12-18T10:00:06.000Z",
				command: "npm run typecheck",
				exitCode: null,
				error: "TypeError: cannot read property of undefined",
				eventId: "call_2",
			},
			{
				seq: 2,
				ts: "2026-12-18T10:00:08.000Z",
				command: "npm run build",
				exitCode: 2,
				error: "Error: build failed",
				eventId: "call_3",
			},
		]);

		const ompLines = jsonl(
			{ type: "session", id: "omp-sess", timestamp: "2026-12-18T10:10:00.000Z", cwd: "/workspace/demo" },
			{
				type: "message",
				id: "u1",
				timestamp: "2026-12-18T10:10:01.000Z",
				message: { role: "user", content: "check lint and status" },
			},
			{
				type: "message",
				id: "a1",
				timestamp: "2026-12-18T10:10:02.000Z",
				message: {
					role: "assistant",
					content: [
						{ type: "text", text: "Trying direct shell." },
						{ type: "toolCall", id: "call_omp", name: "bash", arguments: { command: "npm run lint" } },
					],
				},
			},
			{
				type: "message",
				id: "r1",
				timestamp: "2026-12-18T10:10:03.000Z",
				message: {
					role: "toolResult",
					toolCallId: "call_omp",
					toolName: "bash",
					content: [{ type: "text", text: "Error: lint failed" }],
					details: { exitCode: 2, wallTimeMs: 1200 },
					isError: false,
				},
			},
			{
				type: "message",
				id: "b1",
				timestamp: "2026-12-18T10:10:04.000Z",
				message: {
					role: "bashExecution",
					command: "git status --short",
					output: "clean",
					exitCode: 0,
					cancelled: false,
					truncated: false,
					timestamp: 1797598204000,
				},
			},
			{
				type: "message",
				id: "a2",
				timestamp: "2026-12-18T10:10:05.000Z",
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: "call_omp2", name: "bash", arguments: { command: "npm run build" } }],
				},
			},
			{
				type: "message",
				id: "r2",
				timestamp: "2026-12-18T10:10:06.000Z",
				message: {
					role: "toolResult",
					toolCallId: "call_omp2",
					toolName: "bash",
					content: [{ type: "text", text: "build passed" }],
					details: { trace: { status: 0 } },
					isError: false,
				},
			},
		);
		expect(extractFileEvents("omp", ompLines)).toEqual([
			{
				seq: 2,
				ts: "2026-12-18T10:10:03.000Z",
				command: "npm run lint",
				exitCode: 2,
				error: "Error: lint failed",
				eventId: "call_omp",
			},
			{
				seq: 2,
				ts: "2026-12-18T10:10:04.000Z",
				command: "git status --short",
				exitCode: 0,
				error: null,
				eventId: "",
			},
			{
				seq: 2,
				ts: "2026-12-18T10:10:06.000Z",
				command: "npm run build",
				exitCode: 0,
				error: null,
				eventId: "call_omp2",
			},
		]);
	});

	test("keeps Claude Bash pairing by tool id through out-of-order results and failures without codes", () => {
		const lines = jsonl(
			{
				parentUuid: null,
				isSidechain: false,
				cwd: "/workspace/demo",
				sessionId: "claude-sess",
				type: "user",
				message: { role: "user", content: "fix the failing tests" },
				uuid: "u1",
				timestamp: "2026-12-18T11:00:00.000Z",
			},
			{
				parentUuid: "u1",
				isSidechain: false,
				cwd: "/workspace/demo",
				sessionId: "claude-sess",
				type: "assistant",
				message: {
					id: "msg_1",
					type: "message",
					role: "assistant",
					model: "claude-sonnet-4-5",
					content: [
						{ type: "text", text: "I will build and test." },
						{ type: "tool_use", id: "toolu_build", name: "Bash", input: { command: "npm run build", description: "Build" } },
						{ type: "tool_use", id: "toolu_test", name: "Bash", input: { command: "npm test", description: "Test" } },
						{ type: "tool_use", id: "toolu_read", name: "Read", input: { file_path: "src/a.ts" } },
					],
					stop_reason: "tool_use",
				},
				uuid: "a1",
				timestamp: "2026-12-18T11:00:02.000Z",
			},
			{
				parentUuid: "a1",
				isSidechain: false,
				cwd: "/workspace/demo",
				sessionId: "claude-sess",
				type: "user",
				message: {
					role: "user",
					content: [{ tool_use_id: "toolu_test", type: "tool_result", content: "Tests passed", is_error: false }],
				},
				toolUseResult: { stdout: "Tests passed", stderr: "", interrupted: false, isImage: false },
				uuid: "tr1",
				timestamp: "2026-12-18T11:00:03.000Z",
			},
			{
				parentUuid: "tr1",
				isSidechain: false,
				cwd: "/workspace/demo",
				sessionId: "claude-sess",
				type: "user",
				message: {
					role: "user",
					content: [{ tool_use_id: "toolu_build", type: "tool_result", content: "", is_error: true }],
				},
				toolUseResult: { stdout: "", stderr: "Error: build failed", interrupted: false, isImage: false },
				uuid: "tr2",
				timestamp: "2026-12-18T11:00:04.000Z",
			},
			{
				parentUuid: "tr2",
				isSidechain: false,
				cwd: "/workspace/demo",
				sessionId: "claude-sess",
				type: "user",
				message: {
					role: "user",
					content: [{ tool_use_id: "toolu_unknown", type: "tool_result", content: "orphan", is_error: false }],
				},
				uuid: "tr3",
				timestamp: "2026-12-18T11:00:05.000Z",
			},
		);
		expect(extractFileEvents("claude", lines)).toEqual([
			{
				seq: 2,
				ts: "2026-12-18T11:00:03.000Z",
				command: "npm test",
				exitCode: null,
				error: null,
				eventId: "toolu_test",
			},
			{
				seq: 2,
				ts: "2026-12-18T11:00:04.000Z",
				command: "npm run build",
				exitCode: null,
				error: "Error: build failed",
				eventId: "toolu_build",
			},
		]);
	});

	test("reads Codex response_item calls, function_call_output and exec_command_end exit codes", () => {
		const lines = jsonl(
			{
				timestamp: "2026-12-18T12:00:00.000Z",
				type: "session_meta",
				payload: { session_id: "codex-sess", cwd: "/workspace/demo" },
			},
			{
				timestamp: "2026-12-18T12:00:01.000Z",
				type: "response_item",
				payload: { type: "message", role: "user", content: [{ type: "input_text", text: "run checks" }] },
			},
			{
				timestamp: "2026-12-18T12:00:02.000Z",
				type: "response_item",
				payload: {
					type: "function_call",
					name: "shell",
					arguments: JSON.stringify({ command: ["bash", "-lc", "npm test"] }),
					call_id: "call_a",
				},
			},
			{
				timestamp: "2026-12-18T12:00:02.500Z",
				type: "response_item",
				payload: {
					type: "function_call",
					name: "exec_command",
					arguments: JSON.stringify({ cmd: "npm run build", workdir: "/workspace/demo" }),
					call_id: "call_b",
				},
			},
			{
				timestamp: "2026-12-18T12:00:03.000Z",
				type: "response_item",
				payload: { type: "function_call_output", call_id: "call_b", output: "build passed" },
			},
			{
				timestamp: "2026-12-18T12:00:04.000Z",
				type: "response_item",
				payload: { type: "function_call_output", call_id: "call_a", output: "Error: test failed" },
			},
			{
				timestamp: "2026-12-18T12:00:04.500Z",
				type: "event_msg",
				payload: {
					type: "exec_command_end",
					call_id: "call_a",
					command: ["bash", "-lc", "npm test"],
					cwd: "/workspace/demo",
					stdout: "Error: test failed",
					stderr: "",
					aggregated_output: "Error: test failed",
					exit_code: 1,
					duration: 2,
				},
			},
			{
				timestamp: "2026-12-18T12:00:05.000Z",
				type: "event_msg",
				payload: {
					type: "exec_command_begin",
					call_id: "call_c",
					command: ["bash", "-lc", "pnpm lint"],
					cwd: "/workspace/demo",
				},
			},
			{
				timestamp: "2026-12-18T12:00:06.000Z",
				type: "event_msg",
				payload: {
					type: "exec_command_end",
					call_id: "call_c",
					command: ["bash", "-lc", "pnpm lint"],
					cwd: "/workspace/demo",
					aggregated_output: "lint passed",
					exit_code: 0,
				},
			},
			{
				timestamp: "2026-12-18T12:00:07.000Z",
				type: "response_item",
				payload: {
					type: "local_shell_call",
					call_id: "call_d",
					action: { type: "exec", command: ["bash", "-lc", "git status --short"] },
				},
			},
			{
				timestamp: "2026-12-18T12:00:08.000Z",
				type: "response_item",
				payload: { type: "function_call_output", call_id: "call_d", output: "clean" },
			},
			{
				timestamp: "2026-12-18T12:00:09.000Z",
				type: "response_item",
				payload: {
					type: "function_call",
					name: "shell",
					arguments: JSON.stringify({ command: ["bash", "-lc", "npm run lint"] }),
					call_id: "call_e",
				},
			},
			{
				timestamp: "2026-12-18T12:00:10.000Z",
				type: "response_item",
				payload: {
					type: "function_call_output",
					call_id: "call_e",
					output: "Process exited with code 1\nWall time: 0.4 seconds\nOutput:\nError: lint failed",
				},
			},
		);
		expect(extractFileEvents("codex", lines)).toEqual([
			{
				seq: 1,
				ts: "2026-12-18T12:00:03.000Z",
				command: "npm run build",
				exitCode: null,
				error: null,
				eventId: "call_b",
			},
			{
				seq: 1,
				ts: "2026-12-18T12:00:04.000Z",
				command: "npm test",
				exitCode: 1,
				error: "Error: test failed",
				eventId: "call_a",
			},
			{
				seq: 1,
				ts: "2026-12-18T12:00:06.000Z",
				command: "pnpm lint",
				exitCode: 0,
				error: null,
				eventId: "call_c",
			},
			{
				seq: 1,
				ts: "2026-12-18T12:00:08.000Z",
				command: "git status --short",
				exitCode: null,
				error: null,
				eventId: "call_d",
			},
			{
				seq: 1,
				ts: "2026-12-18T12:00:10.000Z",
				command: "npm run lint",
				exitCode: 1,
				error: "Error: lint failed",
				eventId: "call_e",
			},
		]);
	});

	test("extracts AGY run_command calls and pairs GENERIC result steps by step_index", () => {
		const lines = jsonl(
			{
				step_index: 0,
				source: "USER_EXPLICIT",
				type: "USER_INPUT",
				created_at: "2026-12-18T13:00:00.000Z",
				content: "<USER_REQUEST>\ncheck the build\n</USER_REQUEST>",
			},
			{
				step_index: 1,
				source: "MODEL",
				type: "PLANNER_RESPONSE",
				created_at: "2026-12-18T13:00:01.000Z",
				content: "Running the checks now.",
				tool_calls: [
					{ name: "run_command", args: { CommandLine: JSON.stringify("npm test") } },
					{ name: "run_command", args: { CommandLine: JSON.stringify("npm run build") } },
				],
			},
			{
				step_index: 3,
				source: "MODEL",
				type: "GENERIC",
				created_at: "2026-12-18T13:00:04.000Z",
				status: "ERROR",
				content: "Step Id: 3\nCreated At: 2026-12-18T13:00:03.000Z\nCompleted At: 2026-12-18T13:00:04.000Z\nError: build failed",
				error: "command exited with code 1",
			},
			{
				step_index: 2,
				source: "MODEL",
				type: "GENERIC",
				created_at: "2026-12-18T13:00:05.000Z",
				status: "DONE",
				content: "Step Id: 2\nCreated At: 2026-12-18T13:00:02.000Z\nCompleted At: 2026-12-18T13:00:05.000Z\nTests passed",
			},
		);
		expect(extractFileEvents("agy", lines)).toEqual([
			{
				seq: 2,
				ts: "2026-12-18T13:00:04.000Z",
				command: "npm run build",
				exitCode: null,
				error: "Error: build failed",
				eventId: "",
			},
			{
				seq: 2,
				ts: "2026-12-18T13:00:05.000Z",
				command: "npm test",
				exitCode: null,
				error: null,
				eventId: "",
			},
		]);
	});

	test("keeps seq aligned with legacy user/assistant message counting", () => {
		const piLines = jsonl(
			{ type: "session", id: "s", timestamp: "2026-12-18T14:00:00.000Z", cwd: "/workspace/demo" },
			{ type: "message", timestamp: "2026-12-18T14:00:01.000Z", message: { role: "user", content: "first" } },
			{
				type: "message",
				timestamp: "2026-12-18T14:00:02.000Z",
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "git status --short" } }],
				},
			},
			{
				type: "message",
				timestamp: "2026-12-18T14:00:03.000Z",
				message: {
					role: "toolResult",
					toolCallId: "c1",
					toolName: "bash",
					content: [{ type: "text", text: "clean" }],
					details: { exit_code: 0 },
					isError: false,
				},
			},
			{
				type: "message",
				timestamp: "2026-12-18T14:00:04.000Z",
				message: { role: "assistant", content: [{ type: "text", text: "All clean." }] },
			},
			{ type: "message", timestamp: "2026-12-18T14:00:05.000Z", message: { role: "user", content: "now run tests" } },
			{
				type: "message",
				timestamp: "2026-12-18T14:00:06.000Z",
				message: {
					role: "assistant",
					content: [
						{ type: "text", text: "Running tests." },
						{ type: "toolCall", id: "c2", name: "bash", arguments: { command: "npm test" } },
					],
				},
			},
			{
				type: "message",
				timestamp: "2026-12-18T14:00:07.000Z",
				message: {
					role: "toolResult",
					toolCallId: "c2",
					toolName: "bash",
					content: [{ type: "text", text: "passed" }],
					details: { exit_code: 0 },
					isError: false,
				},
			},
		);
		const piEvents = extractFileEvents("pi", piLines);
		expect(piEvents.map(e => [e.seq, e.command, e.exitCode])).toEqual([
			[1, "git status --short", 0],
			[4, "npm test", 0],
		]);

		const agyLines = jsonl(
			{
				step_index: 0,
				source: "USER_EXPLICIT",
				type: "USER_INPUT",
				created_at: "2026-12-18T14:10:00.000Z",
				content: "check status",
			},
			{
				step_index: 1,
				source: "MODEL",
				type: "PLANNER_RESPONSE",
				created_at: "2026-12-18T14:10:01.000Z",
				content: "",
				tool_calls: [{ name: "run_command", args: { CommandLine: JSON.stringify("git status --short") } }],
			},
			{
				step_index: 2,
				source: "MODEL",
				type: "GENERIC",
				created_at: "2026-12-18T14:10:02.000Z",
				status: "DONE",
				content: "Step Id: 2\nCreated At: 2026-12-18T14:10:01.000Z\nCompleted At: 2026-12-18T14:10:02.000Z\nclean",
			},
		);
		expect(extractFileEvents("agy", agyLines).map(e => [e.seq, e.command, e.exitCode])).toEqual([
			[1, "git status --short", null],
		]);
	});

	test("ignores plain prose, malformed lines, orphan results and unknown harnesses", () => {
		expect(
			extractFileEvents("pi", jsonl(
				{ type: "message", timestamp: "2026-12-18T15:00:00.000Z", message: { role: "user", content: "run npm test" } },
				{
					type: "message",
					timestamp: "2026-12-18T15:00:01.000Z",
					message: { role: "assistant", content: [{ type: "text", text: "Run npm test and it should pass." }] },
				},
				{
					type: "message",
					timestamp: "2026-12-18T15:00:02.000Z",
					message: {
						role: "assistant",
						content: [
							{ type: "toolCall", id: "amb_a", name: "bash", arguments: { command: "npm test" } },
							{ type: "toolCall", id: "amb_b", name: "bash", arguments: { command: "npm run build" } },
						],
					},
				},
				{
					type: "message",
					timestamp: "2026-12-18T15:00:03.000Z",
					message: {
						role: "toolResult",
						toolName: "bash",
						content: [{ type: "text", text: "ambiguous orphan result" }],
						isError: false,
					},
				},
				"",
				"{not json",
			)),
		).toEqual([]);

		expect(
			extractFileEvents("claude", jsonl(
				{
					type: "user",
					message: { role: "user", content: "run npm test" },
					uuid: "u1",
					timestamp: "2026-12-18T15:00:00.000Z",
				},
				{
					type: "assistant",
					message: {
						role: "assistant",
						content: [{ type: "text", text: "Run `npm test` to verify." }],
					},
					uuid: "a1",
					timestamp: "2026-12-18T15:00:01.000Z",
				},
				{
					type: "assistant",
					message: {
						role: "assistant",
						content: [{ type: "tool_use", id: "orphan", name: "Bash", input: { command: "npm test" } }],
					},
					uuid: "a2",
					timestamp: "2026-12-18T15:00:02.000Z",
				},
				{
					type: "user",
					message: {
						role: "user",
						content: [{ type: "tool_result", tool_use_id: "missing", content: "orphan", is_error: false }],
					},
					uuid: "u2",
					timestamp: "2026-12-18T15:00:03.000Z",
				},
			)),
		).toEqual([]);

		expect(
			extractFileEvents("codex", jsonl(
				{
					timestamp: "2026-12-18T15:00:00.000Z",
					type: "response_item",
					payload: { type: "message", role: "user", content: [{ type: "input_text", text: "run npm test" }] },
				},
				{
					timestamp: "2026-12-18T15:00:01.000Z",
					type: "response_item",
					payload: {
						type: "message",
						role: "assistant",
						content: [{ type: "output_text", text: "npm test is the command to run." }],
					},
				},
				{
					timestamp: "2026-12-18T15:00:02.000Z",
					type: "event_msg",
					payload: { type: "agent_message", message: "npm test is the command to run." },
				},
			)),
		).toEqual([]);

		expect(
			extractFileEvents("agy", jsonl(
				{
					step_index: 0,
					source: "USER_EXPLICIT",
					type: "USER_INPUT",
					created_at: "2026-12-18T15:00:00.000Z",
					content: "run npm test",
				},
				{
					step_index: 1,
					source: "MODEL",
					type: "PLANNER_RESPONSE",
					created_at: "2026-12-18T15:00:01.000Z",
					content: "I would run npm test next.",
				},
			)),
		).toEqual([]);

		expect(extractFileEvents("unknown-harness", jsonl({ type: "message", message: { role: "user", content: "x" } }))).toEqual([]);
	});
});
