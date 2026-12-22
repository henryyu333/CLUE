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
}
