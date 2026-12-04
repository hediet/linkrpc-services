import { jsonRpcConnectionInterface } from "@hediet/linkrpc-infra/json-rpc/protocol";
import { describe, expect, it } from "vitest";
import { createNodeDebuggerPermission, type NodeDebuggerReference, nodeDebuggerDescriptorMetadata } from "./protocol";

describe("createNodeDebuggerPermission", () => {
	it("limits connectRaw access to the advertised service and target", () => {
		const reference: NodeDebuggerReference = {
			protocol: "cdp",
			serviceId: "test/process/debugger",
			targetId: "42:generation",
		};

		expect(createNodeDebuggerPermission(reference)).toEqual({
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
						protocol: "cdp",
						targetId: reference.targetId,
					},
				},
			},
		});
	});

	it("publishes scalar inspection metadata for the debugger reference", () => {
		const reference: NodeDebuggerReference = {
			protocol: "cdp",
			serviceId: "test/process/debugger",
			targetId: "42:generation",
		};

		expect(nodeDebuggerDescriptorMetadata(reference)).toEqual({
			debuggerProtocol: "cdp",
			debuggerServiceId: reference.serviceId,
			debuggerTargetId: reference.targetId,
		});
	});
});
