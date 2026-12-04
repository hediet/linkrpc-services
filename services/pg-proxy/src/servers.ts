// The data-plane fronts. All feed the same `servePgFront` splice logic:
//   - Socket: a raw Postgres listener on the proxy's direct Unix socket, in a
//             volume its clients on the same machine mount (the direct path).
//   - TCP: a raw Postgres listener for clients on a shared network.
//   - WS:  a WebSocket listener (behind a TLS terminator in prod) whose binary
//          frames carry the Postgres wire bytes — the works-anywhere fallback.

import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import { createWebSocketStream, WebSocketServer } from "ws";
import { type PgFrontDeps, servePgFront } from "./pgFront";

export interface FrontHandles {
	dispose(): void;
}

export function startTcpFront(port: number, deps: PgFrontDeps): net.Server {
	const server = net.createServer((socket) => {
		socket.on("error", () => {
			/* handled in servePgFront teardown */
		});
		void servePgFront(socket, deps);
	});
	server.listen(port, () => deps.log(`tcp front listening on :${port}`));
	return server;
}

export function startSocketFront(socketPath: string, deps: PgFrontDeps): net.Server {
	removeStaleSocket(socketPath);
	const server = net.createServer((socket) => {
		socket.on("error", () => {
			/* handled in servePgFront teardown */
		});
		void servePgFront(socket, deps);
	});
	// connect() needs write permission on the socket file: let every user of the
	// volume's mount connect (the token, not the file mode, authorizes).
	server.listen({ path: socketPath, readableAll: true, writableAll: true }, () =>
		deps.log(`socket front listening on ${socketPath}`),
	);
	return server;
}

/** Remove the socket file a previous run left in the volume; refuse to remove anything else. */
export function removeStaleSocket(socketPath: string): void {
	let stats: fs.Stats;
	try {
		stats = fs.lstatSync(socketPath);
	} catch {
		return;
	}
	if (!stats.isSocket()) throw new Error(`${socketPath} exists and is not a socket`);
	fs.unlinkSync(socketPath);
}

export function startWsFront(port: number, deps: PgFrontDeps): { httpServer: http.Server; wss: WebSocketServer } {
	const httpServer = http.createServer();
	const wss = new WebSocketServer({ server: httpServer });
	wss.on("connection", (ws) => {
		// Treat the socket as a raw Postgres byte stream; auth happens in-band via
		// the token-as-password challenge, identical to the TCP path.
		const duplex = createWebSocketStream(ws);
		duplex.on("error", () => {
			/* handled in servePgFront teardown */
		});
		void servePgFront(duplex, deps);
	});
	httpServer.listen(port, () => deps.log(`ws front listening on :${port}`));
	return { httpServer, wss };
}
