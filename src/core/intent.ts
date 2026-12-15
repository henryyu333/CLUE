export interface IntentSignals {
	isStart: boolean;
	isWrapUp: boolean;
	isExplicitMemoryEdit: boolean;
	isDream: boolean;
}

/**
 * Tight, low-false-positive intent detection.
 * Evaluates negation per clause so mixed sentences ("别记 A，帮我记住 B") still work accurately.
 */
const WRAP_RE = /收尾|收工|\bwrap(?:\s*|-)up\b/i;
const START_RE = /开工|\bkick\s*off\b|\bstart\s+work\b/i;
const DREAM_RE = /做梦整理|记忆体检|体检(?:一下)?(?:个人)?记忆|(?:深度)?整理(?:一下)?(?:个人)?记忆|clue\s+dream/i;
const MEMORY_EDIT_RE =
	/记住|记下|记一下|记进|写进记忆|写入记忆|存进记忆|更新记忆|改(?:一下)?记忆|删(?:掉|除)?.{0,8}记忆|忘掉|撤掉|撤回记忆|回滚记忆|\bremember\b|\bforget\b|clue\s+undo/i;

const NEG_WRAP_RE = /(?:不用|不要|不必|无需|不需要|别|先别|暂不|暂时不)\s*(?:收尾|收工)/;
const NEG_START_RE = /(?:不用|不要|不必|无需|不需要|别|先别|暂不|暂时不)\s*开工/;
const NEG_DREAM_RE = /(?:不用|不要|不必|无需|不需要|别|先别|暂不|暂时不)\s*(?:整理记忆|记忆体检|做梦整理)/;
const NEG_EDIT_RE = /(?:不用|不要|不必|无需|不需要|别|先别|暂不|暂时不)\s*(?:记住|记下|记一下|记进|写入记忆|写进记忆|存进记忆|更新记忆|删|忘掉)/;

/** Phrases where "收尾" is discussed as a topic/phase/habit rather than requested as an action. */
const WRAP_DISCUSS_RE =
	/(?:每次|平时|关于|讨论|聊聊|优化|改进|改造|设计|觉得|感觉|输出|方案|流程|体验|机制|等到?|到了?|留到|放到|(?<!现)在)\s*.{0,8}(?:收尾|收工)|(?:收尾|收工)\s*(?:的时候|时候|时|输出|阶段|环节|流程|体验|方式|才|再|以后|之后|后|以前|之前|前|也|都)/i;
const QUESTION_RE = /[吗呢？?]|什么|为什么|是不是|怎么|难道|要不要|有没有|如何/;

function splitClauses(text: string): string[] {
	return text
		.split(/[，,。！？!?；;\n]+/)
		.map(s => s.trim())
		.filter(Boolean);
}

/** True only when a sentence genuinely asks to wrap up rather than discussing wrap-up. */
function asksToWrapUp(text: string): boolean {
	return text
		.split(/[。！？!?；;\n]+/)
		.some(s => {
			const clean = s.trim();
			if (!clean || !WRAP_RE.test(clean) || NEG_WRAP_RE.test(clean)) return false;
			if (WRAP_DISCUSS_RE.test(clean) || QUESTION_RE.test(clean)) return false;
			// Long paragraphs mentioning 收尾 in passing are almost never a wrap-up command.
			if ([...clean].length > 48) return false;
			return true;
		});
}

function sanitizeForIntent(rawPrompt: string): string {
	return rawPrompt
		.replace(/```[\s\S]*?```/g, " ")
		.replace(/~~~[\s\S]*?~~~/g, " ")
		.replace(/`[^`]*`/g, " ")
		.replace(/[「『“][^」』”]{1,24}[」』”]/g, " ")
		.replace(/["'][^"']{1,24}["']/g, " ")
		.trim();
}

export function classifyPromptIntent(rawPrompt: string): IntentSignals {
	const text = sanitizeForIntent(rawPrompt);
	const none = { isStart: false, isWrapUp: false, isExplicitMemoryEdit: false, isDream: false };
	if (!text) return none;
	const clauses = splitClauses(text);
	const hasPositiveClause = (re: RegExp, negRe: RegExp, allowQuestion = false) =>
		clauses.some(c => re.test(c) && !negRe.test(c) && (allowQuestion || !QUESTION_RE.test(c)));

	return {
		isStart: hasPositiveClause(START_RE, NEG_START_RE),
		isWrapUp: asksToWrapUp(text),
		isDream: hasPositiveClause(DREAM_RE, NEG_DREAM_RE, true),
		isExplicitMemoryEdit: hasPositiveClause(MEMORY_EDIT_RE, NEG_EDIT_RE),
	};
}
