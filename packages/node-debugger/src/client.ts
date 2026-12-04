import type { LinkRpcConnection } from "@hediet/linkrpc";
import {
	connectRawJsonRpcTransport,
	type JsonRpcTransport,
	jsonRpcConnectionInterface,
} from "@hediet/linkrpc-infra/json-rpc";
import type { NodeDebuggerReference } from "./protocol";

export function connectNodeDebuggerTransport(
	connection: LinkRpcConnection,
	reference: NodeDebuggerReference,
): Promise<JsonRpcTransport> {
	const service = connection.get(jsonRpcConnectionInterface, {
		serviceId: reference.serviceId,
	});
	return connectRawJsonRpcTransport(service, {
		protocol: reference.protocol,
		targetId: reference.targetId,
	});
}
