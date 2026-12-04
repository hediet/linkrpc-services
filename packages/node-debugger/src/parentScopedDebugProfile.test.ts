import type { JsonRpcTransport } from "@hediet/linkrpc-infra/json-rpc";
import { describe, expect, it, vi } from "vitest";
import { createParentScopedDebugProfile } from "./parentScopedDebugProfile";
import type { DebuggerHelperConfig } from "./protocol";

const config: DebuggerHelperConfig = {
	parentProcessId: 42,
	parentProcessLabel: "test process",
	inspectorUrl: "ws://127.0.0.1:1234/test",
	reference: {
		protocol: "cdp",
		serviceId: "test/process/debugger",
		targetId: "42:generation",
	},
};

describe("createParentScopedDebugProfile", () => {
	it("rejects targets other than the registered parent", async () => {
		const connect = vi.fn();
		const profile = createParentScopedDebugProfile(config, connect);

		await expect(
			profile.openTransport({ protocol: "cdp", targetId: "other" }, new AbortController().signal),
		).rejects.toThrow("is not registered by this helper");
		expect(connect).not.toHaveBeenCalled();
	});

	it("serializes attaches and releases the target when the transport closes", async () => {
		let resolveFirst!: (transport: JsonRpcTransport) => void;
		const firstConnection = new Promise<JsonRpcTransport>((resolve) => {
			resolveFirst = resolve;
		});
		const firstTransport = createTestTransport();
		const secondTransport = createTestTransport();
		const connect = vi.fn().mockReturnValueOnce(firstConnection).mockResolvedValueOnce(secondTransport.transport);
		const profile = createParentScopedDebugProfile(config, connect);
		const params = { protocol: "cdp" as const, targetId: config.reference.targetId };

		const first = profile.openTransport(params, new AbortController().signal);
		await expect(profile.openTransport(params, new AbortController().signal)).rejects.toThrow(
			"already has an active session",
		);

		resolveFirst(firstTransport.transport);
		await expect(first).resolves.toBe(firstTransport.transport);
		firstTransport.close();
		await expect(profile.openTransport(params, new AbortController().signal)).resolves.toBe(
			secondTransport.transport,
		);
	});
});

function createTestTransport(): { readonly transport: JsonRpcTransport; close(): void } {
	const closeListeners = new Set<(reason?: string) => void>();
	let closed = false;
	const close = () => {
		closed = true;
		for (const listener of closeListeners) listener("closed");
	};
	return {
		transport: {
			get closed() {
				return closed;
			},
			send: async () => undefined,
			onMessage: () => ({ dispose: () => undefined }),
			onClose: (listener) => {
				closeListeners.add(listener);
				return { dispose: () => closeListeners.delete(listener) };
			},
			close,
		},
		close,
	};
}
