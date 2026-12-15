import { createRequire } from "node:module";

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

interface SqliteConstructor {
	new (filename: string, options?: { readonly?: boolean; create?: boolean; readwrite?: boolean }): SqlDatabase;
}

interface NodeStatement {
	all(...params: SqlValue[]): unknown[];
	get(...params: SqlValue[]): unknown;
	run(...params: SqlValue[]): { changes: number | bigint; lastInsertRowid: number | bigint };
	setAllowBareNamedParameters(allow: boolean): void;
}

interface NodeSqliteDatabase {
	exec(sql: string): void;
	prepare(sql: string): NodeStatement;
	close(): void;
}

interface NodeSqliteConstructor {
	new (path: string, options?: { readOnly?: boolean; open?: boolean }): NodeSqliteDatabase;
}

const require = createRequire(import.meta.url);

function loadSqlite(): SqliteConstructor {
	if (typeof Bun !== "undefined") {
		const { Database } = require("bun:sqlite") as { Database: SqliteConstructor };
		return Database;
	}
	const { DatabaseSync } = require("node:sqlite") as { DatabaseSync: SqliteConstructor };
	class NodeDatabase implements SqlDatabase {
		private readonly db: NodeSqliteDatabase;

		constructor(filename: string, options?: { readonly?: boolean; create?: boolean; readwrite?: boolean }) {
			const { DatabaseSync } = require("node:sqlite") as { DatabaseSync: NodeSqliteConstructor };
			this.db = new DatabaseSync(filename, {
				readOnly: options?.readonly === true,
				open: options?.create !== false && options?.readwrite !== false,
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
			return (...args: Args) => {
				this.db.exec("BEGIN");
				try {
					const result = fn(...args);
					this.db.exec("COMMIT");
					return result;
				} catch (error) {
					this.db.exec("ROLLBACK");
					throw error;
				}
			};
		}

		close(): void {
			this.db.close();
		}
	}
	return NodeDatabase;
}

/** Load SQLite only after runtime detection so Node never resolves Bun-only modules. */
export const Database: SqliteConstructor = loadSqlite();
