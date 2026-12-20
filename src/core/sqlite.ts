import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

export type SqlValue = string | number | bigint | null | Uint8Array;

export interface SqlStatement<Row = unknown> {
	all(...params: SqlValue[]): Row[];
	get(...params: SqlValue[]): Row | null;
	run(...params: SqlValue[]): { changes: number; lastInsertRowid: number | bigint };
}

export interface SqlDatabase {
	exec(sql: string): unknown;
	query<Row = unknown>(sql: string): SqlStatement<Row>;
	transaction<Args extends unknown[], Result>(fn: (...args: Args) => Result): (...args: Args) => Result;
	close(throwOnError?: boolean): void;
}

export type Database = SqlDatabase;

export interface SqliteOpenOptions {
	readonly?: boolean;
	create?: boolean;
	readwrite?: boolean;
}

interface SqliteConstructor {
	new (filename: string, options?: SqliteOpenOptions): SqlDatabase;
}

interface BunSqliteDatabase {
	readonly inTransaction?: boolean;
	exec(sql: string): unknown;
	query<Row = unknown>(sql: string): SqlStatement<Row>;
	close(throwOnError?: boolean): void;
}

interface BunSqliteConstructor {
	new (filename: string, options?: SqliteOpenOptions): BunSqliteDatabase;
}

interface NodeStatement {
	all(...params: SqlValue[]): unknown[];
	get(...params: SqlValue[]): unknown;
	run(...params: SqlValue[]): { changes: number | bigint; lastInsertRowid: number | bigint };
	setAllowBareNamedParameters(allow: boolean): void;
}

interface NodeSqliteDatabase {
	readonly isTransaction?: boolean;
	exec(sql: string): void;
	prepare(sql: string): NodeStatement;
	close(): void;
}

interface NodeSqliteConstructor {
	new (path: string, options?: { readOnly?: boolean; open?: boolean; timeout?: number }): NodeSqliteDatabase;
}

const require = createRequire(import.meta.url);

function runSavepointTransaction<Args extends unknown[], Result>(
	state: { txDepth: number; spSeq: number },
	exec: (sql: string) => unknown,
	inNativeTx: () => boolean,
	fn: (...args: Args) => Result,
): (...args: Args) => Result {
	return (...args: Args) => {
		const isOuter = state.txDepth === 0 && !inNativeTx();
		const sp = `clue_sp_${++state.spSeq}`;
		exec(isOuter ? "BEGIN IMMEDIATE" : `SAVEPOINT ${sp}`);
		state.txDepth++;
		try {
			const result = fn(...args);
			exec(isOuter ? "COMMIT" : `RELEASE SAVEPOINT ${sp}`);
			return result;
		} catch (error) {
			try {
				if (isOuter) {
					if (inNativeTx()) exec("ROLLBACK");
				} else {
					// SQLite quirk: ROLLBACK TO does not pop the savepoint from the stack.
					exec(`ROLLBACK TO SAVEPOINT ${sp}`);
					exec(`RELEASE SAVEPOINT ${sp}`);
				}
			} catch {
				// Avoid masking the original error if SQLite already auto-rolled back.
			}
			throw error;
		} finally {
			state.txDepth = Math.max(0, state.txDepth - 1);
		}
	};
}

function loadSqlite(): SqliteConstructor {
	if (typeof Bun !== "undefined") {
		const { Database: BunRaw } = require("bun:sqlite") as { Database: BunSqliteConstructor };
		class BunDatabase implements SqlDatabase {
			private readonly db: BunSqliteDatabase;
			private readonly txState = { txDepth: 0, spSeq: 0 };

			constructor(filename: string, options?: SqliteOpenOptions) {
				this.db = new BunRaw(filename, options);
			}

			exec(sql: string): unknown {
				return this.db.exec(sql);
			}

			query<Row = unknown>(sql: string): SqlStatement<Row> {
				return this.db.query<Row>(sql);
			}

			transaction<Args extends unknown[], Result>(fn: (...args: Args) => Result): (...args: Args) => Result {
				return runSavepointTransaction(
					this.txState,
					sql => this.db.exec(sql),
					() => this.db.inTransaction === true,
					fn,
				);
			}

			close(throwOnError?: boolean): void {
				this.db.close(throwOnError);
			}
		}
		return BunDatabase;
	}

	const { DatabaseSync } = require("node:sqlite") as { DatabaseSync: NodeSqliteConstructor };
	class NodeDatabase implements SqlDatabase {
		private readonly db: NodeSqliteDatabase;
		private readonly txState = { txDepth: 0, spSeq: 0 };

		constructor(filename: string, options?: SqliteOpenOptions) {
			const isMemory = filename === ":memory:" || filename === "";
			if (!isMemory && options?.create === false && !existsSync(filename)) {
				throw new Error(`SQLite database does not exist: ${filename}`);
			}
			const readOnly = options?.readonly === true || options?.readwrite === false;
			this.db = new DatabaseSync(filename, {
				readOnly,
				open: true,
				timeout: 5000,
			});
		}

		exec(sql: string): void {
			this.db.exec(sql);
		}

		query<Row = unknown>(sql: string): SqlStatement<Row> {
			const statement = this.db.prepare(sql);
			statement.setAllowBareNamedParameters(true);
			return {
				all: (...params: SqlValue[]) => statement.all(...params) as Row[],
				get: (...params: SqlValue[]) => (statement.get(...params) as Row | undefined) ?? null,
				run: (...params: SqlValue[]) => {
					const result = statement.run(...params);
					return { changes: Number(result.changes), lastInsertRowid: result.lastInsertRowid };
				},
			};
		}

		transaction<Args extends unknown[], Result>(fn: (...args: Args) => Result): (...args: Args) => Result {
			return runSavepointTransaction(
				this.txState,
				sql => this.db.exec(sql),
				() => this.db.isTransaction === true,
				fn,
			);
		}

		close(): void {
			this.db.close();
		}
	}
	return NodeDatabase;
}

/** Load SQLite only after runtime detection so Node never resolves Bun-only modules. */
export const Database: SqliteConstructor = loadSqlite();

/** Single Node+Bun-safe SQLite opener used by recall/log parsers. */
export function openSqlite(path: string, options?: SqliteOpenOptions): SqlDatabase {
	return new Database(path, options);
}

/**
 * Open an external SQLite database strictly read-only without mutating the source directory.
 * Falls back to SQLite URI `?immutable=1` when a WAL-mode database has no `-shm` file on disk
 * (which otherwise throws `SQLITE_CANTOPEN` under `bun:sqlite` read-only opens).
 */
export function openSqliteReadOnlySafe(dbPath: string): SqlDatabase {
	if (!existsSync(dbPath)) {
		throw new Error(`SQLite database does not exist: ${dbPath}`);
	}
	try {
		const db = openSqlite(dbPath, { readonly: true });
		try {
			db.exec("PRAGMA busy_timeout = 3000;");
			db.query("SELECT 1 FROM sqlite_master LIMIT 1").get();
			return db;
		} catch (innerErr) {
			try {
				db.close();
			} catch {
				// ignore close errors
			}
			throw innerErr;
		}
	} catch (firstErr) {
		const msg = firstErr instanceof Error ? firstErr.message : String(firstErr);
		const isWalReadonlyOpenIssue = /unable to open|SQLITE_CANTOPEN|readonly/i.test(msg);
		if (!isWalReadonlyOpenIssue) throw firstErr;
		const uri = `${pathToFileURL(dbPath).href}?immutable=1`;
		const db = openSqlite(uri, { readonly: true });
		try {
			db.query("SELECT 1 FROM sqlite_master LIMIT 1").get();
			return db;
		} catch (uriErr) {
			try {
				db.close();
			} catch {
				// ignore close errors
			}
			throw uriErr;
		}
	}
}
