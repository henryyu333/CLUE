import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { BundledRecallSession } from "../recall/bundle-io.ts";
import { atomicWriteFileSync } from "./lock.ts";

/**
 * Local (gitignored) rollback manifest written by `unpackMemoryBundle` so `clue undo`
 * can perform Scheme-B full-bundle rollback across memories, briefs, config, and recall.db
 * without clobbering unrelated writes made in other sessions.
 */
export interface UnpackManifest {
	schemaVersion: 1;
	commitSha: string;
	createdAt: string;
	addedMemoryIds: number[];
	touchedBriefScopes: string[];
	configChanged: boolean;
	configExistedBefore: boolean;
	previousConfigRaw?: string;
	addedRecallSessionIds: string[];
	replacedRecallSessions: BundledRecallSession[];
}

export function getUnpackManifestsDir(memDir: string): string {
	return join(memDir, ".unpack-manifests");
}

export function writeUnpackManifest(memDir: string, manifest: UnpackManifest): string {
	const dir = getUnpackManifestsDir(memDir);
	mkdirSync(dir, { recursive: true });
	const cleanSha = manifest.commitSha.trim().toLowerCase();
	const file = join(dir, `${cleanSha}.json`);
	atomicWriteFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
	return file;
}

export function findUnpackManifest(memDir: string, commitSha: string): { path: string; manifest: UnpackManifest } | null {
	const dir = getUnpackManifestsDir(memDir);
	if (!existsSync(dir)) return null;
	const target = commitSha.trim().toLowerCase();
	if (!target) return null;

	const direct = join(dir, `${target}.json`);
	if (existsSync(direct)) {
		try {
			return { path: direct, manifest: JSON.parse(readFileSync(direct, "utf8")) as UnpackManifest };
		} catch {
			return null;
		}
	}

	// Prefix fallback (short SHA vs full SHA)
	try {
		for (const name of readdirSync(dir)) {
			if (!name.endsWith(".json")) continue;
			const stem = name.slice(0, -5).toLowerCase();
			if (stem.startsWith(target) || target.startsWith(stem)) {
				const full = join(dir, name);
				return { path: full, manifest: JSON.parse(readFileSync(full, "utf8")) as UnpackManifest };
			}
		}
	} catch {
		return null;
	}
	return null;
}

export function removeUnpackManifest(manifestPath: string): void {
	try {
		if (existsSync(manifestPath)) rmSync(manifestPath, { force: true });
	} catch {
		// Best-effort cleanup
	}
}
