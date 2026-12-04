// Wires the `PgProxyBroker` onto a hubrpc connection. Two interfaces share the
// `docker/pg-proxy` serviceId: `pg-proxy` (the endpoint broker) and `pg-query`
// (the direct, db-scoped SQL surface). Broker errors become a typed application
// `RpcError` so callers get a clean, structured failure.

import { type LinkRpcConnection, RpcError } from "@hediet/linkrpc";
import { BrokerError, type PgProxyBroker } from "./broker";
import { pgProxyInterface } from "./interface";
import { pgQueryInterface } from "./queryInterface";

export const PG_PROXY_ERROR_CODE = -32070;

async function guard<T>(fn: () => T | Promise<T>): Promise<T> {
	try {
		return await fn();
	} catch (e) {
		if (e instanceof BrokerError) throw new RpcError(e.message, PG_PROXY_ERROR_CODE);
		throw e;
	}
}

export function registerPgProxyService(connection: LinkRpcConnection, broker: PgProxyBroker, serviceId: string): void {
	connection.register(
		pgProxyInterface,
		{
			requestAccess: (params) => guard(() => broker.requestAccess(params)),
			listDatabases: () => guard(() => broker.listDatabases()),
		},
		{ serviceId },
	);

	connection.register(
		pgQueryInterface,
		{
			query: (params) => guard(() => broker.query(params)),
			execute: (params) => guard(() => broker.execute(params)),
		},
		{ serviceId },
	);
}
