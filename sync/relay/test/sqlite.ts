// node:sqlite standing in for the Durable Object's ctx.storage.sql in tests.
import { DatabaseSync } from "node:sqlite";
import type { Sql, SqlValue } from "../src/core.ts";

export function memorySql(): Sql {
	const db = new DatabaseSync(":memory:");
	let depth = 0;
	return {
		exec(query: string, ...params: SqlValue[]) {
			const stmt = db.prepare(query);
			if (/^\s*(SELECT|WITH|PRAGMA)/i.test(query) || /\bRETURNING\b/i.test(query)) {
				const rows = stmt.all(...params) as Record<string, SqlValue>[];
				return { toArray: () => rows };
			}
			stmt.run(...params);
			return { toArray: () => [] };
		},
		transaction<T>(fn: () => T): T {
			if (depth > 0) return fn();
			depth++;
			db.exec("BEGIN");
			try {
				const out = fn();
				db.exec("COMMIT");
				return out;
			} catch (err) {
				db.exec("ROLLBACK");
				throw err;
			} finally {
				depth--;
			}
		},
	};
}
