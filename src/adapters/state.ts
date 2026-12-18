import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface CustomMcpRecord {
	path: string;
	rootKey: string;
	mode: "mcp" | "mcp-compact";
	includeType?: boolean;
	installedAt: string;
}

export interface AdapterStateFile {
	cliSkillEnabled?: boolean;
	customMcp: CustomMcpRecord[];
}

export interface AdapterStateReadResult {
	state: AdapterStateFile;
	exists: boolean;
	reliable: boolean;
}

function normalizeCustomMcpRecord(value: unknown): CustomMcpRecord | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const rec = value as Record<string, unknown>;
	const path = typeof rec.path === "string" ? rec.path.trim() : "";
	const rootKey = typeof rec.rootKey === "string" && rec.rootKey.trim() ? rec.rootKey.trim() : "mcpServers";
	const mode = rec.mode === "mcp" || rec.mode === "mcp-compact" ? rec.mode : null;
	const installedAt = typeof rec.installedAt === "string" ? rec.installedAt : "";
	if (!path || !mode) return null;
	return {
		path,
		rootKey,
		mode,
		...(rec.includeType === true ? { includeType: true } : rec.includeType === false ? { includeType: false } : {}),
		installedAt,
	};
}

export function adapterStatePath(clueHome: string): string {
	return join(clueHome, ".adapters.json");
}

export function defaultAdapterState(): AdapterStateFile {
	return { customMcp: [] };
}

export function inspectAdapterState(clueHome: string): AdapterStateReadResult {
	const file = adapterStatePath(clueHome);
	if (!existsSync(file)) return { state: defaultAdapterState(), exists: false, reliable: true };
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			return { state: defaultAdapterState(), exists: true, reliable: false };
		}
		const raw = parsed as Record<string, unknown>;
		const customMcp: CustomMcpRecord[] = [];
		const seen = new Set<string>();
		if (Array.isArray(raw.customMcp)) {
			for (const item of raw.customMcp) {
				const rec = normalizeCustomMcpRecord(item);
				if (!rec || seen.has(rec.path)) continue;
				seen.add(rec.path);
				customMcp.push(rec);
			}
		}
		const state: AdapterStateFile = {
			customMcp,
			...(typeof raw.cliSkillEnabled === "boolean" ? { cliSkillEnabled: raw.cliSkillEnabled } : {}),
		};
		return { state, exists: true, reliable: true };
	} catch {
		return { state: defaultAdapterState(), exists: true, reliable: false };
	}
}

export function readAdapterState(clueHome: string): AdapterStateFile {
	return inspectAdapterState(clueHome).state;
}

export function writeAdapterState(clueHome: string, state: AdapterStateFile): void {
	const file = adapterStatePath(clueHome);
	mkdirSync(clueHome, { recursive: true });
	const serialized = JSON.stringify(
		{
			...(typeof state.cliSkillEnabled === "boolean" ? { cliSkillEnabled: state.cliSkillEnabled } : {}),
			customMcp: state.customMcp,
		},
		null,
		2,
	);
	writeFileSync(file, `${serialized}\n`, "utf8");
}
