import { t } from "../core/i18n.ts";
import type { Memory } from "../core/memory-store.ts";
import { cleanLine, normalizeForMatch, normalizeScope, tokenizeTextForIndex } from "../core/text.ts";
import type { ObservedSession, ToolObservation } from "./observations.ts";

export type RetryEvidence = "observed" | "not_observed" | "unknown";
export type RecurrenceEvidence = "recurred" | "not_observed" | "unknown";
export type CommandRelation = "same" | "possible" | "different";

export interface RecurringProblemSessionRef {
	sessionId: string;
	seq: number;
}

export interface RecurringProblem {
	error: string;
	project: string;
	sessionCount: number;
	harnesses: Record<string, number>;
	sessions: RecurringProblemSessionRef[];
}

export interface SubsequentCommandResult {
	seq: number;
	command: string;
	exitCode: number | null;
	error: string | null;
	relation: CommandRelation;
	errorRecurred: boolean;
}

export interface ErrorHistoryHit {
	error: string;
	project: string;
	sessionId: string;
	harness: string;
	seq: number;
	command: string;
	exitCode: number | null;
	retry: RetryEvidence;
	recurrence: RecurrenceEvidence;
	subsequent: SubsequentCommandResult[];
	subsequentCount: number;
}

const FOLLOW_UP_PREVIEW = 5;

function compareStr(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

/** Observations already redact; skip empty or fully redacted error text so redactions never group. */
function cleanErrorText(error: string | null | undefined): string | null {
	if (typeof error !== "string") return null;
	const text = cleanLine(error).trim();
	if (!text) return null;
	const bare = normalizeForMatch(text.replace(/\[REDACTED\]/g, " "));
	if (!bare || /^(?:error|errors|failed|failure|exception|fatal|错误|异常|失败)$/.test(bare)) return null;
	return text;
}

function errorSignature(error: string): string {
	return cleanLine(error).normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

/** Ordinary test assertion noise and tool boilerplate stay searchable but do not become recurring problems. */
function isAssertionOrToolNoise(error: string): boolean {
	const text = cleanLine(error).trim();
	if (
		/^(?:(?:error|AssertionError)\s*[:：]\s*)?expect\s*\([^)]*\)(?:\s*\.\s*[A-Za-z_$][\w$]*)+(?:\s*\()?/i.test(text)
	) {
		return true;
	}
	const assertion = /^AssertionError\b(?:\s*[:：]\s*|\s*\[ERR_ASSERTION\]\s*[:：]?\s*)?(.*)$/i.exec(text);
	if (assertion) {
		const detail = assertion[1]?.trim() ?? "";
		if (!detail || /^(?:assertion\s+failed|failed|error)$/i.test(detail)) return true;
	}
	if (
		/^(?:(?:error|tests?)\s*[:：]\s*)?\d+\s+(?:tests?\s+)?(?:failed|fail|failures?)(?:\s*[:：.,](?:\s.*)?|\s*\|.*)?$/i.test(
			text,
		)
	) {
		return true;
	}
	if (/^(?:error\s*[:：]\s*)?there\s+were\s+sandbox\s+errors\s+that\s+may\s+or\s+may\s+not\s+be\s+related\s+to\s+the\s+failure\b/i.test(text)) {
		return true;
	}
	// One-off CLI / shell / jq syntax & flag typos are not recurring project pitfalls.
	if (/^jq:\s*(?:error|parse\s+error|compile\s+error)\b/i.test(text)) {
		return true;
	}
	if (
		/^(?:(?:ba|z|da|a)?sh:\s*(?:line\s+\d+:\s*)?)?(?:syntax\s+error\s+near\s+unexpected\s+token|unexpected\s+EOF\s+while\s+looking\s+for|parse\s+error\s+near\b|unmatched\s+quote|unterminated\s+quoted\s+string|bad\s+substitution|event\s+not\s+found)\b/i.test(
			text,
		)
	) {
		return true;
	}
	if (/^(?:usage|用法)\s*[:：]/i.test(text)) {
		return true;
	}
	if (/^(?:(?:[A-Za-z0-9_.-]+:\s*)?)(?:unknown|unrecognized|invalid|illegal)\s+(?:option|flag|argument)\b/i.test(text)) {
		return true;
	}
	return false;
}

function normalizeCommand(command: string): string {
	return cleanLine(command).replace(/\s+/g, " ").trim();
}

function isMaskedCommand(command: string): boolean {
	return command.includes("[REDACTED]") || command.endsWith("…");
}

function commandStem(command: string): string {
	const marks = [command.indexOf("[REDACTED]"), command.indexOf("…")].filter(i => i >= 0);
	const cut = marks.length > 0 ? Math.min(...marks) : command.length;
	return normalizeCommand(command.slice(0, cut));
}

/**
 * "same" is returned only when both commands are complete and unmasked.
 * Redacted/truncated commands can at most be "possible" (reported as unknown evidence).
 */
function commandRelation(original: string, candidate: string): CommandRelation {
	const a = normalizeCommand(original);
	const b = normalizeCommand(candidate);
	if (!a || !b) return "different";
	if (!isMaskedCommand(a) && !isMaskedCommand(b)) return a === b ? "same" : "different";
	const sa = commandStem(a);
	const sb = commandStem(b);
	if (!sa || !sb) return "possible";
	if (sa === sb || sa.startsWith(sb) || sb.startsWith(sa)) return "possible";
	return "different";
}

// Tool IDs are often sequential and reusable. Without a timestamp they can't prove a shared event.
function eventKeys(session: ObservedSession, ev: ToolObservation, index: number): string[] {
	const prefix = `${session.project}\0`;
	const keys = [`${prefix}session:${session.sessionId}:${index}`];
	if (session.fingerprint) keys.push(`${prefix}copy:${session.fingerprint}:${index}`);
	if (ev.eventId && ev.ts) keys.push(`${prefix}event:${ev.eventId}\0${ev.ts}\0${ev.command}\0${ev.error ?? ""}`);
	return keys;
}

interface UnionFind {
	add: () => number;
	find: (x: number) => number;
	union: (a: number, b: number) => void;
}

function createUnionFind(): UnionFind {
	const parent: number[] = [];
	const find = (x: number): number => {
		let root = x;
		while (parent[root] !== root) root = parent[root]!;
		while (parent[x] !== x) {
			const next = parent[x]!;
			parent[x] = root;
			x = next;
		}
		return root;
	};
	const union = (a: number, b: number): void => {
		const ra = find(a);
		const rb = find(b);
		if (ra === rb) return;
		if (ra < rb) parent[rb] = ra;
		else parent[ra] = rb;
	};
	return {
		add: () => {
			const idx = parent.length;
			parent.push(idx);
			return idx;
		},
		find,
		union,
	};
}

interface DiscoveredOccurrence {
	sessionId: string;
	harness: string;
	seq: number;
	error: string;
}

function compareOccurrence(a: DiscoveredOccurrence, b: DiscoveredOccurrence): number {
	return (
		compareStr(a.sessionId, b.sessionId) ||
		a.seq - b.seq ||
		compareStr(a.harness, b.harness) ||
		compareStr(a.error, b.error)
	);
}

const GENERIC_ERROR_TOKENS = [
	"a", "an", "and", "are", "as", "at", "be", "by", "code", "command", "error", "errors",
	"exception", "exit", "failed", "failure", "fail", "fatal", "file", "files", "for",
	"found", "from", "if", "in", "is", "it", "no", "not", "of", "on", "or", "output",
	"result", "such", "status", "that", "the", "then", "this", "to", "was", "were",
	"when", "while", "with",
];

function meaningfulTokens(text: string): Set<string> {
	const out = new Set<string>();
	for (const token of tokenizeTextForIndex(text).allTokens) {
		if (GENERIC_ERROR_TOKENS.includes(token)) continue;
		if (/^[0-9]+$/.test(token)) continue;
		if (/^[a-z0-9_]+$/.test(token)) {
			if (token.length >= 3) out.add(token);
		} else if ([...token].length >= 2) {
			out.add(token);
		}
	}
	return out;
}

function pitfallMatches(error: string, memory: Memory): boolean {
	const fields = [
		memory.title,
		memory.body,
		memory.boundary ?? "",
		...(memory.aliases ?? []),
		...(memory.tags ?? []),
		...(memory.paths ?? []),
	];
	const haystack = fields.join(" ");
	const errNorm = normalizeForMatch(error);
	const hayNorm = normalizeForMatch(haystack);
	if (errNorm.length >= 4 && hayNorm.length >= 4 && (hayNorm.includes(errNorm) || errNorm.includes(hayNorm))) {
		return true;
	}
	// A generic tag such as "build" must not hide a different failure.
	const codes = error.match(/\b(?:E[A-Z0-9_]{3,}|[A-Z]+_[A-Z0-9_]+|TS\d{4})\b/g) ?? [];
	if (codes.some(code => code !== "ERROR" && haystack.toUpperCase().includes(code))) return true;
	const errTokens = meaningfulTokens(error);
	if (errTokens.size === 0) return false;
	const memTokens = meaningfulTokens(haystack);
	let shared = 0;
	for (const token of errTokens) if (memTokens.has(token)) shared++;
	return shared >= 2 && shared >= Math.ceil(errTokens.size * 0.6);
}

function coveredByActivePitfall(error: string, project: string, memories: readonly Memory[]): boolean {
	for (const memory of memories) {
		if (memory.status !== "active" || memory.kind !== "pitfall") continue;
		const scope = normalizeScope(memory.scope);
		if (scope !== "global" && scope !== project) continue;
		if (pitfallMatches(error, memory)) return true;
	}
	return false;
}

/**
 * Find errors observed in 2+ independent session lineages in the same project.
 * Clones (same fingerprint/sessionId or shared eventId+ts, including partial forks) collapse
 * into one lineage; in-session retries count once. Matching active pitfalls in the same or
 * global scope suppress candidates. Internal event IDs/fingerprints never leave this function.
 */
export function findRecurringProblems(
	sessions: Iterable<ObservedSession>,
	memories: readonly Memory[],
): RecurringProblem[] {
	const groups = new Map<string, {
		project: string;
		occurrences: DiscoveredOccurrence[];
		owners: Map<string, number>;
		lineages: UnionFind;
	}>();
	for (const session of sessions) {
		const project = normalizeScope(session.project, "");
		if (!project || !session.sessionId) continue;
		for (const [index, ev] of session.events.entries()) {
			const error = cleanErrorText(ev.error);
			if (!error || isAssertionOrToolNoise(error)) continue;
			const key = `${project}\0${errorSignature(error)}`;
			let group = groups.get(key);
			if (!group) {
				group = { project, occurrences: [], owners: new Map(), lineages: createUnionFind() };
				groups.set(key, group);
			}
			const n = group.lineages.add();
			group.occurrences.push({ sessionId: session.sessionId, harness: session.harness, seq: ev.seq, error });
			// Deduplicate only this error. Shared setup commands don't merge independent failures.
			for (const id of [`session:${session.sessionId}`, ...eventKeys(session, ev, index)]) {
				const prev = group.owners.get(id);
				if (prev === undefined) group.owners.set(id, n);
				else group.lineages.union(prev, n);
			}
		}
	}
	const out: RecurringProblem[] = [];
	for (const { project, occurrences, lineages } of groups.values()) {
		if (occurrences.length < 2) continue;
		const unique = new Map<number, DiscoveredOccurrence>();
		for (const [n, occ] of occurrences.entries()) {
			const root = lineages.find(n);
			const prev = unique.get(root);
			if (!prev || compareOccurrence(occ, prev) < 0) unique.set(root, occ);
		}
		if (unique.size < 2) continue;
		const refs = [...unique.values()].sort(compareOccurrence);
		const error = refs[0]!.error;
		if (coveredByActivePitfall(error, project, memories)) continue;
		const harnesses: Record<string, number> = Object.create(null);
		for (const { harness } of refs) harnesses[harness] = (harnesses[harness] ?? 0) + 1;
		out.push({
			error, project, harnesses, sessionCount: refs.length,
			sessions: refs.map(({ sessionId, seq }) => ({ sessionId, seq })),
		});
	}
	out.sort(
		(a, b) =>
			b.sessionCount - a.sessionCount ||
			compareStr(a.project, b.project) ||
			compareStr(errorSignature(a.error), errorSignature(b.error)) ||
			compareStr(a.error, b.error),
	);
	return out;
}

/* ------------------------------- error history ------------------------------- */

function errorMatchesQuery(error: string, qNorm: string, qTokens: Set<string>): boolean {
	if (normalizeForMatch(error).includes(qNorm)) return true;
	if (qTokens.size === 0) return false;
	const errTokens = new Set(tokenizeTextForIndex(error).allTokens);
	for (const token of qTokens) {
		if (!errTokens.has(token)) return false;
	}
	return true;
}

function buildHistoryHit(
	session: ObservedSession,
	events: ToolObservation[],
	index: number,
	errorText: string,
): ErrorHistoryHit {
	const original = events[index]!;
	const originalSig = errorSignature(errorText);
	let sawSame = false;
	let sawPossible = false;
	let recurred = false;
	let recurrenceUnclear = false;
	const subsequentCount = events.length - index - 1;
	const sawLater = subsequentCount > 0;
	const subsequent: SubsequentCommandResult[] = [];

	for (let i = index + 1; i < events.length; i++) {
		const ev = events[i]!;
		const hadRetry = sawSame;
		const hadRecurrence = recurred;
		const relation = commandRelation(original.command, ev.command);
		if (relation === "same") sawSame = true;
		else if (relation === "possible") sawPossible = true;

		const laterError = cleanErrorText(ev.error);
		let errorRecurred = false;
		if (laterError) {
			if (errorSignature(laterError) === originalSig) {
				errorRecurred = true;
				recurred = true;
			}
		} else if (ev.exitCode !== 0) {
			recurrenceUnclear = true;
		}

		if (subsequent.length < FOLLOW_UP_PREVIEW || (!hadRetry && sawSame) || (!hadRecurrence && recurred)) {
			subsequent.push({
				seq: ev.seq,
				command: ev.command,
				exitCode: ev.exitCode,
				error: typeof ev.error === "string" ? ev.error : null,
				relation,
				errorRecurred,
			});
		}
	}

	const retry: RetryEvidence = sawSame
		? "observed"
		: !sawLater || sawPossible
			? "unknown"
			: "not_observed";
	const recurrence: RecurrenceEvidence = recurred
		? "recurred"
		: !sawLater || recurrenceUnclear
			? "unknown"
			: "not_observed";

	return {
		error: errorText,
		project: normalizeScope(session.project ?? "", "") || t("未知项目", "unknown project"),
		sessionId: session.sessionId ?? "",
		harness: session.harness ?? "",
		seq: original.seq,
		command: original.command,
		exitCode: original.exitCode,
		retry,
		recurrence,
		subsequent,
		subsequentCount,
	};
}

function preferHit(a: ErrorHistoryHit, b: ErrorHistoryHit): boolean {
	if (a.subsequentCount !== b.subsequentCount) return a.subsequentCount > b.subsequentCount;
	if (a.sessionId !== b.sessionId) return a.sessionId < b.sessionId;
	if (a.harness !== b.harness) return a.harness < b.harness;
	return a.seq < b.seq;
}

/**
 * Explicit-only history lookup for an error query. Includes one-offs regardless of existing
 * pitfalls; dedups copied events (eventId+ts, clone fingerprints, within-session duplicates).
 * Follow-up outcomes are observed facts only: no success/fix inference.
 */
export function queryErrorHistory(sessions: Iterable<ObservedSession>, query: string): ErrorHistoryHit[] {
	const qNorm = normalizeForMatch(query);
	if (!qNorm) return [];
	const qTokens = new Set(tokenizeTextForIndex(query).allTokens);
	const entries: Array<{ hit: ErrorHistoryHit; keys: string[] }> = [];
	for (const session of sessions) {
		const events = session.events;
		for (let i = 0; i < events.length; i++) {
			const ev = events[i]!;
			const err = cleanErrorText(ev.error);
			if (!err || !errorMatchesQuery(err, qNorm, qTokens)) continue;
			entries.push({
				hit: buildHistoryHit(session, events, i, err),
				keys: eventKeys(session, ev, i),
			});
		}
	}
	if (entries.length === 0) return [];

	const uf = createUnionFind();
	const owners = new Map<string, number>();
	for (let i = 0; i < entries.length; i++) {
		uf.add();
		for (const key of entries[i]!.keys) {
			const prev = owners.get(key);
			if (prev === undefined) owners.set(key, i);
			else uf.union(prev, i);
		}
	}
	const best = new Map<number, ErrorHistoryHit>();
	for (let i = 0; i < entries.length; i++) {
		const root = uf.find(i);
		const hit = entries[i]!.hit;
		const prev = best.get(root);
		if (!prev || preferHit(hit, prev)) best.set(root, hit);
	}
	return [...best.values()].sort(
		(a, b) =>
			compareStr(a.sessionId, b.sessionId) ||
			a.seq - b.seq ||
			compareStr(a.harness, b.harness) ||
			compareStr(a.error, b.error),
	);
}

function retryLabel(evidence: RetryEvidence): string {
	switch (evidence) {
		case "observed":
			return t("观察到原命令重跑", "the original command was observed running again");
		case "not_observed":
			return t("后续未观察到原命令重跑", "the original command was not observed running again");
		default:
			return t("重跑情况未知", "retry status is unknown");
	}
}

function recurrenceLabel(evidence: RecurrenceEvidence): string {
	switch (evidence) {
		case "recurred":
			return t("后续相同错误再现", "the same error appeared again later");
		case "not_observed":
			return t(
				"后续未观察到相同错误（先后顺序不构成因果关系）",
				"the same error was not observed again (order alone does not imply causation)",
			);
		default:
			return t("错误是否再现未知（证据不足）", "whether the error recurred is unknown (insufficient evidence)");
	}
}

function relationLabel(relation: CommandRelation): string {
	switch (relation) {
		case "same":
			return t("同命令重跑", "same command ran again");
		case "possible":
			return t(
				"可能重跑（命令已脱敏或截断，无法确认）",
				"possibly ran again (command redacted or truncated; cannot confirm)",
			);
		default:
			return t("不同命令", "different command");
	}
}

function exitLabel(exitCode: number | null): string {
	return exitCode === null ? t("退出码未知", "exit code unknown") : t(`退出码 ${exitCode}`, `exit code ${exitCode}`);
}

/** Compact dream section: candidate error facts, scope, distribution, session#seq only. */
export function formatRecurringProblems(candidates: readonly RecurringProblem[]): string {
	if (candidates.length === 0) {
		return t(
			"未发现跨独立会话重复出现且尚未被现有踩坑覆盖的问题。",
			"No recurring problem across independent sessions was found that is not already covered by an active pitfall.",
		);
	}
	const lines = [
		t(
			"发现以下跨独立会话重复、尚未被现有踩坑覆盖的问题（仅候选，需用户确认，未写入记忆）：",
			"Found these problems recurring across independent sessions and not covered by an active pitfall (candidates only; user confirmation required, nothing written to memory):",
		),
	];
	candidates.forEach((candidate, idx) => {
		const dist = Object.entries(candidate.harnesses)
			.sort(([a], [b]) => compareStr(a, b))
			.map(([harness, count]) =>
				t(
					`${harness || "未知来源"} ${count} 场`,
					`${harness || "unknown source"} ${count} ${count === 1 ? "session" : "sessions"}`,
				),
			)
			.join(t("、", ", "));
		const refs = candidate.sessions.map(s => `${s.sessionId}#${s.seq}`).join(t("、", ", "));
		lines.push(t(`${idx + 1}. [项目 ${candidate.project}] ${cleanLine(candidate.error)}`, `${idx + 1}. [project ${candidate.project}] ${cleanLine(candidate.error)}`));
		lines.push(
			t(
				`   独立会话 ${candidate.sessionCount} 场 | 来源分布：${dist} | 原话位置：${refs}`,
				`   ${candidate.sessionCount} independent ${candidate.sessionCount === 1 ? "session" : "sessions"} | sources: ${dist} | message refs: ${refs}`,
			),
		);
	});
	return lines.join("\n");
}

/** Compact history output; commands appear only in explicit error-history queries. */
export function formatErrorHistory(hits: readonly ErrorHistoryHit[]): string {
	if (hits.length === 0) return t("未找到匹配的历史错误记录。", "No matching error history was found.");
	const lines = [
		t(
			`匹配到 ${hits.length} 条历史错误记录（仅按记录顺序展示，不推断处理结果）：`,
			`Found ${hits.length} matching error history ${hits.length === 1 ? "entry" : "entries"} (shown in recorded order only; outcomes are not inferred):`,
		),
	];
	hits.forEach((hit, idx) => {
		lines.push(`${idx + 1}. [${hit.project}] ${cleanLine(hit.error)}`);
		lines.push(
			t(
				`   来源：${hit.sessionId}#${hit.seq} · ${hit.harness || "未知来源"} · 原命令：${cleanLine(hit.command)}（${exitLabel(hit.exitCode)}）`,
				`   Source: ${hit.sessionId}#${hit.seq} · ${hit.harness || "unknown source"} · Original command: ${cleanLine(hit.command)} (${exitLabel(hit.exitCode)})`,
			),
		);
		lines.push(
			t(
				`   重跑：${retryLabel(hit.retry)}；错误再现：${recurrenceLabel(hit.recurrence)}`,
				`   Retry: ${retryLabel(hit.retry)}; recurrence: ${recurrenceLabel(hit.recurrence)}`,
			),
		);
		if (hit.subsequent.length > 0) {
			lines.push(t("   后续：", "   Follow-up:"));
			for (const s of hit.subsequent) {
				lines.push(
					t(
						`   - #${s.seq} [${relationLabel(s.relation)}] ${cleanLine(s.command)}（${exitLabel(s.exitCode)}${s.error ? `；错误：${cleanLine(s.error)}` : "；未记录错误"}${s.errorRecurred ? "；⚠ 相同错误再现" : ""}）`,
						`   - #${s.seq} [${relationLabel(s.relation)}] ${cleanLine(s.command)} (${exitLabel(s.exitCode)}${s.error ? `; error: ${cleanLine(s.error)}` : "; no error recorded"}${s.errorRecurred ? "; ⚠ same error appeared again" : ""})`,
					),
				);
			}
			if (hit.subsequentCount > hit.subsequent.length) {
				const hidden = hit.subsequentCount - hit.subsequent.length;
				lines.push(
					t(
						`   … 另有 ${hidden} 条后续记录未展开`,
						`   … ${hidden} more follow-up ${hidden === 1 ? "record" : "records"} not expanded`,
					),
				);
			}
		}
	});
	return lines.join("\n");
}
