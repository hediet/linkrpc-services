#!/usr/bin/env node

import { pgProxyInterface } from "@hediet/linkrpc-pg-proxy";
import { openDatabase } from "@hediet/linkrpc-pg-proxy/connect";
import { InMemoryServiceLogger, parseLogLevel, registerLoggingService } from "@hediet/linkrpc-infra/logging";
import {
	connectionKeyValueStorage,
	registerServicesToHubWithManagedIdentity,
	requestServiceAccessPersistent,
} from "@hediet/linkrpc-infra/service";
import { createNodeDebuggerProvider } from "@hediet/linkrpc-node-debugger";
import { unixSocketBaseUrl } from "./directFetch";
import { createBlobHttpServer, removeStaleSocket } from "./httpServer";
import { registerBlobService } from "./register";
import { BlobService } from "./service";
import { BlobStore } from "./store";
import { BlobTokenSigner } from "./tokens";

const numberFromEnv = (name: string, fallback: number): number => {
	const parsed = Number(process.env[name]);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

await registerServicesToHubWithManagedIdentity(async ({ connection, principal, serviceId }) => {
	const port = numberFromEnv("BLOB_PORT", 8300);
	const dbName = process.env.BLOB_DB ?? "blob_service";
	const dataRoot = process.env.BLOB_DATA_ROOT ?? "/var/lib/blob-service";
	// The direct socket: where this container binds it, and its canonical path in the clients
	// that mount its volume (/run/direct/<service id>/socket), which minted URLs name.
	const socketPath = process.env.BLOB_SOCKET_PATH || undefined;
	const socketListenPath = process.env.BLOB_SOCKET_LISTEN_PATH || socketPath;
	const directBaseUrl = (
		process.env.BLOB_DIRECT_BASE_URL ||
		(socketPath !== undefined ? unixSocketBaseUrl(socketPath) : `http://blob-service:${port}`)
	).replace(/\/+$/, "");
	const logger = new InMemoryServiceLogger({
		service: "blob-service",
		level: parseLogLevel(process.env.BLOB_LOG_LEVEL),
		state: { port, dbName, dataRoot },
	});
	registerLoggingService(connection, logger, serviceId);

	const grant = await requestServiceAccessPersistent({
		connection,
		principal,
		storage: connectionKeyValueStorage(connection),
		cacheKey: "blob-service",
		consumer: {
			name: "blob-service",
			purpose: "Persist blob metadata and ownership in its dedicated PostgreSQL database.",
		},
		dependencies: {
			database: {
				interfaces: [pgProxyInterface.info.id],
				members: [pgProxyInterface.ref.requestAccess],
			},
		},
		duration: "persistent",
		onWarn: (message) => logger.warn(message),
	});
	const databaseGrant = grant.database;
	if (!databaseGrant) throw new Error("blob-service database access request completed without a grant");
	const opened = await openDatabase(connection.get(pgProxyInterface, { serviceId: databaseGrant.serviceId }), {
		db: dbName,
		role: "blob-service",
		offer: { transparentTcp: true, pgOverWs: true },
	});
	const store = new BlobStore(opened.sql, dataRoot, logger);
	await store.initialize();
	const signer = new BlobTokenSigner();
	const service = new BlobService(
		store,
		signer,
		directBaseUrl,
		numberFromEnv("BLOB_TOKEN_TTL_MS", 15 * 60_000),
		numberFromEnv("BLOB_HUB_FALLBACK_MAX_BYTES", 4 * 1024 * 1024),
	);
	registerBlobService(connection, service, serviceId);

	const server = createBlobHttpServer({ store, signer, logger });
	await new Promise<void>((resolve) => server.listen(port, "0.0.0.0", resolve));
	let socketServer: ReturnType<typeof createBlobHttpServer> | undefined;
	if (socketListenPath !== undefined) {
		socketServer = createBlobHttpServer({ store, signer, logger });
		removeStaleSocket(socketListenPath);
		// connect() needs write permission on the socket file: every user of the volume's mount may
		// connect (the URL's token, not the file mode, authorizes).
		await new Promise<void>((resolve) =>
			socketServer!.listen({ path: socketListenPath, readableAll: true, writableAll: true }, resolve),
		);
	}
	logger.info("blob service started", {
		serviceId,
		port,
		socket: socketListenPath ?? null,
		directBaseUrl,
		endpoint: opened.endpoint.kind,
	});

	const gcTimer = setInterval(
		() => {
			void store
				.collectGarbage()
				.then((result) => {
					if (result.deletedObjects || result.deletedBlobs) logger.info("blob garbage collected", result);
				})
				.catch((error) => logger.error("blob garbage collection failed", error));
		},
		numberFromEnv("BLOB_GC_INTERVAL_MS", 60 * 60_000),
	);
	gcTimer.unref();

	const shutdown = (): void => {
		clearInterval(gcTimer);
		socketServer?.close();
		server.close(() => void opened.dispose().finally(() => process.exit(0)));
	};
	process.on("SIGTERM", shutdown);
	process.on("SIGINT", shutdown);
}, { debuggerProvider: createNodeDebuggerProvider() });
