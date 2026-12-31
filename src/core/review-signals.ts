import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, resolve } from "node:path";
import { openRecallDbForRead } from "../recall/db.ts";
import type { CluePaths } from "./config.ts";
import type { MemoryKind, MemoryWithStats } from "./memory-store.ts";
import { t } from "./i18n.ts";
import { isSameOrSubPath } from "./project.ts";
import { redactSecrets } from "./security.ts";
import type { SqlDatabase } from "./sqlite.ts";
import { localDay } from "./text.ts";

/** v0.1.7 advisory review signals for `health` / `dream`; never drive automatic changes. */
export type ReviewSignalType = "version-mismatch" | "implementation-change" | "procedure-requirement";
export const REVIEW_SIGNAL_LABEL: Record<ReviewSignalType, string> = {
	get "version-mismatch"() { return t("版本不一致", "version mismatch"); },
	get "implementation-change"() { return t("实现已变更", "implementation changed"); },
	get "procedure-requirement"() { return t("流程表述待复核", "procedure wording needs review"); },
};
export interface ReviewSignalEvidence {
	source: "manifest" | "git" | "memory" | "recall";
	detail: string;
	path?: string; commit?: string; date?: string;
	role?: "user" | "assistant" | "unknown"; sessionId?: string; seq?: number;
}
export interface ReviewSignal {
	id: number; kind: MemoryKind; scope: string; title: string;
	type: ReviewSignalType; reason: string; evidence: ReviewSignalEvidence[];
}
const ORDER: Record<ReviewSignalType, number> = {
	"version-mismatch": 0, "implementation-change": 1, "procedure-requirement": 2,
};
interface ProjectCtx { root: string; real: string; git: boolean; }
interface CommitInfo { sha: string; date: string; }
interface Manifest { version: { raw: string; parts: number[] } | null; names: Set<string>; }
interface Mention { label: string | null; parts: number[]; raw: string; index: number; }

function clip(text: string, maxLen: number): string {
	const chars = [...redactSecrets(text).replace(/\s+/g, " ").trim()];
	return chars.length <= maxLen ? chars.join("") : `${chars.slice(0, maxLen).join("")}…`;
}
function norm(raw: string): string {
	return raw.trim().toLowerCase().replace(/^@[^/]+\//, "").replace(/\.js$/, "").replace(/[\s._-]+/g, "");
}
function gitExec(cwd: string, args: readonly string[]): string | null {
	try {
		const env: Record<string, string | undefined> = { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" };
		for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY"]) delete env[key];
		const out = execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2000, maxBuffer: 2 * 1024 * 1024, env });
		return out.trim() || null;
	} catch {
		return null;
	}
}
function projectCtx(cwd: string): ProjectCtx | null {
	const root = resolve(cwd);
	try {
		if (!existsSync(root) || !statSync(root).isDirectory()) return null;
		return { root, real: realpathSync(root), git: existsSync(resolve(root, ".git")) };
	} catch {
		return null;
	}
}
/** Project-bound safe read path: rejects absolute/traversal/glob/git-magic paths and symlink escapes. */
function safeRelPath(ctx: ProjectCtx, raw: string): string | null {
	const p = raw.trim().replaceAll("\\", "/");
	if (!p || p.includes("\0") || isAbsolute(p) || /^[A-Za-z]:\//.test(p) || p.startsWith(":") || /[*?[\]{}]/.test(p)) {
		return null;
	}
	const segments = p.split("/").filter(s => s && s !== ".");
	if (segments.length === 0 || segments.includes("..")) return null;
	const rel = segments.join("/");
	const full = resolve(ctx.root, rel);
	if (!isSameOrSubPath(full, ctx.root)) return null;
	try {
		return existsSync(full) && !isSameOrSubPath(realpathSync(full), ctx.real) ? null : rel;
	} catch {
		return null;
	}
}
function readProjectText(ctx: ProjectCtx, rel: string): string | null {
	const safe = safeRelPath(ctx, rel);
	if (!safe) return null;
	try {
		const full = resolve(ctx.root, safe), st = statSync(full);
		return st.isFile() && st.size <= 512 * 1024 ? readFileSync(full, "utf8") : null;
	} catch {
		return null;
	}
}
function parseVersion(raw: string): number[] | null {
	const m = raw.trim().match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?$/);
	return m ? m.slice(1).filter(v => v !== undefined).map(Number) : null;
}
function parseManifestVersion(raw: string): { raw: string; parts: number[] } | null {
	const clean = raw.trim();
	const m = clean.match(/^v?(\d+(?:\.\d+){0,2})(?:[-+][0-9A-Za-z.-]+)?$/);
	if (!m) return null;
	const parts = m[1]!.split(".").map(Number);
	return parts.some(n => !Number.isFinite(n)) ? null : { raw: clip(m[0], 32), parts };
}
function readManifest(ctx: ProjectCtx, projectKey: string): Manifest {
	const names = new Set([norm(projectKey), norm(basename(ctx.root))]);
	const text = readProjectText(ctx, "package.json");
	if (!text) return { version: null, names };
	try {
		const pkg = JSON.parse(text) as Record<string, unknown>;
		if (typeof pkg.name === "string") {
			names.add(norm(pkg.name));
			const unscoped = pkg.name.split("/").pop();
			if (unscoped) names.add(norm(unscoped));
		}
		const version = typeof pkg.version === "string" ? parseManifestVersion(pkg.version) : null;
		if (version) return { version, names };
	} catch {
		// Malformed manifest: skip version checks rather than failing health.
	}
	return { version: null, names };
}
function extractVersionMentions(text: string): Mention[] {
	const out: Mention[] = [];
	const spans: Array<[number, number]> = [];
	const push = (match: RegExpExecArray, label: string | null, versionRaw: string) => {
		const parts = parseVersion(versionRaw);
		if (!parts) return;
		const start = match.index ?? 0;
		const end = start + match[0].length;
		if (spans.some(([s, e]) => start < e && end > s)) return;
		spans.push([start, end]);
		out.push({ label, parts, raw: match[0].trim(), index: start });
	};
	const namedRe =
		/(?<![A-Za-z0-9_@/.-])([A-Za-z@][A-Za-z0-9_./@-]{0,39})(?:[ \t]+(?:版本(?:号)?|version))?[ \t]+v?(\d+(?:\.\d+){0,2})\b/g;
	for (let m = namedRe.exec(text); m; m = namedRe.exec(text)) {
		if (!/^v\d+$/i.test(m[1]!)) push(m, m[1]!, m[2]!);
	}
	const cueRe = /(?:版本(?:号)?|version|ver\.?)\s*(?:[:：=]|为|是|is)?\s*v?(\d+(?:\.\d+){1,2})\b/gi;
	for (let m = cueRe.exec(text); m; m = cueRe.exec(text)) push(m, null, m[1]!);
	const bareVRe = /(?<![A-Za-z0-9_])v(\d+\.\d+(?:\.\d+)?)\b/gi;
	for (let m = bareVRe.exec(text); m; m = bareVRe.exec(text)) push(m, null, m[1]!);
	out.sort((a, b) => a.index - b.index);
	return out;
}
function commitsAfter(ctx: ProjectCtx, rel: string, updatedAt: string, cache: Map<string, CommitInfo[]>): CommitInfo[] {
	const safe = safeRelPath(ctx, rel);
	const updatedMs = Date.parse(updatedAt);
	if (!safe || !ctx.git || !Number.isFinite(updatedMs)) return [];
	let all = cache.get(safe);
	if (!all) {
		const raw = gitExec(ctx.root, ["--literal-pathspecs", "-c", "log.showSignature=false", "log", "-1", "--format=%H%x00%cI", "--", safe]);
		all = (raw ?? "").split(/\r?\n/).flatMap(line => {
			const [sha, date] = line.split("\0");
			return sha && date ? [{ sha, date }] : [];
		});
		cache.set(safe, all);
	}
	return all.filter(c => Date.parse(c.date) > updatedMs);
}
function clauseAround(text: string, index: number): string {
	const isDelimiter = (i: number): boolean => {
		const ch = text[i]!;
		return ch === "。" || ch === "；" || ch === ";" || ch === "，" || ch === "," || ch === "\n" || (ch === "." && /\s/.test(text[i + 1] ?? ""));
	};
	let start = 0;
	for (let i = 0; i < index; i++) if (isDelimiter(i)) start = i + 1;
	let end = text.length;
	for (let i = index; i < text.length; i++) {
		if (isDelimiter(i)) {
			end = i;
			break;
		}
	}
	return text.slice(start, end);
}
const CURRENT_VERSION_CUE = /(?:当前|目前|现在|现行|最新|\b(?:current|currently|latest|now)\b)/i;
const NON_LABEL_WORDS: Record<string, true> = {
	is: true, are: true, was: true, were: true, be: true, been: true, being: true,
	use: true, uses: true, using: true, used: true, with: true, version: true, versions: true,
};
function detectVersionMismatch(m: MemoryWithStats, ctx: ProjectCtx, manifest: Manifest, cache: Map<string, CommitInfo[]>): ReviewSignal | null {
	const current = manifest.version;
	if (!current) return null;
	const text = `${m.title}\n${m.body}${m.boundary ? `\n${m.boundary}` : ""}`;
	for (const mention of extractVersionMentions(text)) {
		const rawKey = mention.label ? norm(mention.label) : "";
		const key = NON_LABEL_WORDS[rawKey] === true ? "" : rawKey;
		const window = text.slice(Math.max(0, mention.index - 48), Math.min(text.length, mention.index + 180)).toLowerCase();
		const nearNorm = norm(window);
		const projectRef = key
			? key === "project" || key === "package" || key === "app" || manifest.names.has(key)
			: [...manifest.names].some(n => n.length >= 4 && nearNorm.includes(n)) ||
				/(?:当前|项目|本项目|应用|软件|package|app|project|current|release)\s*(?:版本|version)/i.test(window);
		if (!projectRef) continue;
		if (!CURRENT_VERSION_CUE.test(clauseAround(text, mention.index))) continue;
		let differs = false;
		for (let i = 0; i < Math.min(mention.parts.length, current.parts.length); i++) {
			if (mention.parts[i] !== current.parts[i]) differs = true;
		}
		if (!differs) continue;
		const evidence: ReviewSignalEvidence[] = [
			{
				source: "manifest",
				path: "package.json",
				detail: t(
					`package.json 当前项目版本为 ${current.raw}`,
					`package.json current project version is ${current.raw}`,
				),
			},
			{ source: "memory", detail: t(`记忆提到「${clip(mention.raw, 80)}」`, `Memory mentions "${clip(mention.raw, 80)}"`) },
			...commitsAfter(ctx, "package.json", m.updated_at, cache).slice(0, 2).map((c): ReviewSignalEvidence => ({
				source: "git", path: "package.json", commit: c.sha, date: c.date,
				detail: t(
					`package.json 在记忆更新后有提交 ${c.sha.slice(0, 7)} (${c.date.slice(0, 10)})`,
					`package.json was committed after the memory update: ${c.sha.slice(0, 7)} (${c.date.slice(0, 10)})`,
				),
			})),
		];
		return {
			id: m.id, kind: m.kind, scope: m.scope, title: m.title, type: "version-mismatch",
			reason: t(
				`记忆引用「${clip(mention.raw, 80)}」，但 package.json 当前项目版本为 ${current.raw}`,
				`Memory cites "${clip(mention.raw, 80)}", but package.json current project version is ${current.raw}`,
			),
			evidence,
		};
	}
	return null;
}
function detectImplementationChange(m: MemoryWithStats, ctx: ProjectCtx, cache: Map<string, CommitInfo[]>): ReviewSignal | null {
	if (!ctx.git || !m.paths?.length) return null;
	const valid = [...new Set(m.paths.map(p => safeRelPath(ctx, p)).filter((p): p is string => p !== null))];
	const changed = valid
		.map(path => ({ path, commits: commitsAfter(ctx, path, m.updated_at, cache) }))
		.filter(item => item.commits.length > 0);
	if (changed.length === 0) return null;
	const shown = changed.slice(0, 3);
	return {
		id: m.id, kind: m.kind, scope: m.scope, title: m.title, type: "implementation-change",
		reason: t(
			`关联实现文件在记忆更新后发生 Git 变更：${shown.map(s => s.path).join("、")}${changed.length > shown.length ? ` 等 ${changed.length} 个文件` : ""}`,
			`Linked implementation files changed in Git after the memory update: ${shown.map(s => s.path).join(", ")}${changed.length > shown.length ? ` and ${changed.length} files in total` : ""}`,
		),
		evidence: [
			{
				source: "memory",
				detail: t(
					`记忆更新于 ${localDay(m.updated_at)}，关联路径：${valid.join(", ")}`,
					`Memory updated on ${localDay(m.updated_at)}, linked paths: ${valid.join(", ")}`,
				),
			},
			...shown.map(({ path, commits }): ReviewSignalEvidence => {
				const latest = commits[0]!;
				return {
					source: "git", path, commit: latest.sha, date: latest.date,
					detail: t(
						`${path} 最近提交：${latest.date.slice(0, 10)} ${latest.sha.slice(0, 7)}`,
						`${path} latest commit: ${latest.date.slice(0, 10)} ${latest.sha.slice(0, 7)}`,
					),
				};
			}),
		],
	};
}
const REQUIREMENT_CUE =
	/(?:以后|今后|每次|每当|一律|始终|总是|永远|必须|务必|禁止|不得|都要|always|never|must|every\s+time|whenever|mandatory|required)/i;
const PROCEDURE_CUE =
	/(?:第[一二三1-3]步|步骤|流程|依次|先.{0,80}?(?:再|然后|接着|最后)|(?:运行|执行|调用|跑|做|进行).{0,8}(?:测试|截图|构建|检查|验证)|(?:测试|截图|构建|检查|验证)(?:一下|一遍|脚本|命令)|打开|点击|截图|安装|构建|提交|推送|重启|清理|\b(?:first\b.{0,100}\bthen\b|step\s*[12]\b|run|execute|click|screenshot|install|build|commit|push|restart|verify)\b)/i;
const ATTRIBUTION_CUE =
	/(?:你|您|用户).{0,16}(?:要求|指定|希望|说过|强调)|you\s+(?:asked|requested|want|specified)|user\s+(?:asked|requested|specified)|per\s+your/i;
function evidenceMessage(db: SqlDatabase | null, evidence: string | undefined, projectKey: string): { role: string; sessionId: string; seq: number; content: string } | null {
	const match = evidence?.match(/([^\s,;，；()\[\]【】]+)#(\d+)/);
	if (!db || !match) return null;
	const ref = match[1]!.trim();
	const seq = Number.parseInt(match[2]!, 10);
	if (ref.length < 4 || seq <= 0 || ref.includes("/") || ref.includes("\\")) return null;
	const sessions = db.query<{ id: string }>(
		`SELECT id FROM sessions WHERE project IN (?, 'global') AND substr(id, 1, length(?)) = ?
		 ORDER BY id = ? DESC LIMIT 2`,
	).all(projectKey, ref, ref, ref);
	if (!sessions.length || (sessions.length > 1 && sessions[0]!.id !== ref)) return null;
	const sessionId = sessions[0]!.id;
	const row = db.query<{ role: string; content: string }>(
		"SELECT role, content FROM messages WHERE session_id = ? AND seq = ?",
	).get(sessionId, seq);
	if (!row || row.role !== "assistant") return null;
	const preceding = db.query<{ content: string }>(
		"SELECT content FROM messages WHERE session_id = ? AND seq < ? AND role = 'user' ORDER BY seq DESC LIMIT 1",
	).get(sessionId, seq);
	if (preceding && REQUIREMENT_CUE.test(preceding.content) && PROCEDURE_CUE.test(preceding.content)) return null;
	return { ...row, sessionId, seq };
}
/** Collect advisory review signals; needs `projectKey` and (for manifest/git checks) `cwd`. */
export function collectReviewSignals(paths: CluePaths, active: readonly MemoryWithStats[], opts: { cwd?: string; projectKey?: string | null } = {}): ReviewSignal[] {
	const projectKey = opts.projectKey?.trim().toLowerCase() ?? "";
	if (!projectKey) return [];
	const ctx = opts.cwd?.trim() ? projectCtx(opts.cwd) : null;
	const out: ReviewSignal[] = [];
	if (ctx) {
		const manifest = readManifest(ctx, projectKey);
		const cache = new Map<string, CommitInfo[]>();
		for (const m of active) {
			if (m.scope.trim().toLowerCase() !== projectKey) continue;
			const version = detectVersionMismatch(m, ctx, manifest, cache);
			if (version) out.push(version);
			const change = detectImplementationChange(m, ctx, cache);
			if (change) out.push(change);
		}
	}
	let db: SqlDatabase | null | undefined;
	try {
		for (const m of active) {
			const scope = m.scope.trim().toLowerCase();
			if (scope !== projectKey && scope !== "global") continue;
			const text = `${m.title}\n${m.body}${m.boundary ? `\n${m.boundary}` : ""}`;
			if (!(REQUIREMENT_CUE.test(text) && PROCEDURE_CUE.test(text))) continue;
			if (db === undefined) {
				try {
					db = existsSync(paths.recallDbPath) ? openRecallDbForRead(paths.recallDbPath) : null;
				} catch {
					db = null;
				}
			}
			const row = evidenceMessage(db, m.evidence, projectKey);
			if (!row) continue;
			if (ATTRIBUTION_CUE.test(row.content) || !PROCEDURE_CUE.test(row.content)) continue;
			out.push({
				id: m.id, kind: m.kind, scope: m.scope, title: m.title, type: "procedure-requirement",
				reason: t(
					"疑似把单次/辅助操作写成长期要求；证据原话来自助手且未见用户明确指定该流程，请复核",
					"May turn a one-off or auxiliary action into a standing requirement; the quoted evidence comes from the assistant and no explicit user request for this procedure was found.",
				),
				evidence: [
					{ source: "memory", detail: t(`记忆表述：${clip(text, 110)}`, `Memory wording: ${clip(text, 110)}`) },
					{
						source: "recall",
						role: "assistant",
						sessionId: row.sessionId,
						seq: row.seq,
						detail: t(
							`证据原话 #${row.seq} 来自助手，请对照当时的用户要求。`,
							`Quoted evidence #${row.seq} comes from the assistant; compare it with the user's request at the time.`,
						),
					},
				],
			});
		}
	} finally {
		db?.close();
	}
	out.sort((a, b) => a.id - b.id || ORDER[a.type] - ORDER[b.type]);
	return out;
}
