import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { gitExec } from "../core/git.ts";
import { t } from "../core/i18n.ts";
import { isWindowsDrivePath } from "../core/project.ts";
import type { SqlDatabase } from "../core/sqlite.ts";
import { COMMIT_RULES, normalizeCommitSubject } from "./commits.ts";
import { openRecallDbForRead, withdrawnMessageIds } from "./db.ts";
import { loadDispatchCheck } from "./dispatch.ts";
import type { ObservedSession, ToolObservation } from "./observations.ts";
import { makeAnchorExcerpt } from "./parsers/common.ts";
import { formatErrorHistory, queryErrorHistory } from "./recurrence.ts";
import { parseRelativeDate, sessionLabel, withdrawnLabel } from "./search.ts";
import { TOOL_HARNESSES, toPosixPath } from "./tool-records.ts";

export interface EvidenceScope {
	project: string | null;
	allProjects?: boolean;
	harness?: string;
	includeNoise?: boolean;
	since?: string;
	until?: string;
	limit?: number;
}

interface SessionFilter {
	where: string;
	params: (string | number)[];
}

function sessionFilter(scope: EvidenceScope): SessionFilter {
	const where = [`s.harness IN (${TOOL_HARNESSES.map(() => "?").join(",")})`];
	const params: (string | number)[] = [...TOOL_HARNESSES];
	if (!scope.includeNoise) where.push("s.is_noise = 0");
	if (!scope.allProjects) {
		where.push("s.project IN (?, 'global')");
		params.push(scope.project || "global");
	}
	if (scope.harness) {
		where.push("s.harness = ?");
		params.push(scope.harness);
	}
	return { where: where.join(" AND "), params };
}

function openEvidence(
	dbPath: string,
	scope: EvidenceScope,
	warnings: string[],
	missingToolsWarnings: string[] = warnings,
): SqlDatabase | null {
	const db = openRecallDbForRead(dbPath);
	if (!db) {
		warnings.push(t("尚无会话索引；先运行 clue index。", "No session index yet; run clue index first."));
		return null;
	}
	const { where, params } = sessionFilter(scope);
	const missing = db
		.query<{ n: number }>(`SELECT COUNT(*) AS n FROM sessions s WHERE ${where} AND s.tools_indexed = 0`)
		.get(...params)!.n;
	if (missing) {
		missingToolsWarnings.push(
			t(
				`${missing} 场会话没有可用的工具记录（原始日志已删除、来自迁移包，或读取失败）。`,
				`${missing} ${missing === 1 ? "session has" : "sessions have"} no usable tool records (raw log deleted, imported from a bundle, or failed to read).`,
			),
		);
	}
	return db;
}

function inWindow(ts: string, since: string | null, until: string | null): boolean {
	if (!since && !until) return true;
	return Boolean(ts) && (!since || ts >= since) && (!until || ts <= until);
}

/** Sessions in scope that recorded at least one error, with every shell command they ran, in log order. */
export function* observedSessions(dbPath: string, scope: EvidenceScope, warnings: string[]): Generator<ObservedSession> {
	const db = openEvidence(dbPath, scope, warnings);
	if (!db) return;
	try {
		const { where, params } = sessionFilter(scope);
		const since = parseRelativeDate(scope.since);
		const until = parseRelativeDate(scope.until);
		const rows = db
			.query<{ id: string; project: string; harness: string; first: string }>(
				`SELECT s.id, s.project, s.harness, s.first_user_msg AS first FROM sessions s
				 WHERE ${where} AND s.id IN (SELECT session_id FROM tool_events WHERE error IS NOT NULL)
				 ORDER BY s.updated_at DESC, s.id`,
			)
			.all(...params);
		const eventsOf = db.query<ToolObservation>(
			`SELECT seq, ts, command, exit_code AS exitCode, error, event_id AS eventId
			 FROM tool_events WHERE session_id = ? AND command IS NOT NULL ORDER BY id`,
		);
		for (const row of rows) {
			const events = eventsOf.all(row.id).filter(e => inWindow(e.ts, since, until));
			if (!events.length) continue;
			const hash = createHash("sha256");
			hash.update(row.first);
			for (const e of events) hash.update(JSON.stringify([e.ts, e.command, e.exitCode, e.error]));
			yield { sessionId: row.id, harness: row.harness, project: row.project, events, fingerprint: hash.digest("hex") };
		}
	} finally {
		db.close();
	}
}

export function errorHistoryReport(dbPath: string, query: string, scope: EvidenceScope, json: boolean): string {
	if (!query.trim()) throw new Error(t("请提供待核对的报错文本。", "Provide the error text to check."));
	const warnings: string[] = [];
	const matched = queryErrorHistory(observedSessions(dbPath, scope, warnings), query.trim());
	const hits = scope.limit === undefined ? matched : matched.slice(0, Math.max(1, Math.floor(scope.limit)));
	if (json) return JSON.stringify({ hits, warnings }, null, 2);
	return [formatErrorHistory(hits), ...warnings].join("\n");
}

/* -------------------------------- file history ------------------------------- */

export interface FileHistoryHit {
	sessionId: string;
	harness: string;
	project: string;
	title: string;
	isNoise: boolean;
	isDispatched: boolean;
	paths: string[];
	edits: number;
	firstSeq: number;
	lastSeq: number;
	lastAt: string;
	/** User messages the edits followed, oldest first. */
	requests: Array<{ seq: number; text: string; withdrawn?: true }>;
}

function findRepoRoot(start: string): string | null {
	for (let dir = start; ; ) {
		if (existsSync(join(dir, ".git"))) return dir;
		const parent = dirname(dir);
		if (parent === dir) return null;
		dir = parent;
	}
}

/**
 * Turn the requested file into a lowercase path suffix. Inside a repository the suffix is relative to
 * its root, so edits made in another worktree of the same project still match.
 */
function fileSuffix(file: string, cwd: string): string {
	const input = toPosixPath(file.trim()).replace(/^(?:\.\/)+/, "");
	const absolute = isAbsolute(input) || isWindowsDrivePath(input);
	const full = absolute ? input : toPosixPath(resolve(cwd, input));
	if (!absolute && !existsSync(full)) return input.toLowerCase();
	const root = findRepoRoot(dirname(full));
	const base = root ? `${toPosixPath(root).replace(/\/+$/, "")}/` : "";
	return (base && full.startsWith(base) ? full.slice(base.length) : full).toLowerCase();
}

/** Sessions that modified a file, newest first. `total` counts every match, including those beyond the limit. */
export function queryFileHistory(
	dbPath: string,
	file: string,
	cwd: string,
	scope: EvidenceScope & { dispatchedMarkers?: readonly string[] },
	warnings: string[],
): { total: number; hits: FileHistoryHit[] } {
	const suffix = fileSuffix(file, cwd);
	if (!suffix || suffix.endsWith("/")) throw new Error(t("请提供具体的文件路径。", "Provide a specific file path."));
	// Delegated sub-sessions often make the actual edits, so they count here even though recall hides them.
	const fullScope = { ...scope, includeNoise: true };
	const db = openEvidence(dbPath, fullScope, warnings);
	if (!db) return { total: 0, hits: [] };
	try {
		const { where, params } = sessionFilter(fullScope);
		const since = parseRelativeDate(scope.since);
		const until = parseRelativeDate(scope.until);
		const rows = db
			.query<{ sessionId: string; harness: string; project: string; title: string; isNoise: number; first: string; seq: number; ts: string; path: string }>(
				`SELECT s.id AS sessionId, s.harness, s.project, s.title, s.is_noise AS isNoise, s.first_user_msg AS first,
				        e.seq, COALESCE(NULLIF(e.ts, ''), s.updated_at) AS ts, e.path
				 FROM tool_events e JOIN sessions s ON s.id = e.session_id
				 WHERE e.file_name = ? AND ${where} ORDER BY e.id`,
			)
			.all(suffix.slice(suffix.lastIndexOf("/") + 1), ...params)
			.filter(row => {
				const path = row.path.toLowerCase();
				return (path === suffix || path.endsWith(`/${suffix}`)) && inWindow(row.ts, since, until);
			});
		const isDispatched = loadDispatchCheck(db, scope.dispatchedMarkers);
		const bySession = new Map<string, { hit: FileHistoryHit; seqs: Set<number> }>();
		for (const row of rows) {
			let entry = bySession.get(row.sessionId);
			if (!entry) {
				const { sessionId, harness, project, title } = row;
				entry = {
					hit: {
						sessionId, harness, project, title, isNoise: row.isNoise === 1, isDispatched: isDispatched(sessionId, row.first),
						paths: [], edits: 0, firstSeq: row.seq, lastSeq: row.seq, lastAt: row.ts, requests: [],
					},
					seqs: new Set(),
				};
				bySession.set(row.sessionId, entry);
			}
			const { hit, seqs } = entry;
			hit.edits++;
			hit.firstSeq = Math.min(hit.firstSeq, row.seq);
			hit.lastSeq = Math.max(hit.lastSeq, row.seq);
			if (row.ts > hit.lastAt) hit.lastAt = row.ts;
			if (!hit.paths.includes(row.path)) hit.paths.push(row.path);
			seqs.add(row.seq);
		}
		const limit = Math.max(1, Math.min(30, Math.floor(scope.limit ?? 8)));
		const picked = [...bySession.values()].sort((a, b) => b.hit.lastAt.localeCompare(a.hit.lastAt)).slice(0, limit);
		const requestFor = db.query<{ id: number; seq: number; content: string }>(
			"SELECT id, seq, content FROM messages WHERE session_id = ? AND role = 'user' AND seq <= ? ORDER BY seq DESC LIMIT 1",
		);
		for (const { hit, seqs } of picked) {
			const withdrawn = withdrawnMessageIds(db, hit.sessionId);
			const seen = new Map<number, FileHistoryHit["requests"][number]>();
			for (const seq of [...seqs].sort((a, b) => a - b)) {
				const request = requestFor.get(hit.sessionId, seq);
				if (!request) continue;
				seen.set(request.seq, {
					seq: request.seq, text: makeAnchorExcerpt(request.content), ...(withdrawn.has(request.id) ? { withdrawn: true } : {}),
				});
			}
			hit.requests = [...seen.values()];
		}
		return { total: bySession.size, hits: picked.map(entry => entry.hit) };
	} finally {
		db.close();
	}
}

const REQUESTS_SHOWN = 3;

export function fileHistoryReport(
	dbPath: string,
	file: string,
	cwd: string,
	scope: EvidenceScope & { dispatchedMarkers?: readonly string[]; currentSession?: string },
	json: boolean,
): string {
	if (!file.trim()) throw new Error(t("请提供要查询的文件路径。", "Provide a file path to query."));
	const warnings: string[] = [];
	const { total, hits } = queryFileHistory(dbPath, file.trim(), cwd, scope, warnings);
	if (json) return JSON.stringify({ file: file.trim(), total, hits, warnings }, null, 2);
	if (hits.length === 0) {
		const hint =
			scope.project && !scope.allProjects
				? t(
						"默认只查本项目与全局会话，跨项目需显式放开。",
						"By default only this project and global sessions are searched; enable cross-project search explicitly.",
					)
				: "";
		return [
			t(
				`没有会话记录修改过 ${file.trim()}（不含在命令或脚本里改动的情况）。${hint}`,
				`No session was recorded modifying ${file.trim()} (changes made inside commands or scripts are not included).${hint ? ` ${hint}` : ""}`,
			),
			...warnings,
		].join("\n");
	}
	const shown = hits.length < total ? t(`，以下是最近 ${hits.length} 场`, `; showing the latest ${hits.length}`) : "";
	const lines = [
		t(
			`${total} 场会话修改过 ${file.trim()}${shown}，按最近修改排列（不含在命令或脚本里改动的情况）：`,
			`${total} ${total === 1 ? "session" : "sessions"} modified ${file.trim()}${shown}, most recent first (changes made inside commands or scripts are not included):`,
		),
	];
	for (const hit of hits) {
		const range = hit.firstSeq === hit.lastSeq ? `#${hit.firstSeq}` : `#${hit.firstSeq}–#${hit.lastSeq}`;
		lines.push(
			"",
			sessionLabel(
				{ ...hit, isCurrent: hit.sessionId === scope.currentSession },
				t(`修改 ${hit.edits} 次 ${range}`, `modified ${hit.edits} ${hit.edits === 1 ? "time" : "times"} ${range}`),
				hit.lastAt,
			),
			t(`  标题: ${hit.title}`, `  Title: ${hit.title}`),
			t(`  文件: ${hit.paths.join("、")}`, `  Files: ${hit.paths.join(", ")}`),
		);
		for (const request of hit.requests.slice(-REQUESTS_SHOWN)) {
			lines.push(
				t(
					`  起因: #${request.seq} ${request.withdrawn ? `（${withdrawnLabel()}）` : ""}${request.text}`,
					`  Request: #${request.seq} ${request.withdrawn ? `(${withdrawnLabel()}) ` : ""}${request.text}`,
				),
			);
		}
		if (hit.requests.length > REQUESTS_SHOWN) {
			const earlier = hit.requests.length - REQUESTS_SHOWN;
			lines.push(
				t(
					`  另有 ${earlier} 条更早的相关提问`,
					`  ${earlier} earlier related ${earlier === 1 ? "request" : "requests"}`,
				),
			);
		}
	}
	return [...lines, ...(warnings.length ? ["", ...warnings] : [])].join("\n");
}

/* ------------------------------- commit history ------------------------------ */

export interface CommitHistoryHit {
	sessionId: string;
	harness: string;
	project: string;
	title: string;
	isNoise: boolean;
	isDispatched: boolean;
	match: "sha" | "subject";
	seq: number;
	at: string;
	/** User messages after the session's previous commit record through this commit. */
	requests: Array<{ seq: number; text: string; withdrawn?: true }>;
}

export interface CommitQueryInfo {
	query: string;
	sha: string | null;
	subject: string | null;
	committedAt: string | null;
}

interface ResolvedCommit {
	sha: string;
	subject: string;
	authorAt: string;
	committedAt: string;
}

function resolveGitCommit(cwd: string, input: string): ResolvedCommit | null {
	try {
		const full = gitExec(cwd, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${input}^{commit}`]).trim().toLowerCase();
		if (!/^[0-9a-f]{40,64}$/.test(full)) return null;
		const raw = gitExec(cwd, ["--no-pager", "show", "-s", "--format=%H%x00%s%x00%aI%x00%cI", full]);
		const [sha, subject, authorAt, committedAt] = raw.split("\0");
		if (!sha || !authorAt || !committedAt) return null;
		return {
			sha: sha.trim().toLowerCase(),
			subject: normalizeCommitSubject(subject ?? ""),
			authorAt: authorAt.trim(),
			committedAt: committedAt.trim(),
		};
	} catch {
		return null;
	}
}

function closeToCommitTime(recordTs: string, authorAt: string, committedAt: string): boolean {
	const ts = Date.parse(recordTs);
	if (!Number.isFinite(ts)) return false;
	const windowMs = 15 * 60 * 1000;
	return [authorAt, committedAt].some(at => {
		const commitMs = Date.parse(at);
		return Number.isFinite(commitMs) && Math.abs(ts - commitMs) <= windowMs;
	});
}

/** Sessions whose tool calls recorded this commit, newest first. */
export function queryCommitHistory(
	dbPath: string,
	commit: string,
	cwd: string,
	scope: EvidenceScope & { dispatchedMarkers?: readonly string[] },
	warnings: string[],
): { commit: CommitQueryInfo; total: number; hits: CommitHistoryHit[] } {
	const input = commit.trim();
	if (!input) throw new Error(t("请提供要查询的提交号。", "Provide a commit to query."));
	const resolved = resolveGitCommit(cwd, input);
	const isHexPrefix = /^[0-9a-fA-F]{4,40}$/.test(input);
	if (!resolved && !isHexPrefix) throw new Error(t(`找不到提交 ${input}。`, `Commit ${input} was not found.`));
	const info: CommitQueryInfo = {
		query: input,
		sha: resolved?.sha ?? null,
		subject: resolved?.subject ?? null,
		committedAt: resolved?.committedAt ?? null,
	};
	const backfillNote = () =>
		t(
			"以前的会话还没有补录提交记录；运行一次 clue index 即可。",
			"Older sessions have not been backfilled with commit records yet; run clue index once.",
		);
	// Delegated sub-sessions often perform the commit, so they count here even though recall hides them.
	const fullScope = { ...scope, includeNoise: true };
	const evidenceWarnings: string[] = [];
	const deferredWarnings: string[] = [];
	const db = openEvidence(dbPath, fullScope, evidenceWarnings, deferredWarnings);
	if (!db) {
		warnings.push(...evidenceWarnings, backfillNote());
		return { commit: info, total: 0, hits: [] };
	}
	warnings.push(...evidenceWarnings);
	try {
		const hasRecords =
			db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'commit_records'").get() !== null;
		const hasScanTable =
			db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'commit_scan'").get() !== null;
		const hasRulesColumn =
			hasScanTable &&
			(db.query("PRAGMA table_info(commit_scan)").all() as Array<{ name: string }>).some(column => column.name === "rules");
		const scanned =
			hasRulesColumn && db.query("SELECT 1 FROM commit_scan WHERE rules >= ? LIMIT 1").get(COMMIT_RULES) !== null;
		const hasUnscannedLocalSessions =
			!scanned &&
			db
				.query("SELECT 1 FROM sessions WHERE source_path NOT IN ('', 'bundle:imported', 'bundle:restored') LIMIT 1")
				.get() !== null;
		if (!hasRecords || hasUnscannedLocalSessions) warnings.push(backfillNote());
		if (!hasRecords) {
			warnings.push(...deferredWarnings);
			return { commit: info, total: 0, hits: [] };
		}

		const broad = sessionFilter({ ...fullScope, allProjects: true });
		const scoped = sessionFilter(fullScope);
		const since = parseRelativeDate(scope.since);
		const until = parseRelativeDate(scope.until);
		const localProject = scope.project || "global";
		const isLocalProject = (project: string): boolean => project === localProject || project === "global";
		interface Row {
			id: number;
			sessionId: string;
			harness: string;
			project: string;
			title: string;
			isNoise: number;
			first: string;
			seq: number;
			ts: string;
			rawTs: string;
			sha: string | null;
			subject: string;
		}
		const selectRows = (filter: SessionFilter, extra: string, extraParams: Array<string | number>): Row[] =>
			db.query(
				`SELECT r.id, r.session_id AS sessionId, s.harness, s.project, s.title, s.is_noise AS isNoise,
				        s.first_user_msg AS first, r.seq, COALESCE(NULLIF(r.ts, ''), s.updated_at) AS ts,
				        r.ts AS rawTs, r.sha, r.subject
				 FROM commit_records r JOIN sessions s ON s.id = r.session_id
				 WHERE ${filter.where} AND ${extra}
				 ORDER BY r.ts DESC, r.seq DESC, r.id DESC`,
			).all(...filter.params, ...extraParams) as Row[];

		let match: "sha" | "subject" = "sha";
		let rows: Row[] = [];
		if (resolved) {
			const shaRows = selectRows(
				broad,
				"r.sha IS NOT NULL AND substr(?, 1, length(r.sha)) = r.sha",
				[resolved.sha],
			).filter(row => inWindow(row.ts, since, until));
			rows = shaRows.filter(row => isLocalProject(row.project) || (resolved.subject !== "" && row.subject === resolved.subject));
			if (rows.length === 0 && resolved.subject) {
				match = "subject";
				const subjectRows = selectRows(broad, "r.subject = ?", [resolved.subject]).filter(
					row => inWindow(row.ts, since, until) && closeToCommitTime(row.rawTs, resolved.authorAt, resolved.committedAt),
				);
				if (scope.allProjects) {
					rows = subjectRows;
				} else {
					const localRows = subjectRows.filter(row => isLocalProject(row.project));
					if (localRows.length > 0) {
						rows = localRows;
					} else {
						const otherRows = subjectRows.filter(row => !isLocalProject(row.project));
						const otherSessions = new Set(otherRows.map(row => row.sessionId));
						rows = otherSessions.size === 1 ? otherRows : [];
					}
				}
			}
		} else {
			const hex = input.toLowerCase();
			rows = selectRows(scoped, "r.sha IS NOT NULL AND (r.sha LIKE ? || '%' OR ? LIKE r.sha || '%')", [hex, hex]).filter(
				row => inWindow(row.ts, since, until),
			);
		}
		if (rows.length === 0) {
			warnings.push(...deferredWarnings);
			return { commit: info, total: 0, hits: [] };
		}

		const bySession = new Map<string, Row[]>();
		for (const row of rows) {
			const list = bySession.get(row.sessionId);
			if (list) list.push(row);
			else bySession.set(row.sessionId, [row]);
		}
		const isDispatched = loadDispatchCheck(db, scope.dispatchedMarkers);
		const recordSeqsOf = db.query<{ seq: number }>("SELECT seq FROM commit_records WHERE session_id = ? ORDER BY seq ASC");
		const usersInRange = db.query<{ id: number; seq: number; content: string }>(
			"SELECT id, seq, content FROM messages WHERE session_id = ? AND role = 'user' AND seq > ? AND seq <= ? ORDER BY seq ASC",
		);
		const userAtOrBefore = db.query<{ id: number; seq: number; content: string }>(
			"SELECT id, seq, content FROM messages WHERE session_id = ? AND role = 'user' AND seq <= ? ORDER BY seq DESC LIMIT 1",
		);
		const hits: CommitHistoryHit[] = [];
		for (const [sessionId, matches] of bySession) {
			const firstRow = matches[0]!;
			const allSeqs = (recordSeqsOf.all(sessionId) as Array<{ seq: number }>).map(row => row.seq);
			const withdrawn = withdrawnMessageIds(db, sessionId);
			const requests = new Map<number, CommitHistoryHit["requests"][number]>();
			let latest = matches[0]!;
			for (const row of matches) {
				const prevSeq = allSeqs.filter(seq => seq < row.seq).reduce((max, seq) => Math.max(max, seq), 0);
				let messages = usersInRange.all(sessionId, prevSeq, row.seq) as Array<{ id: number; seq: number; content: string }>;
				if (messages.length === 0) {
					messages = userAtOrBefore.all(sessionId, row.seq) as Array<{ id: number; seq: number; content: string }>;
				}
				for (const message of messages) {
					const text = makeAnchorExcerpt(message.content);
					if (!text || requests.has(message.seq)) continue;
					requests.set(message.seq, {
						seq: message.seq,
						text,
						...(withdrawn.has(message.id) ? { withdrawn: true } : {}),
					});
				}
				if (row.seq > latest.seq || (row.seq === latest.seq && row.ts > latest.ts)) latest = row;
			}
			hits.push({
				sessionId,
				harness: firstRow.harness,
				project: firstRow.project,
				title: firstRow.title,
				isNoise: firstRow.isNoise === 1,
				isDispatched: isDispatched(sessionId, firstRow.first),
				match,
				seq: latest.seq,
				at: latest.ts,
				requests: [...requests.values()].sort((a, b) => a.seq - b.seq),
			});
		}
		const total = hits.length;
		if (total === 0) warnings.push(...deferredWarnings);
		hits.sort((a, b) => b.at.localeCompare(a.at) || b.seq - a.seq || a.sessionId.localeCompare(b.sessionId));
		const limit = Math.max(1, Math.min(30, Math.floor(scope.limit ?? 8)));
		return { commit: info, total, hits: hits.slice(0, limit) };
	} finally {
		db.close();
	}
}

export function commitHistoryReport(
	dbPath: string,
	commit: string,
	cwd: string,
	scope: EvidenceScope & { dispatchedMarkers?: readonly string[]; currentSession?: string },
	json: boolean,
): string {
	const input = commit.trim();
	if (!input) throw new Error(t("请提供要查询的提交号。", "Provide a commit to query."));
	const warnings: string[] = [];
	const { commit: info, total, hits } = queryCommitHistory(dbPath, input, cwd, scope, warnings);
	if (json) return JSON.stringify({ commit: info, total, hits, warnings }, null, 2);
	if (hits.length === 0) {
		const label = info.sha ? info.sha.slice(0, 7) : info.query;
		const hint =
			info.sha === null && scope.project && !scope.allProjects
				? t(
						"默认只查本项目与全局会话，跨项目需显式放开。",
						"By default only this project and global sessions are searched; enable cross-project search explicitly.",
					)
				: "";
		return [
			t(
				`没有找到提交 ${label} 对应的会话。变基或压缩合并会改变提交号；在编辑器或终端里手动提交的也不在记录内。${hint}`,
				`No session was found for commit ${label}. Rebasing or squash-merging changes the commit hash; commits made manually in an editor or terminal are not recorded either.${hint ? ` ${hint}` : ""}`,
			),
			...warnings,
		].join("\n");
	}
	const label = info.sha ? info.sha.slice(0, 7) : info.query;
	const subject = info.subject ? t(`「${info.subject}」`, ` "${info.subject}"`) : "";
	const date = info.committedAt ? t(`（${info.committedAt.slice(0, 10)}）`, ` (${info.committedAt.slice(0, 10)})`) : "";
	const relation = hits[0]!.match === "subject" ? t("可能来自", "possibly from") : t("来自", "from");
	const separator = info.sha ? "" : " ";
	const shown = hits.length < total ? t(`，以下是最近 ${hits.length} 场`, ` (showing the latest ${hits.length})`) : "";
	const lines = [
		t(
			`提交 ${label}${subject}${date}${separator}${relation} ${total} 场会话${shown}：`,
			`Commit ${label}${subject}${date} ${relation} ${total} ${total === 1 ? "session" : "sessions"}${shown}:`,
		),
	];
	for (const hit of hits) {
		lines.push(
			"",
			sessionLabel(
				{ ...hit, isCurrent: hit.sessionId === scope.currentSession },
				t(`提交 #${hit.seq}`, `commit #${hit.seq}`),
				hit.at,
			),
			t(`  标题: ${hit.title}`, `  Title: ${hit.title}`),
			t(
				`  依据: ${hit.match === "sha" ? "提交号一致" : "提交标题一致、时间相近（没有记录到提交号）"}`,
				`  Basis: ${hit.match === "sha" ? "matching commit hash" : "matching commit title and close time (no commit hash recorded)"}`,
			),
		);
		if (hit.requests.length === 0) {
			lines.push(t("  起因: 这场会话没有保存用户消息", "  Request: this session has no saved user messages"));
		}
		for (const request of hit.requests.slice(-REQUESTS_SHOWN)) {
			lines.push(
				t(
					`  起因: #${request.seq} ${request.withdrawn ? `（${withdrawnLabel()}）` : ""}${request.text}`,
					`  Request: #${request.seq} ${request.withdrawn ? `(${withdrawnLabel()}) ` : ""}${request.text}`,
				),
			);
		}
		if (hit.requests.length > REQUESTS_SHOWN) {
			const earlier = hit.requests.length - REQUESTS_SHOWN;
			lines.push(
				t(
					`  另有 ${earlier} 条更早的相关提问`,
					`  ${earlier} earlier related ${earlier === 1 ? "request" : "requests"}`,
				),
			);
		}
	}
	return [...lines, ...(warnings.length ? ["", ...warnings] : [])].join("\n");
}
