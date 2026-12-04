// Wire contract for the pg-proxy service (serviceId `docker/pg-proxy`).
//
// The proxy is a capability-gated Postgres access broker. Instead of handing a
// consumer a raw `postgres://user:password@host/db` (a permanent, unscoped
// credential on a shared network), a consumer asks `requestAccess` for a logical
// database. The broker replies with:
//   - a set of connect *candidates* (ordered by server preference), and
//   - one short-lived, `{db,role}`-scoped bearer token.
//
// The real database credential never leaves the proxy: the consumer presents the
// token as its Postgres password to a proxy *front* (direct TCP on a shared
// network, or a public wss endpoint), which validates the token and splices the
// connection to the real backend using the real credential it alone holds.
//
// The client decides which candidate actually works (it, not the server, knows
// its own network vantage) by probing them — see `./connect.ts`.
//
// `query`/`execute` are a thin, capability-gated admin/testing surface: run a
// statement against a logical database directly through the broker, so the proxy
// can be smoke-tested without standing up a full consumer.

import { defineInterface, type InterfaceClient, requestType } from "@hediet/linkrpc";
import { z } from "zod";

/**
 * Which transports the caller is willing to use. The broker returns candidates
 * only for the kinds set here, in its own preference order (direct TCP first).
 * Adding a transport later (unix socket, pg-over-h2, …) is a new optional flag.
 */
export const zEndpointOffer = z.object({
	/** Direct Postgres TCP to a proxy front the caller can route to (same network). */
	transparentTcp: z.boolean().default(false),
	/** Postgres wire tunneled over a public wss:// endpoint (works anywhere). */
	pgOverWs: z.boolean().default(false),
});
export type EndpointOffer = z.infer<typeof zEndpointOffer>;

/** A single place the caller can connect to. Discriminated by `kind`. */
export const zEndpoint = z.discriminatedUnion("kind", [
	z.object({
		kind: z.literal("tcp"),
		host: z.string(),
		port: z.number().int().positive(),
		/** Postgres user to present (the logical db name); token is the password. */
		user: z.string(),
		database: z.string(),
		sslMode: z.enum(["disable", "require"]).default("disable"),
	}),
	z.object({
		kind: z.literal("pgOverWs"),
		/** wss URL of the proxy's ws front; the token authenticates the handshake. */
		url: z.string(),
		user: z.string(),
		database: z.string(),
	}),
]);
export type Endpoint = z.infer<typeof zEndpoint>;

export const zAccessResult = z.object({
	/** Ordered, most-preferred first. Never empty on success. */
	candidates: z.array(zEndpoint).min(1),
	/** Opaque bearer token; used as the pg password / ws handshake token. */
	token: z.string(),
	/** Epoch ms after which the token (and thus the endpoints) stop working. */
	expiresAt: z.number(),
});
export type AccessResult = z.infer<typeof zAccessResult>;

export const pgProxyInterface = defineInterface(
		{
			id: "pg-proxy",
			description:
				"Capability-gated Postgres access broker: mints short-lived, " +
				"{db,role}-scoped endpoint tokens (the real DB credential stays in the " +
				"proxy). Consumers probe the returned candidates and connect a normal " +
				"Postgres driver with the token as the password.",
		},
		{
			/** Negotiate connect candidates + a scoped token for a logical database. */
			requestAccess: requestType(
				z.object({
					/** Logical database name (maps to a real backend + database server-side). */
					db: z.string().min(1),
					/** Optional least-privilege role hint (recorded in the token; v1 relays as-is). */
					role: z.string().optional(),
					/** Transports the caller can use; the broker returns matching candidates. */
					offer: zEndpointOffer,
					/** Desired token lifetime in seconds; the broker clamps to its max. */
					ttlSeconds: z.number().int().positive().optional(),
				}),
				zAccessResult,
			),

			/** List the logical databases this proxy will broker. */
			listDatabases: requestType(
				z.object({}),
				z.object({
					/** Allowed logical db names. Empty `databases` with `unrestricted:true`
					 *  means any non-empty name is accepted (no allowlist configured). */
					databases: z.array(z.string()),
					unrestricted: z.boolean(),
				}),
			),
		},
	);

export type PgProxyClient = InterfaceClient<typeof pgProxyInterface>;
