import type { RawToolCall } from "../observations.ts";
import type { TranscriptTail } from "./pi-transcript.ts";

export type RecallHarness = string;

export interface ProjectDerivationOptions {
	worktreeSuffixes?: readonly string[];
	workspaceRoots?: readonly string[];
	projectAliases?: Readonly<Record<string, string>>;
	projectCache?: Map<string, string>;
	homeDir?: string;
}

export interface ParsedMessage {
	seq: number;
	role: "user" | "assistant";
	ts: string;
	content: string;
	/** Taken back or rewritten by the user, so no longer part of the conversation. */
	withdrawn?: true;
}

export interface ParsedSession {
	sourceKey: string;
	id: string;
	harness: RecallHarness;
	project: string;
	cwd: string;
	title: string;
	firstUserMsg: string;
	lastUserMsg: string;
	sourcePath: string;
	startedAt: string;
	updatedAt: string;
	isNoise: boolean;
	mtimeMs: number;
	sizeBytes: number;
	messages: ParsedMessage[];
	/** Transcript lines already in memory, reused to extract tool records without a second read. Never stored. */
	rawLines?: readonly (string | Record<string, unknown>)[];
	/** Tool calls, when the parser already paired them while reading messages. Never stored in this form. */
	toolCalls?: readonly RawToolCall[];
	/** Where to continue next time, for transcripts that only grow. */
	tail?: TranscriptTail;
}

/** One tool call as shown by `clue show --include-tools`. */
export interface ToolTraceEntry {
	afterSeq: number;
	ordinal: number;
	toolName: string;
	argsText: string;
	status: string;
	isError: boolean;
	errorText: string;
	outputText: string;
	ts: string;
}

export interface DiscoveredFile {
	sourceKey: string;
	harness: RecallHarness;
	path: string;
	mtimeMs: number;
	sizeBytes: number;
}

export interface SourceUnit {
	sourceKey: string;
	harness: RecallHarness;
	path: string;
	mtimeMs: number;
	sizeBytes: number;
	meta?: Record<string, unknown>;
}

export interface HarnessLogParser {
	name: string;
	discover(homeDir: string, opts?: ProjectDerivationOptions): SourceUnit[];
	parseUnit(
		unit: SourceUnit,
		existingUpdatedMap: Map<string, string>,
		parseOpts?: ProjectDerivationOptions,
	): { sessions: ParsedSession[]; skippedSessions: number };
	/**
	 * Read only what was appended since `tail`; `messages` and `toolCalls` then hold just the new ones.
	 * Null when the part already read has changed and the unit must be parsed from the start.
	 */
	/** Whether the transcript holds messages the user took back. Absent when the format does not tell. */
	hasWithdrawn?(unit: SourceUnit): boolean;
	resumeUnit?(unit: SourceUnit, tail: TranscriptTail, parseOpts?: ProjectDerivationOptions): ParsedSession | null;
}
