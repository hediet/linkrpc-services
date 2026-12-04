// Broker configuration: how logical database names map to a real Postgres
// backend, which dbs are allowed, and what connect candidates to advertise.
// Everything is env-driven so the same image can front different databases.

import { z } from "zod";

/** A resolved real backend for a logical db. The password (if any) stays here. */
export interface BackendTarget {
	/** A host name, or the directory of the backend's Unix socket (see `./socketPath`). */
	host: string;
	port: number;
	/** Real Postgres role the proxy authenticates as (trust today → no password). */
	user: string;
	database: string;
	password?: string;
}

/**
 * The proxy's direct socket: the socket front listens on `<listenDirectory>/.s.PGSQL.<port>`,
 * which clients on the same machine see as `<directory>/.s.PGSQL.<port>` (the canonical
 * `/run/direct/<service id>`, where they mount the socket's volume).
 */
export interface SocketConfig {
	listenDirectory: string;
	directory: string;
	port: number;
}

export interface ProxyConfig {
	/** Real backend host (or socket directory, see `./socketPath`) and port the proxy dials. */
	backendHost: string;
	backendPort: number;
	backendUser: string;
	backendPassword?: string;
	/** Logical dbs this proxy will broker; empty ⇒ allow any. */
	allowedDbs: Set<string>;
	/** Host advertised with `tcpPort` in a `tcp` candidate (how consumers on a shared network
	 *  reach this proxy); none if unset or empty. */
	advertiseHost?: string;
	tcpPort: number;
	/** The direct socket, advertised first to callers offering `transparentTcp`. */
	socket?: SocketConfig;
	/** Public wss URL advertised in the `pgOverWs` candidate, if a ws front runs. */
	wsUrl?: string;
	/** Port the ws front listens on (behind a TLS terminator in prod). */
	wsPort: number;
	/** Default + max token lifetime (seconds). */
	defaultTtlSeconds: number;
	maxTtlSeconds: number;
}

const num = (v: string | undefined, d: number): number => {
	const n = v !== undefined ? Number(v) : NaN;
	return Number.isFinite(n) ? n : d;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ProxyConfig {
	const backendHost = env.PGPROXY_BACKEND_HOST ?? "postgres";
	const backendPort = num(env.PGPROXY_BACKEND_PORT, 5432);
	const backendUser = env.PGPROXY_BACKEND_USER ?? "postgres";
	const backendPassword = env.PGPROXY_BACKEND_PASSWORD || undefined;
	const tcpPort = num(env.PGPROXY_TCP_PORT, 6432);
	const socketDirectory = env.PGPROXY_SOCKET_DIRECTORY || undefined;
	const allowed = (env.PGPROXY_ALLOWED_DBS ?? "")
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
	return {
		backendHost,
		backendPort,
		backendUser,
		backendPassword,
		allowedDbs: new Set(allowed),
		advertiseHost: env.PGPROXY_ADVERTISE_HOST || undefined,
		tcpPort,
		...(socketDirectory !== undefined
			? {
					socket: {
						listenDirectory: env.PGPROXY_SOCKET_LISTEN_DIRECTORY || socketDirectory,
						directory: socketDirectory,
						port: num(env.PGPROXY_SOCKET_PORT, tcpPort),
					},
				}
			: {}),
		wsUrl: env.PGPROXY_WS_URL || undefined,
		wsPort: num(env.PGPROXY_WS_PORT, 6433),
		defaultTtlSeconds: num(env.PGPROXY_DEFAULT_TTL_SECONDS, 3600),
		maxTtlSeconds: num(env.PGPROXY_MAX_TTL_SECONDS, 86_400),
	};
}

export class BackendResolver {
	constructor(private readonly _cfg: ProxyConfig) {}

	/** True iff `db` is brokerable. Empty allowlist ⇒ allow any non-empty name. */
	isAllowed(db: string): boolean {
		if (db.length === 0) return false;
		return this._cfg.allowedDbs.size === 0 || this._cfg.allowedDbs.has(db);
	}

	/** The configured allowlist (empty ⇒ unrestricted). */
	listDatabases(): { databases: string[]; unrestricted: boolean } {
		return {
			databases: Array.from(this._cfg.allowedDbs).sort(),
			unrestricted: this._cfg.allowedDbs.size === 0,
		};
	}

	/** Resolve the real backend for a logical db, or null if not allowed. */
	resolve(db: string): BackendTarget | null {
		if (!this.isAllowed(db)) return null;
		const c = this._cfg;
		return {
			host: c.backendHost,
			port: c.backendPort,
			user: c.backendUser,
			database: db,
			...(c.backendPassword !== undefined ? { password: c.backendPassword } : {}),
		};
	}
}
