// The broker: turns access requests into scoped tokens + connect candidates, and
// backs the direct query/execute surface. Pure logic (no I/O beyond the pooled
// query runner) so it is straightforward to unit-test.

import type { BackendResolver, ProxyConfig } from "./backends";
import type { AccessResult, Endpoint, EndpointOffer } from "./interface";
import type { QueryRunner } from "./queryRunner";
import type { TokenSigner } from "./tokens";

export class BrokerError extends Error {}

export class PgProxyBroker {
	constructor(
		private readonly _cfg: ProxyConfig,
		private readonly _resolver: BackendResolver,
		private readonly _signer: TokenSigner,
		private readonly _runner: QueryRunner,
		private readonly _warn: (msg: string) => void = () => {},
	) {}

	requestAccess(args: { db: string; role?: string; offer: EndpointOffer; ttlSeconds?: number }): AccessResult {
		if (!this._resolver.isAllowed(args.db)) {
			throw new BrokerError(`database "${args.db}" is not available`);
		}
		const ttl = Math.min(args.ttlSeconds ?? this._cfg.defaultTtlSeconds, this._cfg.maxTtlSeconds);
		const { token, expiresAt } = this._signer.mint({
			db: args.db,
			...(args.role !== undefined ? { role: args.role } : {}),
			ttlSeconds: ttl,
		});

		const candidates: Endpoint[] = [];
		// Server preference: the direct socket first (a `tcp` candidate whose host is
		// its directory, in libpq's convention; it works only where the caller mounts
		// it), then direct TCP (cheapest over a network), wss as the universal
		// fallback. The client probes to find what it can reach.
		if (args.offer.transparentTcp) {
			const socket = this._cfg.socket;
			if (socket !== undefined) {
				candidates.push({
					kind: "tcp",
					host: socket.directory,
					port: socket.port,
					user: args.db,
					database: args.db,
					sslMode: "disable",
				});
			}
			if (this._cfg.advertiseHost !== undefined) {
				candidates.push({
					kind: "tcp",
					host: this._cfg.advertiseHost,
					port: this._cfg.tcpPort,
					user: args.db,
					database: args.db,
					sslMode: "disable",
				});
			}
		}
		if (args.offer.pgOverWs) {
			if (this._cfg.wsUrl) {
				candidates.push({
					kind: "pgOverWs",
					url: this._cfg.wsUrl,
					user: args.db,
					database: args.db,
				});
			} else {
				// The caller wanted the ws fallback but this broker has no public
				// URL to advertise. Surface it — silently dropping the fallback is
				// exactly what hides a broken direct-TCP path.
				this._warn(
					`pgOverWs offered for db="${args.db}" but PGPROXY_WS_URL is unset; no ws candidate advertised`,
				);
			}
		}
		if (candidates.length === 0) {
			throw new BrokerError("no offered transport can be satisfied by this broker");
		}
		return { candidates, token, expiresAt };
	}

	/** List the logical databases this proxy will broker. */
	listDatabases(): { databases: string[]; unrestricted: boolean } {
		return this._resolver.listDatabases();
	}

	query(args: { db: string; sql: string; params?: unknown[] }): Promise<AccessQueryResult> {
		if (!this._resolver.isAllowed(args.db)) throw new BrokerError(`database "${args.db}" is not available`);
		return this._runner.query(args.db, args.sql, args.params ?? []);
	}

	execute(args: { db: string; sql: string; params?: unknown[] }): Promise<{ rowCount: number }> {
		if (!this._resolver.isAllowed(args.db)) throw new BrokerError(`database "${args.db}" is not available`);
		return this._runner.execute(args.db, args.sql, args.params ?? []);
	}
}

interface AccessQueryResult {
	fields: { name: string; dataTypeId?: number }[];
	rows: Record<string, unknown>[];
	rowCount: number;
}
