// Pooled `postgres` clients for the direct query/execute testing surface. One
// pool per logical db, lazily created and reused. These use the *real* backend
// credential (the proxy is the credential holder), so this surface is only as
// safe as the capability gating on the `query`/`execute` members.

import postgres from "postgres";
import type { BackendResolver } from "./backends";

interface QueryResult {
	fields: { name: string; dataTypeId?: number }[];
	rows: Record<string, unknown>[];
	rowCount: number;
}

export class QueryRunner {
	private readonly _pools = new Map<string, ReturnType<typeof postgres>>();

	constructor(private readonly _resolver: BackendResolver) {}

	private _pool(db: string): ReturnType<typeof postgres> {
		let pool = this._pools.get(db);
		if (!pool) {
			const target = this._resolver.resolve(db);
			if (!target) throw new Error(`database "${db}" is not available`);
			// A host starting with "/" is a socket directory: postgres-js connects to
			// `<host>/.s.PGSQL.<port>` then.
			pool = postgres({
				host: target.host,
				port: target.port,
				user: target.user,
				database: target.database,
				...(target.password !== undefined ? { password: target.password } : {}),
				max: 4,
				idle_timeout: 30,
			});
			this._pools.set(db, pool);
		}
		return pool;
	}

	async query(db: string, sql: string, params: unknown[] = []): Promise<QueryResult> {
		const pool = this._pool(db);
		// Run inside a READ ONLY transaction so a `query` physically cannot mutate:
		// any INSERT/UPDATE/DELETE/DDL raises `read_only_sql_transaction` (25006).
		const res = (await pool.begin(async (tx) => {
			await tx.unsafe("set transaction read only");
			return tx.unsafe(sql, params as never[]);
		})) as unknown as Iterable<Record<string, unknown>> & {
			columns?: { name: string; type?: number }[];
			count?: number;
		};
		const columns = res.columns ?? [];
		const rows = Array.from(res).map((r) => ({ ...r }));
		return {
			fields: columns.map((c) => ({ name: c.name, ...(c.type !== undefined ? { dataTypeId: c.type } : {}) })),
			rows,
			rowCount: res.count ?? rows.length,
		};
	}

	async execute(db: string, sql: string, params: unknown[] = []): Promise<{ rowCount: number }> {
		const res = await this._pool(db).unsafe(sql, params as never[]);
		return { rowCount: (res as unknown as { count?: number }).count ?? 0 };
	}

	async dispose(): Promise<void> {
		await Promise.all(Array.from(this._pools.values()).map((p) => p.end({ timeout: 5 })));
		this._pools.clear();
	}
}
