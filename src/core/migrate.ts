import { openSqlite } from "./sqlite.ts";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { DEFAULT_LIMITS, type CluePaths } from "./config.ts";
import { commitMemoryGit } from "./git.ts";
import { t } from "./i18n.ts";
import { setFileWritable, withMemoryLock } from "./lock.ts";
import { writeMemories, type Memory, type MemoryKind } from "./memory.ts";
import { cleanLine, completeTitle, normalizeScope, normalizeTags } from "./text.ts";
import { writeBriefStore, type BriefStore } from "./brief.ts";
import { mergeLegacyHits, readHitStats, type HitStat } from "./stats.ts";

const TITLE_CHARS = DEFAULT_LIMITS.titleChars;

/**
 * Derive a clean short title from a free-form bullet or sentence.
 * Prefers the clause before `：` / `:` when it looks like a natural topic prefix.
 */
function deriveShortTitle(raw: string): string {
	const flat = cleanLine(raw).replace(/^\[pin\]\s*/i, "");
	if (!flat) return t("未命名记忆", "Untitled memory");
	// Split on Chinese fullwidth colon `：` or ASCII colon followed by space `: ` (never inside `$VAR:r` or URLs).
	const colonMatch = flat.match(/^([^：。.；;]{2,22})(?:：|:\s+)/);
	if (colonMatch) {
		const head = colonMatch[1]!.trim();
		const chars = [...head];
		if (chars.length >= 2 && !/[$/\\]/.test(head)) return head;
	}
	const title = completeTitle(flat, TITLE_CHARS);
	return title ?? `${[...flat].slice(0, TITLE_CHARS - 1).join("")}…`;
}

function parseLegacyMarkdown(raw: string): Array<{ heading: string; entry: string; pinned: boolean }> {
	const out: Array<{ heading: string; entry: string; pinned: boolean }> = [];
	let current = "";
	for (const line of raw.split(/\r?\n/)) {
		const h = line.match(/^#{1,2}\s+(.+?)\s*$/);
		if (h) {
			current = h[1]!.trim();
			continue;
		}
		const b = line.match(/^\s*-\s+(.+?)\s*$/);
		if (b) {
			const text = b[1]!.trim();
			const pinned = /^\[pin\]\s*/i.test(text);
			out.push({ heading: current, entry: text.replace(/^\[pin\]\s*/i, "").trim(), pinned });
		}
	}
	return out;
}

function readJsonlRaw(filePath: string): Record<string, unknown>[] {
	if (!existsSync(filePath)) return [];
	const rows: Record<string, unknown>[] = [];
	for (const line of readFileSync(filePath, "utf8").split("\n")) {
		if (!line.trim()) continue;
		try {
			rows.push(JSON.parse(line) as Record<string, unknown>);
		} catch {
			// skip corrupt line
		}
	}
	return rows;
}

function readLegacySqliteRows(dbPath: string): {
	pitfalls: Record<string, unknown>[];
	decisions: Record<string, unknown>[];
	hits: Record<string, HitStat>;
} {
	const pitfalls: Record<string, unknown>[] = [];
	const decisions: Record<string, unknown>[] = [];
	const hits: Record<string, HitStat> = {};
	if (!existsSync(dbPath)) return { pitfalls, decisions, hits };
	const db = openSqlite(dbPath, { readonly: true });
	try {
		for (const [kind, table, bucket] of [
			["pitfall", "pitfalls", pitfalls],
			["decision", "decisions", decisions],
		] as const) {
			const exists = db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
			if (!exists) continue;
			const rows = db.query(`SELECT * FROM ${table} ORDER BY id`).all() as Record<string, unknown>[];
			for (const r of rows) {
				bucket.push(r);
				const count = Number(r.hit_count ?? 0);
				if (count > 0) hits[`${kind}:${r.id}`] = { count, lastAt: String(r.last_hit_at ?? "") };
			}
		}
	} finally {
		db.close();
	}
	return { pitfalls, decisions, hits };
}

export interface MigrationReport {
	migrated: boolean;
	memoriesCreated: number;
	briefsCreated: number;
	draftsBackedUp: boolean;
	commit: string | null;
}

/**
 * Lossless one-time migration from v0.5–v0.8 multi-file layout (`PROFILE.md`, `PROJECTS.md`,
 * `INTENTS.json`, `pitfalls.jsonl`, `decisions.jsonl`, `notes.jsonl`, `pitfalls.db`) into the
 * unified v0.9 layout (`memories.jsonl` + `briefs.json`).
 *
 * All previous files remain preserved in Git history; any pending `drafts.jsonl` is preserved
 * as an untracked `drafts.v08.bak.jsonl` backup so nothing is silently discarded.
 */
export function migrateToUnifiedStore(paths: CluePaths, readOnly: boolean): MigrationReport {
	return withMemoryLock(paths.lockPath, () => {
		if (existsSync(paths.memoriesPath)) {
			return { migrated: false, memoriesCreated: 0, briefsCreated: 0, draftsBackedUp: false, commit: null };
		}

		const l = paths.legacy;
		const sqliteData = readLegacySqliteRows(l.dbPath);
		const oldStats = { ...sqliteData.hits, ...readHitStats(paths) };
		const remappedHits: Record<string, HitStat> = {};

		const now = new Date().toISOString();
		const memories: Memory[] = [];
		let nextId = 1;

		const pushMemory = (item: {
			scope: string;
			kind: MemoryKind;
			title: string;
			body: string;
			tags?: string[];
			pinned?: boolean;
			status?: "active" | "archived";
			source?: string;
			createdAt?: string;
			updatedAt?: string;
			oldHitKey?: string;
		}) => {
			const title = cleanLine(item.title);
			const body = cleanLine(item.body);
			if (!title && !body) return;
			const id = nextId++;
			memories.push({
				id,
				scope: normalizeScope(item.scope, "global"),
				kind: item.kind,
				title: title || deriveShortTitle(body),
				body: body || title,
				tags: normalizeTags(item.tags ?? []),
				pinned: item.pinned === true,
				status: item.status === "archived" ? "archived" : "active",
				source: cleanLine(item.source ?? ""),
				created_at: item.createdAt || now,
				updated_at: item.updatedAt || item.createdAt || now,
			});
			if (item.oldHitKey && oldStats[item.oldHitKey]) {
				remappedHits[`mem:${id}`] = oldStats[item.oldHitKey]!;
			}
		};

		// 1. PROFILE.md -> pinned global preferences
		if (existsSync(l.profilePath)) {
			for (const b of parseLegacyMarkdown(readFileSync(l.profilePath, "utf8"))) {
				pushMemory({
					scope: "global",
					kind: "preference",
					title: deriveShortTitle(b.entry),
					body: b.entry,
					tags: b.heading ? [b.heading] : [],
					pinned: true,
					source: "migrated:PROFILE.md",
				});
			}
		}

		// 2. PROJECTS.md -> global engineering habits (pinned preference) + per-project anchor (pinned decision)
		if (existsSync(l.projectsPath)) {
			for (const b of parseLegacyMarkdown(readFileSync(l.projectsPath, "utf8"))) {
				const projMatch = b.heading.match(/^project:\s*(.+)$/i);
				if (projMatch) {
					const proj = normalizeScope(projMatch[1], "global");
					pushMemory({
						scope: proj,
						kind: "decision",
						title: deriveShortTitle(b.entry),
						body: b.entry,
						tags: [t("项目定位", "project positioning")],
						pinned: true,
						source: "migrated:PROJECTS.md",
					});
				} else {
					pushMemory({
						scope: "global",
						kind: "preference",
						title: deriveShortTitle(b.entry),
						body: b.entry,
						tags: b.heading ? [b.heading] : [t("工程习惯", "engineering habits")],
						pinned: true,
						source: "migrated:PROJECTS.md",
					});
				}
			}
		}

		// 3. pitfalls.jsonl (fallback to legacy pitfalls.db)
		const rawPitfalls = existsSync(l.pitfallsPath) ? readJsonlRaw(l.pitfallsPath) : sqliteData.pitfalls;
		for (const r of rawPitfalls) {
			const symptom = cleanLine(String(r.symptom ?? ""));
			const rootCause = cleanLine(String(r.root_cause ?? ""));
			const fix = cleanLine(String(r.historical_fix ?? ""));
			const hint = cleanLine(String(r.rethink_hint ?? ""));
			const bodyParts = [
				rootCause || symptom,
				symptom && rootCause && symptom !== rootCause ? t(`现象：${symptom}`, `Symptom: ${symptom}`) : "",
				fix ? t(`解法：${fix}`, `Fix: ${fix}`) : "",
				hint && hint !== fix ? t(`提示：${hint}`, `Hint: ${hint}`) : "",
			].filter(Boolean);
			pushMemory({
				scope: String(r.project ?? "global"),
				kind: "pitfall",
				title: deriveShortTitle(rootCause || symptom),
				body: bodyParts.join(t("；", "; ")),
				tags: normalizeTags(typeof r.tags === "string" ? r.tags : []),
				pinned: r.pinned === true,
				status: r.status === "active" || !r.status ? "active" : "archived",
				source: String(r.evidence ?? ""),
				createdAt: String(r.created_at ?? ""),
				updatedAt: String(r.updated_at ?? ""),
				oldHitKey: r.id !== undefined ? `pitfall:${r.id}` : undefined,
			});
		}

		// 4. decisions.jsonl (fallback to legacy pitfalls.db)
		const rawDecisions = existsSync(l.decisionsPath) ? readJsonlRaw(l.decisionsPath) : sqliteData.decisions;
		for (const r of rawDecisions) {
			const topic = cleanLine(String(r.topic ?? ""));
			const decision = cleanLine(String(r.decision ?? ""));
			const rationale = cleanLine(String(r.rationale ?? ""));
			const revisit = cleanLine(String(r.revisit_when ?? ""));
			const bodyParts = [
				decision,
				rationale ? t(`原因：${rationale}`, `Reason: ${rationale}`) : "",
				revisit ? t(`推翻条件：${revisit}`, `Revisit when: ${revisit}`) : "",
			].filter(Boolean);
			const readableTopic = topic && !/^[a-z0-9_-]+$/i.test(topic) ? topic : "";
			pushMemory({
				scope: String(r.project ?? "global"),
				kind: "decision",
				title: readableTopic ? deriveShortTitle(readableTopic) : deriveShortTitle(decision),
				body: bodyParts.join(t("；", "; ")),
				tags: normalizeTags(typeof r.tags === "string" ? r.tags : []),
				pinned: r.pinned === true,
				status: r.status === "active" || !r.status ? "active" : "archived",
				source: String(r.evidence ?? ""),
				createdAt: String(r.created_at ?? ""),
				updatedAt: String(r.updated_at ?? ""),
				oldHitKey: r.id !== undefined ? `decision:${r.id}` : undefined,
			});
		}

		// 5. notes.jsonl
		for (const r of readJsonlRaw(l.notesPath)) {
			const content = cleanLine(String(r.content ?? ""));
			const scope = normalizeScope(String(r.project ?? "global"), "global");
			pushMemory({
				scope,
				kind: scope === "global" ? "preference" : "decision",
				title: deriveShortTitle(content),
				body: content,
				tags: normalizeTags(typeof r.tags === "string" ? r.tags : []),
				pinned: r.pinned === true,
				status: r.status === "active" || !r.status ? "active" : "archived",
				source: String(r.evidence ?? ""),
				createdAt: String(r.created_at ?? ""),
				updatedAt: String(r.updated_at ?? ""),
				oldHitKey: r.id !== undefined ? `note:${r.id}` : undefined,
			});
		}

		// 6. INTENTS.json -> slim 2-slot briefs.json (goal + checkpoint)
		const briefs: BriefStore = {};
		if (existsSync(l.intentsPath)) {
			try {
				const raw = JSON.parse(readFileSync(l.intentsPath, "utf8")) as Record<string, Record<string, unknown>>;
				if (raw && typeof raw === "object") {
					for (const [k, card] of Object.entries(raw)) {
						if (!card || typeof card !== "object") continue;
						const proj = normalizeScope(String(card.project ?? k), "");
						if (!proj || proj === "global") continue;
						const goal = cleanLine(String(card.goal ?? ""));
						const checkpoint = cleanLine(String(card.checkpoint ?? ""));
						if (!goal && !checkpoint) continue;
						briefs[proj] = {
							project: proj,
							goal,
							checkpoint,
							updated_at: typeof card.updatedAt === "string" ? card.updatedAt : now,
						};
					}
				}
			} catch {
				// skip malformed legacy intent file
			}
		}

		// Write unified files & remapped telemetry
		writeMemories(paths, memories, readOnly);
		writeBriefStore(paths, briefs, readOnly);
		if (Object.keys(remappedHits).length > 0) mergeLegacyHits(paths, remappedHits);

		// Preserve pending drafts out-of-git if present
		let draftsBackedUp = false;
		if (existsSync(l.draftsPath)) {
			const content = readFileSync(l.draftsPath, "utf8").trim();
			if (content) {
				copyFileSync(l.draftsPath, `${paths.home}/drafts.v08.bak.jsonl`);
				draftsBackedUp = true;
			}
			rmSync(l.draftsPath, { force: true });
		}
		if (existsSync(l.dismissedPath)) rmSync(l.dismissedPath, { force: true });

		// Remove superseded legacy truth files (git commit preserves full pre-migration snapshot)
		const legacyFilesToRemove = [
			l.profilePath,
			l.projectsPath,
			l.intentsPath,
			l.pitfallsPath,
			l.decisionsPath,
			l.notesPath,
			l.dbPath,
			`${l.dbPath}-wal`,
			`${l.dbPath}-shm`,
		];
		for (const f of legacyFilesToRemove) {
			if (existsSync(f)) {
				setFileWritable(f);
				rmSync(f, { force: true });
			}
		}
		try {
			execFileSync("git", ["-C", paths.home, "rm", "--cached", "--quiet", "--ignore-unmatch", "pitfalls.db"], {
				stdio: "ignore",
			});
		} catch {
			// not a git repo yet
		}

		const sha = commitMemoryGit(
			paths.home,
			"chore: migrate v0.8 multi-file layout to unified v0.9 model",
			[
				`migrated ${memories.length} memories -> memories.jsonl`,
				`migrated ${Object.keys(briefs).length} project briefs -> briefs.json`,
			],
			{ "Clue-Harness": "migrate" },
		);

		return {
			migrated: true,
			memoriesCreated: memories.length,
			briefsCreated: Object.keys(briefs).length,
			draftsBackedUp,
			commit: sha,
		};
	});
}
