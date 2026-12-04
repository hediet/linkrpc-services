import type { Permission } from "@hediet/linkrpc";
import { jsonRpcConnectionInterface } from "@hediet/linkrpc-infra/json-rpc/protocol";
import { z } from "zod";

export const NODE_DEBUGGER_PROTOCOL = "cdp";
export const NODE_DEBUGGER_SERVICE_SEGMENT = "debugger";

export interface NodeDebuggerReference {
	readonly protocol: typeof NODE_DEBUGGER_PROTOCOL;
	readonly serviceId: string;
	readonly targetId: string;
}

export interface NodeDebuggerHubConnection {
	readonly endpoint?: string;
	readonly token?: string;
}

export function nodeDebuggerDescriptorMetadata(reference: NodeDebuggerReference): Readonly<Record<string, string>> {
	return {
		debuggerProtocol: reference.protocol,
		debuggerServiceId: reference.serviceId,
		debuggerTargetId: reference.targetId,
	};
}

export const nodeDebuggerConnectParamsSchema = z.strictObject({
	protocol: z.literal(NODE_DEBUGGER_PROTOCOL),
	targetId: z.string().min(1),
});

export type NodeDebuggerConnectParams = z.infer<typeof nodeDebuggerConnectParamsSchema>;

/** Build the exact-target, connect-only permission a debugger consumer requests with duration `"once"`. */
export function createNodeDebuggerPermission(reference: NodeDebuggerReference): Permission {
	return {
		target: {
			serviceId: { exact: reference.serviceId },
			interfaceId: { exact: jsonRpcConnectionInterface.info.id },
			interfaceHash: jsonRpcConnectionInterface.schemaHash,
			members: [{ exact: "connectRaw" }],
		},
		canInvoke: true,
		params: {
			params: {
				exact: {
					protocol: reference.protocol,
					targetId: reference.targetId,
				},
			},
		},
	};
}

export interface DebuggerHelperConfig {
	readonly parentProcessId: number;
	readonly parentProcessLabel: string;
	readonly inspectorUrl: string;
	readonly reference: NodeDebuggerReference;
	readonly hubConnection?: NodeDebuggerHubConnection;
}

export type DebuggerHelperParentMessage =
	| {
			readonly type: "start";
			readonly config: DebuggerHelperConfig;
	  }
	| {
			readonly type: "dispose";
	  };

export type DebuggerHelperChildMessage =
	| {
			readonly type: "ready";
	  }
	| {
			readonly type: "error";
			readonly message: string;
	  };
