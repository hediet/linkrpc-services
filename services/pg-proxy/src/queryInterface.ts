// Wire contract for direct SQL access, served alongside the broker under the
// same serviceId (`docker/pg-proxy`). This is a first-class capability surface,
// not just a test hook: `query` is read-only (runs inside a `READ ONLY`
// transaction, so it physically cannot mutate) and `execute` runs statements.
//
// `db` is a top-level param on every member so a minted capability can PIN it
// (the capability's `params` matcher is a strict named-key allowlist). A consumer
// is therefore granted access to exactly one database. Grant
// `query` alone for a read-only reporting consumer; add `execute` for one that
// must write.

import { defineInterface, type InterfaceClient, requestType } from "@hediet/linkrpc";
import { z } from "zod";

/** A single decoded result column. */
export const zField = z.object({ name: z.string(), dataTypeId: z.number().optional() });

export const zQueryResult = z.object({
	fields: z.array(zField),
	rows: z.array(z.record(z.string(), z.unknown())),
	rowCount: z.number(),
});
export type QueryResult = z.infer<typeof zQueryResult>;

export const pgQueryInterface = defineInterface(
		{
			id: "pg-query",
			description:
				"Direct SQL surface over a broker-fronted Postgres. `query` is " +
				"read-only (READ ONLY transaction); `execute` runs statements. Every " +
				"member is scoped by a top-level `db` so a capability pins one database.",
		},
		{
			/** Run a read-only statement and return rows. Mutations are rejected by PG. */
			query: requestType(
				z.object({
					/** Logical database to run against; pin this in the capability. */
					db: z.string().min(1),
					sql: z.string().min(1),
					/** Positional parameters ($1, $2, …). */
					params: z.array(z.unknown()).optional(),
				}),
				zQueryResult,
			),

			/** Run a read-write statement (DDL/DML) for effect; returns affected rows. */
			execute: requestType(
				z.object({
					db: z.string().min(1),
					sql: z.string().min(1),
					params: z.array(z.unknown()).optional(),
				}),
				z.object({ rowCount: z.number() }),
			),
		},
	);

export type PgQueryClient = InterfaceClient<typeof pgQueryInterface>;
