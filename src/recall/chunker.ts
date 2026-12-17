import { tokenizeTextForIndex } from "../core/text.ts";

export interface MessageChunk {
	chunkIdx: number;
	charOffset: number;
	content: string;
	searchTokens: string;
}

const DEFAULT_CHUNK_CHARS = 1000;
const DEFAULT_OVERLAP_CHARS = 120;
const SINGLE_CHUNK_THRESHOLD = 1200;

/** Snap an index backwards so we never bisect a UTF-16 surrogate pair. */
function safeUtf16Boundary(text: string, idx: number): number {
	if (idx <= 0) return 0;
	if (idx >= text.length) return text.length;
	const code = text.charCodeAt(idx);
	if (code >= 0xdc00 && code <= 0xdfff) return idx - 1;
	return idx;
}

/**
 * Find the cleanest structural break point near `targetEnd` within `[minEnd, maxEnd]`:
 * prefers paragraph breaks (`\n\n`), then markdown headings / code fence starts,
 * then single newlines, then sentence endings, then whitespace.
 */
function findBreakOffset(text: string, start: number, targetEnd: number): number {
	const maxEnd = Math.min(text.length, targetEnd + 160);
	const minEnd = Math.min(text.length, start + Math.floor((targetEnd - start) * 0.55));
	if (maxEnd >= text.length) return text.length;

	const window = text.slice(minEnd, maxEnd);
	const preferFrom = Math.max(0, targetEnd - minEnd);

	const pickClosest = (pattern: RegExp): number | null => {
		let best: number | null = null;
		let bestDist = Infinity;
		for (const m of window.matchAll(pattern)) {
			const pos = (m.index ?? 0) + m[0].length;
			const dist = Math.abs(pos - preferFrom);
			if (dist < bestDist) {
				bestDist = dist;
				best = minEnd + pos;
			}
		}
		return best;
	};

	const byPara = pickClosest(/\n{2,}/g);
	if (byPara !== null) return safeUtf16Boundary(text, byPara);

	const byLine = pickClosest(/\n/g);
	if (byLine !== null) return safeUtf16Boundary(text, byLine);

	const bySentence = pickClosest(/[。！？.!?]\s*/g);
	if (bySentence !== null) return safeUtf16Boundary(text, bySentence);

	const bySpace = pickClosest(/\s+/g);
	if (bySpace !== null) return safeUtf16Boundary(text, bySpace);

	return safeUtf16Boundary(text, targetEnd);
}

/**
 * Split long messages into overlapping structural chunks (~1,000 chars, ~120 char overlap)
 * so BM25 length normalization stays uniform, tail conclusions are never lost, and snippets
 * pinpoint exact matching paragraphs inside multi-KB agent responses.
 */
export function chunkMessageContent(
	content: string,
	maxChunkChars = DEFAULT_CHUNK_CHARS,
	overlapChars = DEFAULT_OVERLAP_CHARS,
): MessageChunk[] {
	const trimmed = content.trim();
	if (!trimmed) return [];

	if (trimmed.length <= Math.max(SINGLE_CHUNK_THRESHOLD, maxChunkChars)) {
		return [
			{
				chunkIdx: 0,
				charOffset: 0,
				content: trimmed,
				searchTokens: tokenizeTextForIndex(trimmed).tokenStream,
			},
		];
	}

	const chunks: MessageChunk[] = [];
	let start = 0;
	let idx = 0;
	while (start < trimmed.length) {
		const targetEnd = Math.min(trimmed.length, start + maxChunkChars);
		const end = targetEnd >= trimmed.length ? trimmed.length : findBreakOffset(trimmed, start, targetEnd);
		const safeEnd = end > start ? end : safeUtf16Boundary(trimmed, Math.min(trimmed.length, start + maxChunkChars));
		const slice = trimmed.slice(start, safeEnd).trim();
		if (slice) {
			chunks.push({
				chunkIdx: idx++,
				charOffset: start,
				content: slice,
				searchTokens: tokenizeTextForIndex(slice).tokenStream,
			});
		}
		if (safeEnd >= trimmed.length) break;
		const nextStart = safeUtf16Boundary(trimmed, Math.max(start + 1, safeEnd - overlapChars));
		start = nextStart > start ? nextStart : safeEnd;
	}
	return chunks;
}

/**
 * Build deterministic, order- and frequency-preserving token stream for CJK + English + code search.
 * Preserved export name for backward compatibility with existing callers/tests.
 */
export function buildBigramIndexText(content: string): string {
	return tokenizeTextForIndex(content).tokenStream;
}
