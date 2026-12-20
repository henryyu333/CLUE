import type { CustomRecallSource } from "../../core/config.ts";
import { agyParser } from "./agy.ts";
import { clineParser, rooParser } from "./cline-roo.ts";
import { getCustomParsers } from "./custom.ts";
import { cursorParser } from "./cursor.ts";
import { geminiParser } from "./gemini-cli.ts";
import { gooseParser } from "./goose.ts";
import { hermesParser } from "./hermes.ts";
import { legacyFileParsers } from "./legacy-files.ts";
import { opencodeParser } from "./opencode.ts";
import type { HarnessLogParser } from "./types.ts";
import { zedParser } from "./zed.ts";

export const BUILTIN_RECALL_PARSERS: readonly HarnessLogParser[] = [
	agyParser,
	...legacyFileParsers,
	opencodeParser,
	hermesParser,
	zedParser,
	gooseParser,
	geminiParser,
	clineParser,
	rooParser,
	cursorParser,
];

export function getRecallParsers(customSources?: readonly CustomRecallSource[]): HarnessLogParser[] {
	return [...BUILTIN_RECALL_PARSERS, ...getCustomParsers(customSources)];
}
