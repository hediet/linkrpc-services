import { once } from "node:events";
import { describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { connectCdpWebSocketTransport } from "./cdpWebSocketTransport";

describe("connectCdpWebSocketTransport", () => {
	it("forwards parsed JSON frames in both directions", async () => {
		const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
		await once(server, "listening");
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("Expected TCP WebSocket address");
		const serverSocketPromise = once(server, "connection");
		const abort = new AbortController();
		const transport = await connectCdpWebSocketTransport(`ws://127.0.0.1:${address.port}`, abort.signal);
		const [serverSocket] = await serverSocketPromise;

		const receivedByTransport = new Promise<unknown>((resolve) => transport.onMessage(resolve));
		serverSocket.send(JSON.stringify({ id: 1, result: { ok: true } }));
		await expect(receivedByTransport).resolves.toEqual({ id: 1, result: { ok: true } });

		const receivedByServer = once(serverSocket, "message");
		await transport.send({ id: 2, method: "Runtime.enable" });
		const [raw] = await receivedByServer;
		expect(JSON.parse(String(raw))).toEqual({ id: 2, method: "Runtime.enable" });

		transport.close();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});

	it("closes when the HubRPC stream is cancelled", async () => {
		const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
		await once(server, "listening");
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("Expected TCP WebSocket address");
		const abort = new AbortController();
		const transport = await connectCdpWebSocketTransport(`ws://127.0.0.1:${address.port}`, abort.signal);
		const closed = new Promise<string | undefined>((resolve) => transport.onClose(resolve));

		abort.abort();

		await expect(closed).resolves.toBe("cancelled");
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});
});
