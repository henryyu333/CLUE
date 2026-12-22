import type { SqlDatabase } from "../core/sqlite.ts";

/**
 * Tells delegated worker sessions apart from the user's own conversations. A session counts as delegated
 * when it ran with `CLUE_ROLE=worker`, or when its opening message contains one of the user's
 * `recall.dispatchedMarkers` (covers sessions recorded before clue tracked roles).
 */
export function loadDispatchCheck(
	db: SqlDatabase,
	markers: readonly string[] = [],
): (sessionId: string, firstUserMsg: string) => boolean {
	const workers = new Set(db.query<{ id: string }>("SELECT session_id AS id FROM session_roles").all().map(row => row.id));
	return (sessionId, firstUserMsg) => workers.has(sessionId) || markers.some(marker => firstUserMsg.includes(marker));
}

/** Keep the user's own conversations first; delegated ones only fill the remaining slots. */
export function ownSessionsFirst<T extends { id: string; first_user_msg: string }>(
	rows: readonly T[],
	isDispatched: (sessionId: string, firstUserMsg: string) => boolean,
	limit: number,
): T[] {
	const own: T[] = [];
	const delegated: T[] = [];
	for (const row of rows) (isDispatched(row.id, row.first_user_msg) ? delegated : own).push(row);
	return [...own, ...delegated].slice(0, limit);
}
