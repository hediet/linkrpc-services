import { type JsonValue, RpcError } from "@hediet/linkrpc";
import type { JsonRpcBridgeProfile, JsonRpcTransport } from "@hediet/linkrpc-infra/json-rpc";
import { connectCdpWebSocketTransport } from "./cdpWebSocketTransport";
import { type DebuggerHelperConfig, nodeDebuggerConnectParamsSchema } from "./protocol";

type ConnectTransport = (url: string, signal: AbortSignal) => Promise<JsonRpcTransport>;

export function createParentScopedDebugProfile(
	config: DebuggerHelperConfig,
	connectTransport: ConnectTransport = connectCdpWebSocketTransport,
): JsonRpcBridgeProfile {
	let attached = false;
	return {
		async openTransport(params: JsonValue | undefined, signal: AbortSignal): Promise<JsonRpcTransport> {
			const request = nodeDebuggerConnectParamsSchema.parse(params);
			if (request.targetId !== config.reference.targetId) {
				throw new RpcError(`Debugger target '${request.targetId}' is not registered by this helper`, -32001);
			}
			if (attached) {
				throw new RpcError(`Debugger target '${request.targetId}' already has an active session`, -32002);
			}

			attached = true;
			try {
				const transport = await connectTransport(config.inspectorUrl, signal);
				const closeRegistration = transport.onClose(() => {
					attached = false;
					closeRegistration.dispose();
				});
				return transport;
			} catch (error) {
				attached = false;
				throw error;
			}
		},
	};
}
