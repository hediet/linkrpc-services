#!/usr/bin/env node

/**
 * Docker provenance proxy for `linkrpc-hub serve`.
 *
 * Topology (all sockets are Unix-domain):
 *
 *   service container ──▶ PROXY_LISTEN_ENDPOINT (this proxy listens)
 *                              │  peercred + cgroup + graphb.key label
 *                              │  connectionTokenBinder::bindConnectionToken (control conn)
 *                              ▼
 *                         HUB_UPSTREAM_ENDPOINT (hub's `fromToken` listener)
 *
 * The proxy is spawned by `linkrpc-hub serve` as a `cmd-env` endpoint carrying a
 * `connectionTokenBinder` grant restricted to the machine's extension prefixes,
 * so its control connection (LINKRPC_ENDPOINT/LINKRPC_TOKEN) may mint single-use
 * connection tokens for graphb-managed extension containers. For each
 * accepted container connection it:
 *
 *   1. attests the peer to its container via `SO_PEERPIDFD` + `/proc/<pid>/cgroup`
 *      (race-safe; an un-attestable peer is dropped);
 *   2. derives the identity from the container's `graphb.key` scope label and mints a
 *      single-use token binding the derived identity slot and service namespace;
 *   3. opens an upstream connection to the hub's `fromToken` listener, presenting
 *      that token in the `hubrpc::initialize` handshake (which binds the slot as
 *      the connection's identity + granted serviceId namespace); and
 *   4. splices the two post-handshake transports message-for-message.
 *
 * The token never reaches the container: the proxy both mints and redeems it, so
 * it is a purely hub↔proxy internal credential. Trust reduces to "the hub-spawned
 * proxy only requests the slot it actually attested".
 */

import { chmod } from "node:fs/promises";
import * as net from "node:net";
import {
	type NodeDebuggerHelper,
	nodeDebuggerDescriptorMetadata,
	startNodeDebuggerHelper,
} from "@hediet/linkrpc-node-debugger";
import { resolveContainerForSocket } from "@hediet/linkrpc-docker-provenance";
import { connectTransports, LinkRpcConnection, type IMessageTransport, type InterfaceClient } from "@hediet/linkrpc";
import { hubFromConnection } from "@hediet/linkrpc/hub/client";
import { connectNdjson, openHubChannel } from "@hediet/linkrpc/node";
import { connectionTokenBinderInterface } from "@hediet/linkrpc-hub/hub/server";
import { type NodeSocketTransport, SocketServer } from "@hediet/linkrpc-hub/hub/server/node";
import { deriveContainerIdentity } from "./identity";

/** Socket service containers connect to (this proxy listens here). */
const LISTEN_ENDPOINT = process.env["PROXY_LISTEN_ENDPOINT"] ?? "/run/hub/hub.sock";
/** The hub's `managedIdentity: { mode: "fromToken" }` listener (we dial it). */
const UPSTREAM_ENDPOINT = process.env["HUB_UPSTREAM_ENDPOINT"] ?? "/run/hub/upstream.sock";
/** Docker daemon socket for name/image enrichment of attested containers. */
const DOCKER_SOCKET = process.env["DOCKER_SOCKET"] ?? "/var/run/docker.sock";
const GRAPHB_ROOT_SCOPE = requiredEnvironment("PROXY_GRAPHB_ROOT_SCOPE");
const IDENTITY_SLOT_PREFIX = requiredEnvironment("PROXY_IDENTITY_SLOT_PREFIX");
const SERVICE_ID_PREFIX = requiredEnvironment("PROXY_SERVICE_ID_PREFIX");

/** The hub-side connection-token binder client (`connectionTokenBinder::bindConnectionToken`). */
type ConnectionTokenBinder = InterfaceClient<typeof connectionTokenBinderInterface>;

interface ControlParticipant {
	readonly channel: Awaited<ReturnType<typeof openHubChannel>>;
	readonly binder: ConnectionTokenBinder;
	readonly debuggerHelper: NodeDebuggerHelper;
}

async function main(): Promise<void> {
	const control = await openControlParticipant();
	const server = await SocketServer.start({ endpoint: LISTEN_ENDPOINT });
	// Authorization comes from attested container provenance, not a shared host UID.
	await chmod(LISTEN_ENDPOINT, 0o666);
	server.setConnectionHandler((container) => {
		void handleContainer(container, control.binder).catch((err: unknown) => {
			log(`handler error: ${(err as Error).message}`);
			closeContainer(container);
		});
	});
	log(`listening on ${LISTEN_ENDPOINT}, upstream ${UPSTREAM_ENDPOINT}`);

	let shuttingDown = false;
	const shutdown = async (exitCode: number): Promise<void> => {
		if (shuttingDown) return;
		shuttingDown = true;
		server.dispose();
		await control.debuggerHelper.dispose();
		control.channel.close();
		process.exit(exitCode);
	};
	process.on("SIGTERM", () => void shutdown(0));
	process.on("SIGINT", () => void shutdown(0));
	control.channel.onClose(() => {
		if (!shuttingDown) {
			log("control connection closed");
			void shutdown(1);
		}
	});
	void control.debuggerHelper.closed.then(({ code, signal }) => {
		if (!shuttingDown) {
			log(`debugger helper exited unexpectedly (code=${code}, signal=${signal})`);
			void shutdown(1);
		}
	});
}

function log(line: string): void {
	console.log(`[docker-proxy] ${line}`);
}

function requiredEnvironment(name: string): string {
	const value = process.env[name];
	if (!value) throw new Error(`${name} is required`);
	return value;
}

async function handleContainer(container: NodeSocketTransport, binder: ConnectionTokenBinder): Promise<void> {
	// 1) Attest the peer to its container (race-safe peercred + cgroup).
	const attested = await resolveContainerForSocket(container.socket, {
		dockerSocketPath: DOCKER_SOCKET,
	});
	if ("error" in attested) {
		log(`refusing un-attestable peer: ${attested.error}`);
		closeContainer(container);
		return;
	}
	let identity;
	try {
		identity = deriveContainerIdentity(attested, {
			graphbRootScope: GRAPHB_ROOT_SCOPE,
			identitySlotPrefix: IDENTITY_SLOT_PREFIX,
			serviceIdPrefix: SERVICE_ID_PREFIX,
		});
	} catch (error) {
		log(`refusing container ${attested.id}: ${(error as Error).message}`);
		closeContainer(container);
		return;
	}

	// 2) Mint a single-use token binding the attested slot as both the
	//    connection's managed identity and its granted serviceId namespace.
	let token: string;
	try {
		const minted = await binder.bindConnectionToken({
			identitySlot: identity.identitySlot,
			serviceIdNamespace: identity.serviceIdNamespace,
		});
		token = minted.token;
	} catch (err) {
		log(`mint failed for ${identity.provenancePath}: ${(err as Error).message}`);
		closeContainer(container);
		return;
	}

	// 3) Redeem it upstream, then 4) splice.
	let upstream: { transport: IMessageTransport; socket: net.Socket };
	try {
		upstream = await openUpstream(token);
	} catch (err) {
		log(`upstream connect failed for ${identity.provenancePath}: ${(err as Error).message}`);
		closeContainer(container);
		return;
	}
	log(`bridged ${identity.serviceIdNamespace} (image=${attested.image ?? "?"})`);
	splice(container, upstream.transport, upstream.socket, () => log(`closed ${identity.serviceIdNamespace}`));
}

async function openControlParticipant(): Promise<ControlParticipant> {
	const channel = await openHubChannel();
	let debuggerHelper: NodeDebuggerHelper | undefined;
	try {
		const connection = new LinkRpcConnection(channel);
		const hub = hubFromConnection(connection);
		const { grantedServiceIdNamespace: serviceId } = await hub.getConnectionInfo();
		if (!serviceId) throw new Error("Docker proxy control connection has no granted service ID");
		await hub.registerServiceIdNamespace(serviceId);

		debuggerHelper = await startNodeDebuggerHelper({
			parentServiceId: serviceId,
			parentProcessLabel: "Docker provenance proxy",
			log,
		});
		connection.enableInspection([
			{
				source: "self",
				descriptor: {
					type: "docker-proxy",
					label: "Docker provenance proxy",
					processId: process.pid,
					processType: "node",
					metadata: {
						role: "connection-token-binder",
						serviceId,
						...nodeDebuggerDescriptorMetadata(debuggerHelper.reference),
					},
				},
			},
		]);
		const binder = connection.get(connectionTokenBinderInterface);
		log(`control participant registered ${serviceId}`);
		return { channel, binder, debuggerHelper };
	} catch (error) {
		await debuggerHelper?.dispose();
		channel.close();
		throw error;
	}
}

/**
 * Pump every message between two transports until either underlying socket
 * closes, then tear both down exactly once. `connectTransports` does the
 * message piping; the raw sockets drive lifecycle (IMessageTransport exposes no
 * close event).
 */
function splice(
	container: NodeSocketTransport,
	upstream: IMessageTransport,
	upstreamSocket: net.Socket,
	onDone: () => void,
): void {
	const pipe = connectTransports(container, upstream);
	let done = false;
	const teardown = (): void => {
		if (done) return;
		done = true;
		pipe.dispose();
		closeContainer(container);
		try {
			upstream.dispose();
		} catch {
			/* ignore */
		}
		upstreamSocket.destroy();
		onDone();
	};
	container.onDidClose(teardown);
	upstreamSocket.on("close", teardown);
	upstreamSocket.on("error", teardown);
}

/** Open the per-container upstream transport, presenting `token` in the handshake. */
async function openUpstream(token: string): Promise<{ transport: IMessageTransport; socket: net.Socket }> {
	const socket = net.createConnection(UPSTREAM_ENDPOINT);
	try {
		const { transport } = await connectNdjson({
			input: socket,
			output: socket,
			onClose: () => socket.destroy(),
			initialize: { kind: "client", token },
		});
		return { transport, socket };
	} catch (error) {
		socket.destroy();
		throw error;
	}
}

function closeContainer(container: NodeSocketTransport): void {
	container.socket.destroy();
	try {
		container.dispose();
	} catch {
		/* already closed */
	}
}

main().catch((err: unknown) => {
	log(`fatal: ${(err as Error).stack ?? String(err)}`);
	process.exit(1);
});
