import type { JsonValue } from "@hediet/linkrpc";
import type { Disposable, JsonRpcTransport } from "@hediet/linkrpc-infra/json-rpc";
import WebSocket, { type RawData } from "ws";

const CONNECT_TIMEOUT_MS = 10_000;

export async function connectCdpWebSocketTransport(url: string, signal: AbortSignal): Promise<JsonRpcTransport> {
	if (signal.aborted) throw new Error("CDP connection was cancelled");

	const socket = new WebSocket(url);
	await new Promise<void>((resolve, reject) => {
		const timeout = setTimeout(() => {
			cleanup();
			socket.terminate();
			reject(new Error(`CDP WebSocket did not open within ${CONNECT_TIMEOUT_MS}ms`));
		}, CONNECT_TIMEOUT_MS);
		const cleanup = () => {
			clearTimeout(timeout);
			signal.removeEventListener("abort", cancelled);
			socket.removeListener("open", opened);
			socket.removeListener("error", failed);
		};
		const opened = () => {
			cleanup();
			resolve();
		};
		const failed = (error: Error) => {
			cleanup();
			reject(error);
		};
		const cancelled = () => {
			cleanup();
			socket.terminate();
			reject(new Error("CDP connection was cancelled"));
		};

		signal.addEventListener("abort", cancelled, { once: true });
		socket.once("open", opened);
		socket.once("error", failed);
	});

	return new CdpWebSocketTransport(socket, signal);
}

class CdpWebSocketTransport implements JsonRpcTransport {
	readonly #messageListeners = new Set<(frame: JsonValue) => void>();
	readonly #closeListeners = new Set<(reason?: string) => void>();
	readonly #onAbort: () => void;
	#closed = false;
	#closeReason: string | undefined;

	constructor(
		private readonly socket: WebSocket,
		private readonly signal: AbortSignal,
	) {
		this.#onAbort = () => this.close("cancelled");
		signal.addEventListener("abort", this.#onAbort, { once: true });
		socket.on("message", (data) => this.#acceptFrame(data));
		socket.once("close", (_code, reason) => this.#finish(reason.length === 0 ? "remoteClosed" : reason.toString()));
		socket.once("error", (error) => {
			this.#finish(error.message);
			socket.terminate();
		});
	}

	get closed(): boolean {
		return this.#closed;
	}

	send(frame: JsonValue): Promise<void> {
		if (this.#closed || this.socket.readyState !== WebSocket.OPEN) {
			return Promise.reject(new Error(`CDP WebSocket is closed: ${this.#closeReason ?? "closed"}`));
		}
		return new Promise<void>((resolve, reject) => {
			this.socket.send(JSON.stringify(frame), (error) => {
				if (error) reject(error);
				else resolve();
			});
		});
	}

	onMessage(listener: (frame: JsonValue) => void): Disposable {
		this.#messageListeners.add(listener);
		return {
			dispose: () => this.#messageListeners.delete(listener),
		};
	}

	onClose(listener: (reason?: string) => void): Disposable {
		if (this.#closed) {
			queueMicrotask(() => listener(this.#closeReason));
			return { dispose: () => undefined };
		}
		this.#closeListeners.add(listener);
		return {
			dispose: () => this.#closeListeners.delete(listener),
		};
	}

	close(reason = "closed"): void {
		if (this.#closed) return;
		this.#finish(reason);
		if (this.socket.readyState === WebSocket.CONNECTING || this.socket.readyState === WebSocket.OPEN) {
			this.socket.close();
		}
	}

	#acceptFrame(data: RawData): void {
		let frame: JsonValue;
		try {
			frame = JSON.parse(data.toString()) as JsonValue;
		} catch {
			this.#finish("CDP WebSocket sent invalid JSON");
			this.socket.close();
			return;
		}
		for (const listener of this.#messageListeners) listener(frame);
	}

	#finish(reason?: string): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#closeReason = reason;
		this.signal.removeEventListener("abort", this.#onAbort);
		for (const listener of this.#closeListeners) listener(reason);
		this.#closeListeners.clear();
		this.#messageListeners.clear();
	}
}
