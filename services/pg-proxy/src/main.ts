#!/usr/bin/env node
// Service: pg-proxy. A capability-gated Postgres access broker (serviceId
// `docker/pg-proxy`). It provisions short-lived, {db,role}-scoped endpoint tokens
// over the hub, runs the socket, TCP and WS data-plane fronts that validate those tokens
// and splice to the real backend, and exposes a direct query/execute surface for
// testing. The real database credential lives only in this process.

import { registerServicesToHubWithManagedIdentity } from "@hediet/linkrpc-infra/service";
import { createNodeDebuggerProvider } from "@hediet/linkrpc-node-debugger";
import { BackendResolver, loadConfig } from "./backends";
import { PgProxyBroker } from "./broker";
import type { PgFrontDeps } from "./pgFront";
import { QueryRunner } from "./queryRunner";
import { registerPgProxyService } from "./register";
import { startSocketFront, startTcpFront, startWsFront } from "./servers";
import { pgSocketPath } from "./socketPath";
import { TokenSigner } from "./tokens";

const cfg = loadConfig();
const resolver = new BackendResolver(cfg);
const signer = new TokenSigner();
const runner = new QueryRunner(resolver);
const log = (msg: string): void => console.log(`[pg-proxy] ${msg}`);
const broker = new PgProxyBroker(cfg, resolver, signer, runner, (message) => log(`WARN ${message}`));
const frontDeps: PgFrontDeps = {
	verifyToken: (token) => signer.verify(token),
	resolve: (database) => resolver.resolve(database),
	log,
};
const socketFront =
	cfg.socket === undefined
		? undefined
		: startSocketFront(pgSocketPath(cfg.socket.listenDirectory, cfg.socket.port), frontDeps);
const tcp = startTcpFront(cfg.tcpPort, frontDeps);
const ws = startWsFront(cfg.wsPort, frontDeps);
let shuttingDown = false;
const shutdown = (): void => {
	if (shuttingDown) return;
	shuttingDown = true;
	socketFront?.close();
	tcp.close();
	ws.wss.close();
	ws.httpServer.close();
	void runner.dispose().finally(() => process.exit(0));
};
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);

await registerServicesToHubWithManagedIdentity(async ({ connection, serviceId }) => {
	registerPgProxyService(connection, broker, serviceId);
	log(
		`registered (serviceId=${serviceId}, backend=${cfg.backendHost}:${cfg.backendPort}, ` +
			`socket=${cfg.socket === undefined ? "(none)" : pgSocketPath(cfg.socket.directory, cfg.socket.port)}, ` +
			`advertise=${cfg.advertiseHost === undefined ? "(none)" : `${cfg.advertiseHost}:${cfg.tcpPort}`}, ` +
			`wsUrl=${cfg.wsUrl ?? "(none)"})`,
	);
}, { debuggerProvider: createNodeDebuggerProvider() });
