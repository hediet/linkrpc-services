#!/usr/bin/env node

import { LinkRpcConnection } from "@hediet/linkrpc";
import { hubFromConnection } from "@hediet/linkrpc/hub/client";
import { isServiceIdUnder } from "@hediet/linkrpc/hub/common";
import { openHubChannel } from "@hediet/linkrpc/node";
import { registerJsonRpcConnectionFactory } from "@hediet/linkrpc-infra/json-rpc";
import { createParentScopedDebugProfile } from "./parentScopedDebugProfile";
import type { DebuggerHelperChildMessage, DebuggerHelperConfig, DebuggerHelperParentMessage } from "./protocol";

const lifecycle = new AbortController();

async function main(): Promise<void> {
	if (!process.send) throw new Error("Node debugger helper requires a parent IPC channel");

	const config = await waitForConfiguration(lifecycle.signal);
	const handleMessage = (message: DebuggerHelperParentMessage) => {
		if (message.type === "dispose") lifecycle.abort();
	};
	const handleDisconnect = () => lifecycle.abort();
	process.on("message", handleMessage);
	process.once("disconnect", handleDisconnect);

	const channel = await openHubChannel(config.hubConnection);
	const connection = new LinkRpcConnection(channel);
	const hub = hubFromConnection(connection);

	try {
		const { grantedServiceIdNamespace } = await hub.getConnectionInfo();
		if (!isServiceIdUnder(config.reference.serviceId, grantedServiceIdNamespace)) {
			throw new Error(
				`Debugger service '${config.reference.serviceId}' is outside granted namespace '${grantedServiceIdNamespace}'`,
			);
		}

		await hub.registerServiceIdNamespace(config.reference.serviceId);
		connection.enableInspection([
			{
				source: "self",
				descriptor: {
					type: "node-debugger-helper",
					label: `${config.parentProcessLabel} debugger`,
					processId: process.pid,
					processType: "node",
					metadata: {
						parentProcessId: config.parentProcessId,
						targetId: config.reference.targetId,
						serviceId: config.reference.serviceId,
						protocol: config.reference.protocol,
					},
				},
			},
		]);

		const factory = registerJsonRpcConnectionFactory({
			connection,
			serviceId: config.reference.serviceId,
			profile: createParentScopedDebugProfile(config),
			signal: lifecycle.signal,
		});
		send({ type: "ready" });
		await Promise.race([new Promise<void>((resolve) => channel.onClose(resolve)), waitForAbort(lifecycle.signal)]);
		await factory.dispose();
	} finally {
		process.removeListener("message", handleMessage);
		process.removeListener("disconnect", handleDisconnect);
		channel.close();
	}
}

function waitForConfiguration(signal: AbortSignal): Promise<DebuggerHelperConfig> {
	return new Promise((resolve, reject) => {
		const cleanup = () => {
			process.removeListener("message", onMessage);
			process.removeListener("disconnect", disconnected);
			signal.removeEventListener("abort", aborted);
		};
		const onMessage = (message: DebuggerHelperParentMessage) => {
			if (message.type !== "start") return;
			cleanup();
			resolve(message.config);
		};
		const disconnected = () => {
			cleanup();
			reject(new Error("Parent disconnected before configuring debugger helper"));
		};
		const aborted = () => {
			cleanup();
			reject(new Error("Debugger helper startup was cancelled"));
		};
		process.on("message", onMessage);
		process.once("disconnect", disconnected);
		signal.addEventListener("abort", aborted, { once: true });
	});
}

function send(message: DebuggerHelperChildMessage): void {
	process.send?.(message);
}

function waitForAbort(signal: AbortSignal): Promise<void> {
	if (signal.aborted) return Promise.resolve();
	return new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
}

process.on("SIGTERM", () => lifecycle.abort());
process.on("SIGINT", () => lifecycle.abort());

main().then(
	() => process.exit(0),
	(error: unknown) => {
		const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
		send({ type: "error", message });
		console.error(`[node-debugger-helper] ${message}`);
		process.exit(1);
	},
);
