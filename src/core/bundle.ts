import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import {
	exportBundledSessions,
	importBundledSessions,
	rollbackBundledSessions,
	type BundledRecallSession,
} from "../recall/store.ts";
import { readBriefStore, writeBriefStore, type BriefStore } from "./brief.ts";
import { isWorkerRole, type ClueConfig, type CluePaths, type InvokerInfo } from "./config.ts";
import { commitMemoryGitStrict, detectUnauthorizedChanges, getHeadSha, gitExec, resetMemoryGitIndex } from "./git.ts";
import { plural, t } from "./i18n.ts";
import { atomicWriteFileSync, withMemoryLock } from "./lock.ts";
import {
	inspectMemoriesFile,
	normalizeMemory,
	writeMemories,
	type Memory,
} from "./memory.ts";
import { textSimilarity } from "./text.ts";
import { redactSecrets, scanMemoryContent } from "./security.ts";
import { writeUnpackManifest } from "./unpack-manifest.ts";

export interface ClueMigrationBundle {
	format: "clue-migration-bundle";
	packVersion: 1;
	schemaVersion: 2;
	createdAt: string;
	includeAllRecall: boolean;
	memories: Memory[];
	briefs: BriefStore;
	config?: Record<string, unknown> | null;
	sessions: BundledRecallSession[];
}

export interface PackBundleResult {
	ok: boolean;
	message: string;
	outputPath?: string;
	bytes?: number;
	memoryCount: number;
	briefCount: number;
	sessionCount: number;
	messageCount: number;
}

export interface UnpackBundleResult {
	ok: boolean;
	message: string;
	dryRun: boolean;
	addedMemories: number;
	skippedMemories: number;
	blockedMemories: number;
	mergedBriefs: number;
	importedSessions: number;
	skippedSessions: number;
	importedMessages: number;
	configImported: boolean;
	commit?: string | null;
}

const KNOWN_HARNESS_PREFIX_RE = /^(?:agy|claude|codex|omp|pi|opencode|hermes|zed|goose|gemini|cline|roo|cursor|windsurf|qwen|vscode|claude-desktop|custom):[^\s#]+/i;

/**
 * Extract session ID prefixes referenced by memory `evidence` or `source` fields
 * (e.g. `agy:abc12345#14` -> `agy:abc12345`) so migration packs keep evidence links alive
 * without bundling unrelated casual chat history.
 */
export function extractReferencedSessionPrefixes(memories: readonly Memory[]): string[] {
	const prefixes = new Set<string>();
	for (const m of memories) {
		for (const field of [m.evidence, m.source]) {
			if (!field) continue;
			for (const token of field.split(/[\s,，;；()\[\]]+/)) {
				const clean = token.trim();
				if (!clean) continue;
				const match = clean.match(KNOWN_HARNESS_PREFIX_RE);
				if (match) {
					prefixes.add(match[0]);
				} else if (m.evidence && clean === m.evidence.trim()) {
					const base = clean.split("#")[0]?.trim() ?? "";
					if (base.length >= 6 && !base.includes("/") && !base.includes("\\")) {
						prefixes.add(base);
					}
				}
			}
		}
	}
	return [...prefixes];
}

function scrubMemoryForExport(m: Memory): Memory {
	const scrubbed: Memory = {
		...m,
		title: redactSecrets(m.title),
		body: redactSecrets(m.body),
		tags: m.tags.map(redactSecrets),
		source: redactSecrets(m.source),
	};
	if (m.boundary) scrubbed.boundary = redactSecrets(m.boundary);
	if (m.paths) scrubbed.paths = m.paths.map(redactSecrets);
	if (m.evidence) scrubbed.evidence = redactSecrets(m.evidence);
	if (m.aliases) scrubbed.aliases = m.aliases.map(redactSecrets);
	return scrubbed;
}

function scrubBriefsForExport(store: BriefStore): BriefStore {
	const out: BriefStore = {};
	for (const key of Object.keys(store).sort()) {
		const b = store[key]!;
		out[key] = {
			...b,
			goal: redactSecrets(b.goal),
			checkpoint: redactSecrets(b.checkpoint),
		};
	}
	return out;
}

export function packMemoryBundle(
	config: ClueConfig,
	paths: CluePaths,
	opts: { outputPath?: string; includeAllRecall?: boolean; includeConfig?: boolean; cwd?: string } = {},
): PackBundleResult {
	const inspected = inspectMemoriesFile(paths);
	if (inspected.corruptLines.length > 0) {
		return {
			ok: false,
			message: t(
				`memories.jsonl 第 ${inspected.corruptLines.join(", ")} 行损坏，已中止打包；请先运行 \`clue doctor\` 或 \`clue restore\`。`,
				`memories.jsonl has corrupt content on line ${inspected.corruptLines.join(", ")}; packing stopped. Run \`clue doctor\` or \`clue restore\` first.`,
			),
			memoryCount: 0,
			briefCount: 0,
			sessionCount: 0,
			messageCount: 0,
		};
	}

	const memories = inspected.rows.map(scrubMemoryForExport);
	const briefs = scrubBriefsForExport(readBriefStore(paths.briefsPath));
	const includeAllRecall = opts.includeAllRecall === true;
	const refPrefixes = extractReferencedSessionPrefixes(memories);
	const sessions = exportBundledSessions(paths.recallDbPath, {
		idPrefixes: refPrefixes,
		includeAll: includeAllRecall,
	});

	let rawConfig: Record<string, unknown> | null = null;
	const cfgPath = join(paths.home, "clue.config.json");
	if (opts.includeConfig !== false && existsSync(cfgPath)) {
		try {
			const parsed = JSON.parse(readFileSync(cfgPath, "utf8")) as unknown;
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				rawConfig = JSON.parse(redactSecrets(JSON.stringify(parsed))) as Record<string, unknown>;
			}
		} catch {
			rawConfig = null;
		}
	}

	const bundle: ClueMigrationBundle = {
		format: "clue-migration-bundle",
		packVersion: 1,
		schemaVersion: 2,
		createdAt: new Date().toISOString(),
		includeAllRecall,
		memories,
		briefs,
		...(rawConfig ? { config: rawConfig } : {}),
		sessions,
	};

	const stamp = new Date().toISOString().slice(0, 10);
	const requested = opts.outputPath?.trim();
	let outputPath = resolve(requested || join(opts.cwd ?? process.cwd(), `clue-backup-${stamp}.cluepack.gz`));
	if (requested && existsSync(outputPath)) {
		return {
			ok: false,
			message: t(
				`目标文件已存在，没有覆盖：${outputPath}；请换一个文件名。`,
				`Target file already exists and was not overwritten: ${outputPath}; choose another filename.`,
			),
			memoryCount: 0,
			briefCount: 0,
			sessionCount: 0,
			messageCount: 0,
		};
	}
	for (let n = 2; existsSync(outputPath); n++) {
		outputPath = resolve(opts.cwd ?? process.cwd(), `clue-backup-${stamp}-${n}.cluepack.gz`);
	}
	mkdirSync(dirname(outputPath), { recursive: true });

	const isPlainJson = outputPath.toLowerCase().endsWith(".json");
	const payload = isPlainJson ? `${JSON.stringify(bundle, null, 2)}\n` : JSON.stringify(bundle);
	if (isPlainJson) {
		writeFileSync(outputPath, payload, { encoding: "utf8", flag: "wx" });
	} else {
		writeFileSync(outputPath, gzipSync(Buffer.from(payload, "utf8"), { level: 9 }), { flag: "wx" });
	}

	const bytes = statSync(outputPath).size;
	const messageCount = sessions.reduce((sum, s) => sum + s.messages.length, 0);
	const kb = (bytes / 1024).toFixed(1);
	const recallNote = includeAllRecall
		? t(
				`含全部 ${sessions.length} 场对话，以及文件修改、报错和提交记录`,
				`includes all ${sessions.length} conversations with their file changes, errors and commit records`,
			)
		: sessions.length > 0
			? t(
					`含 ${sessions.length} 场被记忆引用的关键原话（已跳过无关杂聊）`,
					`includes ${sessions.length} key ${plural(sessions.length, "conversation", "conversations")} referenced by memories (unrelated chats skipped)`,
				)
			: t("无被引用的历史原话（已跳过无关杂聊）", "no referenced conversations (unrelated chats skipped)");

	const briefCount = Object.keys(briefs).length;
	return {
		ok: true,
		outputPath,
		bytes,
		memoryCount: memories.length,
		briefCount,
		sessionCount: sessions.length,
		messageCount,
		message: t(
			`已打包记忆迁移包 -> ${outputPath}（${kb} KB；${memories.length} 条记忆、${briefCount} 张项目现状卡，${recallNote}）。`,
			`Packed memory bundle -> ${outputPath} (${kb} KB; ${memories.length} ${plural(memories.length, "memory", "memories")}, ${briefCount} project ${plural(briefCount, "brief", "briefs")}, ${recallNote}).`,
		),
	};
}

function readMigrationBundle(bundlePath: string): { ok: true; bundle: ClueMigrationBundle } | { ok: false; message: string } {
	const absPath = resolve(bundlePath);
	if (!existsSync(absPath)) {
		return { ok: false, message: t(`未找到迁移包文件：${absPath}`, `Bundle file not found: ${absPath}`) };
	}
	let rawText: string;
	try {
		const buf = readFileSync(absPath);
		const isGzip = buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
		rawText = (isGzip ? gunzipSync(buf) : buf).toString("utf8");
	} catch (err) {
		return {
			ok: false,
			message: t(
				`读取或解压迁移包失败：${err instanceof Error ? err.message : String(err)}`,
				`Could not read or decompress the bundle: ${err instanceof Error ? err.message : String(err)}`,
			),
		};
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(rawText);
	} catch (err) {
		return {
			ok: false,
			message: t(
				`迁移包 JSON 解析失败：${err instanceof Error ? err.message : String(err)}`,
				`Could not parse bundle JSON: ${err instanceof Error ? err.message : String(err)}`,
			),
		};
	}

	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return { ok: false, message: t("迁移包格式无效。", "Invalid bundle format.") };
	}
	const obj = parsed as Partial<ClueMigrationBundle>;
	if (obj.format !== "clue-migration-bundle" || !Array.isArray(obj.memories)) {
		return {
			ok: false,
			message: t(
				"这不是有效的 clue 迁移包（缺少 format=clue-migration-bundle 或 memories）。",
				"This is not a valid clue bundle (missing format=clue-migration-bundle or memories).",
			),
		};
	}
	return {
		ok: true,
		bundle: {
			format: "clue-migration-bundle",
			packVersion: 1,
			schemaVersion: 2,
			createdAt: String(obj.createdAt ?? ""),
			includeAllRecall: obj.includeAllRecall === true,
			memories: obj.memories.map(m => normalizeMemory(m as unknown as Record<string, unknown>)),
			briefs: obj.briefs && typeof obj.briefs === "object" && !Array.isArray(obj.briefs) ? obj.briefs : {},
			config: obj.config && typeof obj.config === "object" && !Array.isArray(obj.config) ? obj.config : null,
			sessions: Array.isArray(obj.sessions) ? obj.sessions : [],
		},
	};
}

function isSafeMemoryRow(m: Memory): boolean {
	for (const val of [m.title, m.body, m.boundary, m.tags.join(" "), (m.paths ?? []).join(" "), (m.aliases ?? []).join(" "), m.source, m.evidence]) {
		if (val && !scanMemoryContent(val).ok) return false;
	}
	return Boolean(m.title && m.body);
}

export function unpackMemoryBundle(
	config: ClueConfig,
	paths: CluePaths,
	bundlePath: string,
	ctx: { invoker: InvokerInfo; dryRun?: boolean; importConfig?: boolean },
): UnpackBundleResult {
	const empty: UnpackBundleResult = {
		ok: false,
		message: "",
		dryRun: ctx.dryRun === true,
		addedMemories: 0,
		skippedMemories: 0,
		blockedMemories: 0,
		mergedBriefs: 0,
		importedSessions: 0,
		skippedSessions: 0,
		importedMessages: 0,
		configImported: false,
	};
	if (isWorkerRole()) {
		return {
			...empty,
			message: t(
				"当前是只读执行窗格（CLUE_ROLE=worker），不能导入记忆包。",
				"Read-only worker (CLUE_ROLE=worker) cannot import memory bundles.",
			),
		};
	}

	const loaded = readMigrationBundle(bundlePath);
	if (!loaded.ok) return { ...empty, message: loaded.message };
	const bundle = loaded.bundle;

	return withMemoryLock(paths.lockPath, () => {
		const tampering = detectUnauthorizedChanges(paths.home);
		if (tampering.dirty) {
			return {
				...empty,
				message: t(
					`记忆文件有绕过 clue 的改动（${tampering.files.join(", ")}），请先 \`clue restore\` 或 \`clue accept\` 再导入。`,
					`Memory files have changes made outside clue (${tampering.files.join(", ")}); run \`clue restore\` or \`clue accept\` before importing.`,
				),
			};
		}

		const inspected = inspectMemoriesFile(paths);
		if (inspected.corruptLines.length > 0) {
			return {
				...empty,
				message: t(
					`memories.jsonl 第 ${inspected.corruptLines.join(", ")} 行损坏，已拒绝导入；请先运行 \`clue restore\`。`,
					`memories.jsonl has corrupt content on line ${inspected.corruptLines.join(", ")}; import refused. Run \`clue restore\` first.`,
				),
			};
		}

		const existingRows = inspected.rows;
		const existingBriefs = readBriefStore(paths.briefsPath);
		const targetWasEmpty = existingRows.length === 0;

		let nextId = existingRows.reduce((max, r) => Math.max(max, r.id), 0) + 1;
		const usedIds = new Set<number>(existingRows.map(r => r.id));
		const idMap = new Map<number, number>();
		const toAdd: Memory[] = [];
		let skippedMemories = 0;
		let blockedMemories = 0;

		for (const incoming of bundle.memories) {
			if (!isSafeMemoryRow(incoming)) {
				blockedMemories++;
				continue;
			}
			const duplicate =
				existingRows.find(
					r =>
						r.scope === incoming.scope &&
						(r.title.toLowerCase() === incoming.title.toLowerCase() ||
							textSimilarity(`${r.title} ${r.body}`, `${incoming.title} ${incoming.body}`) >= 0.85),
				) ??
				toAdd.find(
					r =>
						r.scope === incoming.scope &&
						(r.title.toLowerCase() === incoming.title.toLowerCase() ||
							textSimilarity(`${r.title} ${r.body}`, `${incoming.title} ${incoming.body}`) >= 0.85),
				);
			if (duplicate) {
				idMap.set(incoming.id, duplicate.id);
				skippedMemories++;
				continue;
			}
			let assignedId: number;
			if (targetWasEmpty && Number.isInteger(incoming.id) && incoming.id > 0 && !usedIds.has(incoming.id)) {
				assignedId = incoming.id;
			} else {
				while (usedIds.has(nextId)) nextId++;
				assignedId = nextId++;
			}
			usedIds.add(assignedId);
			idMap.set(incoming.id, assignedId);
			toAdd.push({ ...incoming, id: assignedId });
		}

		// Remap superseded_by links cleanly when IDs shifted during merge
		const remappedAdd = toAdd.map(m => {
			if (!m.superseded_by) return m;
			const mapped = idMap.get(m.superseded_by);
			if (mapped && mapped !== m.id) return { ...m, superseded_by: mapped };
			const clone = { ...m };
			delete clone.superseded_by;
			return clone;
		});

		const nextBriefs: BriefStore = { ...existingBriefs };
		const touchedBriefScopes: string[] = [];
		let mergedBriefs = 0;
		for (const [proj, incomingBrief] of Object.entries(bundle.briefs)) {
			if (!incomingBrief || (!incomingBrief.goal && !incomingBrief.checkpoint)) continue;
			if (!scanMemoryContent(incomingBrief.goal).ok || !scanMemoryContent(incomingBrief.checkpoint).ok) continue;
			const prev = existingBriefs[proj];
			if (!prev || incomingBrief.updated_at > prev.updated_at) {
				nextBriefs[proj] = incomingBrief;
				touchedBriefScopes.push(proj);
				mergedBriefs++;
			}
		}

		const cfgPath = join(paths.home, "clue.config.json");
		const shouldImportConfig = Boolean(bundle.config) && (ctx.importConfig === true || !existsSync(cfgPath));

		if (ctx.dryRun) {
			return {
				ok: true,
				dryRun: true,
				addedMemories: remappedAdd.length,
				skippedMemories,
				blockedMemories,
				mergedBriefs,
				importedSessions: bundle.sessions.length,
				skippedSessions: 0,
				importedMessages: bundle.sessions.reduce((sum, s) => sum + s.messages.length, 0),
				configImported: shouldImportConfig,
				message: t(
					`[试运行] 预计导入 ${remappedAdd.length} 条记忆（跳过重复 ${skippedMemories} 条${blockedMemories > 0 ? `、安检拦截 ${blockedMemories} 条` : ""}）、合并 ${mergedBriefs} 张项目现状卡、导入 ${bundle.sessions.length} 场关键原话${shouldImportConfig ? "，并还原个人配置" : ""}。`,
					`[Dry run] Would import ${remappedAdd.length} ${plural(remappedAdd.length, "memory", "memories")} (${skippedMemories} duplicates skipped${blockedMemories > 0 ? `, ${blockedMemories} blocked by the safety check` : ""}), merge ${mergedBriefs} project ${plural(mergedBriefs, "brief", "briefs")}, import ${bundle.sessions.length} key ${plural(bundle.sessions.length, "conversation", "conversations")}${shouldImportConfig ? ", and restore personal config" : ""}.`,
				),
			};
		}

		const prevMemRaw = existsSync(paths.memoriesPath) ? readFileSync(paths.memoriesPath, "utf8") : "";
		const prevBriefRaw = existsSync(paths.briefsPath) ? readFileSync(paths.briefsPath, "utf8") : "{}\n";
		const configExistedBefore = existsSync(cfgPath);
		const previousConfigRaw = configExistedBefore ? readFileSync(cfgPath, "utf8") : undefined;

		let commitSha: string | null = null;
		let fullCommitSha = "";
		let configActuallyWritten = false;

		const recallRes = importBundledSessions(paths.recallDbPath, bundle.sessions, {
			lockPath: paths.recallLockPath,
		});

		if (shouldImportConfig && bundle.config) {
			atomicWriteFileSync(cfgPath, `${JSON.stringify(bundle.config, null, 2)}\n`);
			configActuallyWritten = true;
		}

		const hasAnyNonGitChange =
			configActuallyWritten || recallRes.addedSessionIds.length > 0 || recallRes.replacedSessions.length > 0;

		if (remappedAdd.length > 0 || mergedBriefs > 0) {
			const nextRows = [...existingRows, ...remappedAdd];
			writeMemories(paths, nextRows, config.readOnlyGuard);
			writeBriefStore(paths, nextBriefs, config.readOnlyGuard);
			const res = commitMemoryGitStrict(
				paths.home,
				`memory: unpack +${remappedAdd.length} memories, ${mergedBriefs} briefs`,
				[`Imported from ${resolve(bundlePath)}`],
				{
					"Clue-Action": "unpack",
					...(remappedAdd.length > 0 ? { "Clue-Ids": remappedAdd.map(m => m.id).join(",") } : {}),
					...(touchedBriefScopes.length > 0 ? { "Clue-Briefs": touchedBriefScopes.join(",") } : {}),
					"Clue-Scope": "global",
					"Clue-Title": t(
						`导入 ${remappedAdd.length} 条记忆${mergedBriefs > 0 ? `、${mergedBriefs} 张现状卡` : ""}`,
						`Imported ${remappedAdd.length} ${plural(remappedAdd.length, "memory", "memories")}${mergedBriefs > 0 ? ` and ${mergedBriefs} ${plural(mergedBriefs, "brief", "briefs")}` : ""}`,
					),
					"Clue-Harness": ctx.invoker.harness,
					"Clue-Session": ctx.invoker.session,
				},
				[".gitignore", "memories.jsonl", "briefs.json"],
			);
			if (!res.ok) {
				atomicWriteFileSync(paths.memoriesPath, prevMemRaw, { readOnly: config.readOnlyGuard });
				atomicWriteFileSync(paths.briefsPath, prevBriefRaw, { readOnly: config.readOnlyGuard });
				resetMemoryGitIndex(paths.home, ["memories.jsonl", "briefs.json"]);
				if (configActuallyWritten) {
					if (configExistedBefore && previousConfigRaw !== undefined) atomicWriteFileSync(cfgPath, previousConfigRaw);
					else if (!configExistedBefore && existsSync(cfgPath)) rmSync(cfgPath, { force: true });
				}
				rollbackBundledSessions(
					paths.recallDbPath,
					{ addedSessionIds: recallRes.addedSessionIds, replacedSessions: recallRes.replacedSessions },
					{ lockPath: paths.recallLockPath },
				);
				return {
					...empty,
					message: t(
						`Git 提交失败，已自动回滚导入文件（${res.error ?? t("请检查 git 状态", "check git status")}）。`,
						`Git commit failed; imported files were rolled back (${res.error ?? t("请检查 git 状态", "check git status")}).`,
					),
				};
			}
			commitSha = res.sha;
			fullCommitSha = getHeadSha(paths.home);
		} else if (hasAnyNonGitChange) {
			// Record an empty-diff unpack marker commit so `clue undo` can roll back config/recall-only imports.
			try {
				const msg = [
					`memory: unpack +0 memories, 0 briefs (+${recallRes.imported} sessions)`,
					"",
					`Imported from ${resolve(bundlePath)}`,
					"",
					"Clue-Action: unpack",
					"Clue-Scope: global",
					`Clue-Title: ${t(`导入 ${recallRes.imported} 场原话${configActuallyWritten ? "与配置" : ""}`, `imported ${recallRes.imported} ${plural(recallRes.imported, "conversation", "conversations")}${configActuallyWritten ? " and config" : ""}`)}`,
					...(ctx.invoker.harness ? [`Clue-Harness: ${ctx.invoker.harness}`] : []),
					...(ctx.invoker.session ? [`Clue-Session: ${ctx.invoker.session}`] : []),
				].join("\n");
				execFileSync("git", ["-C", paths.home, "commit", "--allow-empty", "-q", "-F", "-"], {
					input: msg,
					stdio: ["pipe", "ignore", "pipe"],
				});
				fullCommitSha = getHeadSha(paths.home);
				commitSha = gitExec(paths.home, ["rev-parse", "--short", "HEAD"]);
			} catch {
				// Non-fatal
			}
		}

		if (fullCommitSha) {
			writeUnpackManifest(paths.home, {
				schemaVersion: 1,
				commitSha: fullCommitSha,
				createdAt: new Date().toISOString(),
				addedMemoryIds: remappedAdd.map(m => m.id),
				touchedBriefScopes,
				configChanged: configActuallyWritten,
				configExistedBefore,
				...(configActuallyWritten && previousConfigRaw !== undefined ? { previousConfigRaw } : {}),
				addedRecallSessionIds: recallRes.addedSessionIds,
				replacedRecallSessions: recallRes.replacedSessions,
			});
		}

		return {
			ok: true,
			dryRun: false,
			addedMemories: remappedAdd.length,
			skippedMemories,
			blockedMemories,
			mergedBriefs,
			importedSessions: recallRes.imported,
			skippedSessions: recallRes.skipped,
			importedMessages: recallRes.messages,
			configImported: configActuallyWritten,
			commit: commitSha,
			message: t(
				`已导入迁移包：新增 ${remappedAdd.length} 条记忆（跳过重复 ${skippedMemories} 条${blockedMemories > 0 ? `、安检拦截 ${blockedMemories} 条` : ""}）、合并 ${mergedBriefs} 张项目现状卡、接入 ${recallRes.imported} 场原话（${recallRes.messages} 条消息）${configActuallyWritten ? "、已还原个人配置" : ""}${commitSha ? ` (${commitSha})` : ""}。`,
				`Imported bundle: added ${remappedAdd.length} ${plural(remappedAdd.length, "memory", "memories")} (${skippedMemories} duplicates skipped${blockedMemories > 0 ? `, ${blockedMemories} blocked by the safety check` : ""}), merged ${mergedBriefs} project ${plural(mergedBriefs, "brief", "briefs")}, imported ${recallRes.imported} ${plural(recallRes.imported, "conversation", "conversations")} (${recallRes.messages} ${plural(recallRes.messages, "message", "messages")})${configActuallyWritten ? ", and restored personal config" : ""}${commitSha ? ` (${commitSha})` : ""}.`,
			),
		};
	});
}
