import { type ChildProcess, fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as inspector from "node:inspector";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isValidServiceId } from "@hediet/linkrpc/hub/common";
import {
	type DebuggerHelperChildMessage,
	type DebuggerHelperConfig,
	type DebuggerHelperParentMessage,
	NODE_DEBUGGER_PROTOCOL,
	NODE_DEBUGGER_SERVICE_SEGMENT,
	type NodeDebuggerHubConnection,
	type NodeDebuggerReference,
} from "./protocol";

const STARTUP_TIMEOUT_MS = 10_000;
const SHUTDOWN_TIMEOUT_MS = 5_000;
const FORCE_SHUTDOWN_TIMEOUT_MS = 2_000;
let helperActive = false;

export interface StartNodeDebuggerHelperOptions {
	readonly parentServiceId: string;
	readonly parentProcessLabel: string;
	readonly hubConnection?: NodeDebuggerHubConnection;
	readonly helperEntrypoint?: string | URL;
	readonly log?: (message: string) => void;
}

export interface NodeDebuggerHelper {
	readonly reference: NodeDebuggerReference;
	readonly closed: Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>;
	dispose(): Promise<void>;
}

/**
 * Opens this process's loopback inspector and starts an independent HubRPC
 * helper that remains responsive while this process is paused.
 */
export async function startNodeDebuggerHelper(options: StartNodeDebuggerHelperOptions): Promise<NodeDebuggerHelper> {
	if (!isValidServiceId(options.parentServiceId) || options.parentServiceId.length === 0) {
		throw new Error(`Invalid parent service ID '${options.parentServiceId}'`);
	}
	if (helperActive) throw new Error("This process already has an active Node debugger helper");
	helperActive = true;

	const serviceId = `${options.parentServiceId}/${NODE_DEBUGGER_SERVICE_SEGMENT}`;
	const reference: NodeDebuggerReference = {
		protocol: NODE_DEBUGGER_PROTOCOL,
		serviceId,
		targetId: `${process.pid}:${randomUUID()}`,
	};
	let ownsInspector = false;
	let child: ChildProcess | undefined;
	try {
		if (!inspector.url()) {
			inspector.open(0, "127.0.0.1", false);
			ownsInspector = true;
		}
		const inspectorUrl = inspector.url();
		if (!inspectorUrl) throw new Error("Node inspector did not publish a WebSocket URL");
		assertLoopbackInspectorUrl(inspectorUrl);

		const helperEntrypoint = resolveHelperEntrypoint(options.helperEntrypoint);
		child = fork(helperEntrypoint, [], {
			env: sanitizedChildEnvironment(),
			execArgv: helperExecArgv(helperEntrypoint),
			serialization: "json",
			stdio: ["ignore", "inherit", "inherit", "ipc"],
		});
		const config: DebuggerHelperConfig = {
			parentProcessId: process.pid,
			parentProcessLabel: options.parentProcessLabel,
			inspectorUrl,
			reference,
			...(options.hubConnection ? { hubConnection: options.hubConnection } : {}),
		};
		await startChild(child, config);
	} catch (error) {
		if (child) await stopChild(child);
		if (ownsInspector) inspector.close();
		helperActive = false;
		throw error;
	}

	options.log?.(`debugger helper ${child.pid ?? "?"} registered ${serviceId} for target ${reference.targetId}`);
	const closed = childExit(child);
	let released = false;
	const release = () => {
		if (released) return;
		released = true;
		if (ownsInspector) inspector.close();
		helperActive = false;
	};
	void closed.then(release);
	let disposed = false;
	return {
		reference,
		closed,
		dispose: async () => {
			if (disposed) return;
			disposed = true;
			try {
				await stopChild(child);
			} finally {
				release();
			}
		},
	};
}

function startChild(child: ChildProcess, config: DebuggerHelperConfig): Promise<void> {
	return new Promise((resolve, reject) => {
		const timeout = setTimeout(() => {
			cleanup();
			reject(new Error(`Node debugger helper did not start within ${STARTUP_TIMEOUT_MS}ms`));
		}, STARTUP_TIMEOUT_MS);
		const cleanup = () => {
			clearTimeout(timeout);
			child.removeListener("message", onMessage);
			child.removeListener("error", failed);
			child.removeListener("exit", exited);
		};
		const onMessage = (message: DebuggerHelperChildMessage) => {
			if (message.type === "ready") {
				cleanup();
				resolve();
			} else if (message.type === "error") {
				cleanup();
				reject(new Error(message.message));
			}
		};
		const failed = (error: Error) => {
			cleanup();
			reject(error);
		};
		const exited = (code: number | null, signal: NodeJS.Signals | null) => {
			cleanup();
			reject(new Error(`Node debugger helper exited before startup (code=${code}, signal=${signal})`));
		};

		child.on("message", onMessage);
		child.once("error", failed);
		child.once("exit", exited);
		child.send({ type: "start", config } satisfies DebuggerHelperParentMessage, (error) => {
			if (error) failed(error);
		});
	});
}

async function stopChild(child: ChildProcess): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) return;
	const exited = childExit(child).then(() => undefined);
	if (child.connected) {
		child.send({ type: "dispose" } satisfies DebuggerHelperParentMessage, (error) => {
			if (error) {
				console.error(`[node-debugger] Could not send debugger shutdown request: ${error.message}`);
			}
		});
	}

	if (await settlesWithin(exited, SHUTDOWN_TIMEOUT_MS)) return;
	child.kill("SIGTERM");
	if (await settlesWithin(exited, FORCE_SHUTDOWN_TIMEOUT_MS)) return;
	child.kill("SIGKILL");
	await exited;
}

function childExit(
	child: ChildProcess,
): Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }> {
	if (child.exitCode !== null || child.signalCode !== null) {
		return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
	}
	return new Promise((resolve) => {
		child.once("exit", (code, signal) => resolve({ code, signal }));
	});
}

function settlesWithin(promise: Promise<void>, timeoutMs: number): Promise<boolean> {
	return new Promise((resolve) => {
		const timeout = setTimeout(() => resolve(false), timeoutMs);
		void promise.then(() => {
			clearTimeout(timeout);
			resolve(true);
		});
	});
}

function sanitizedExecArgv(execArgv: readonly string[]): string[] {
	const result: string[] = [];
	for (let i = 0; i < execArgv.length; i++) {
		const arg = execArgv[i];
		if (/^--(?:inspect|debug)(?:-|=|$)/.test(arg)) {
			if ((arg === "--inspect-port" || arg === "--inspect-publish-uid") && !arg.includes("=")) i++;
			continue;
		}
		result.push(arg);
	}
	return result;
}

function sanitizedChildEnvironment(): NodeJS.ProcessEnv {
	const env = { ...process.env };
	if (env.NODE_OPTIONS) {
		env.NODE_OPTIONS = sanitizedExecArgv(env.NODE_OPTIONS.split(/\s+/)).join(" ");
	}
	return env;
}

function resolveHelperEntrypoint(configured: string | URL | undefined): string {
	if (configured instanceof URL) return fileURLToPath(configured);
	if (configured) return configured;
	return fileURLToPath(new URL("./nodeDebuggerHelperProcess.ts", import.meta.url));
}

function helperExecArgv(helperEntrypoint: string): string[] {
	const args = sanitizedExecArgv(process.execArgv);
	if (!/\.([cm]?ts)$/.test(path.extname(helperEntrypoint))) return args;
	if (!args.some((arg, index) => args[index - 1] === "--import" && arg.includes("tsx"))) {
		args.push("--import", "tsx");
	}
	return args;
}

function assertLoopbackInspectorUrl(inspectorUrl: string): void {
	const hostname = new URL(inspectorUrl).hostname;
	if (hostname !== "127.0.0.1" && hostname !== "localhost" && hostname !== "[::1]" && hostname !== "::1") {
		throw new Error(`Refusing non-loopback Node inspector endpoint '${inspectorUrl}'`);
	}
}
