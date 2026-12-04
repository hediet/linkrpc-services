// Direct blob URLs. `createUpload` and `createDownload` mint an http(s) URL when the blob
// service is configured with a base URL reachable over a network, and otherwise a URL on its
// direct Unix socket: `http+unix://<URI-encoded socket path>/<path>?<query>`, whose socket
// (`/run/direct/<service id>/socket`) exists only in containers that mount the service's socket
// volume. `fetchBlobUrl` fetches both; Node's `fetch` knows no Unix sockets.

import * as http from "node:http";
import { Readable } from "node:stream";

const unixSocketProtocol = "http+unix:";

/** The base URL of an HTTP server on the Unix socket `socketPath`. */
export function unixSocketBaseUrl(socketPath: string): string {
	return `http+unix://${encodeURIComponent(socketPath)}`;
}

/** The socket and request path of an `http+unix:` URL; undefined for any other URL. */
export function parseUnixSocketUrl(url: string | URL): { socketPath: string; path: string } | undefined {
	const parsed = typeof url === "string" ? new URL(url) : url;
	if (parsed.protocol !== unixSocketProtocol) return undefined;
	return { socketPath: decodeURIComponent(parsed.hostname), path: `${parsed.pathname || "/"}${parsed.search}` };
}

/** `fetch` for minted blob URLs: http(s) through the global `fetch`, `http+unix:` over the socket. */
export function fetchBlobUrl(input: string | URL, init: RequestInit = {}): Promise<Response> {
	const target = parseUnixSocketUrl(input);
	if (target === undefined) return globalThis.fetch(input, init);
	return fetchOverSocket(target, init);
}

const nullBodyStatuses = new Set([101, 103, 204, 205, 304]);

function fetchOverSocket(target: { socketPath: string; path: string }, init: RequestInit): Promise<Response> {
	const method = (init.method ?? "GET").toUpperCase();
	const headers: Record<string, string> = { host: "localhost" };
	new Headers(init.headers).forEach((value, name) => {
		headers[name] = value;
	});
	const body = requestBody(init.body);
	if (body instanceof Uint8Array && headers["content-length"] === undefined) {
		headers["content-length"] = String(body.byteLength);
	}
	const signal = init.signal ?? undefined;
	return new Promise<Response>((resolve, reject) => {
		if (signal?.aborted) {
			reject(signal.reason);
			return;
		}
		const request = http.request({ socketPath: target.socketPath, path: target.path, method, headers }, (response) => {
			const responseHeaders = new Headers();
			for (const [name, value] of Object.entries(response.headers)) {
				if (value === undefined) continue;
				for (const item of Array.isArray(value) ? value : [value]) responseHeaders.append(name, item);
			}
			const status = response.statusCode ?? 502;
			const hasBody = method !== "HEAD" && !nullBodyStatuses.has(status);
			if (!hasBody) response.resume();
			resolve(
				new Response(hasBody ? (Readable.toWeb(response) as unknown as ReadableStream<Uint8Array>) : null, {
					status,
					statusText: response.statusMessage,
					headers: responseHeaders,
				}),
			);
		});
		request.on("error", reject);
		signal?.addEventListener("abort", () => request.destroy(signal.reason), { once: true });
		if (body === undefined) request.end();
		else if (body instanceof Uint8Array) request.end(body);
		else {
			body.on("error", (error) => request.destroy(error));
			body.pipe(request);
		}
	});
}

function requestBody(body: RequestInit["body"]): Uint8Array | Readable | undefined {
	if (body === undefined || body === null) return undefined;
	if (typeof body === "string") return Buffer.from(body);
	if (body instanceof Uint8Array) return body;
	if (body instanceof ArrayBuffer) return new Uint8Array(body);
	if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
	if (body instanceof Readable) return body;
	if (body instanceof ReadableStream) {
		return Readable.fromWeb(body as Parameters<typeof Readable.fromWeb>[0]);
	}
	if (body instanceof Blob) {
		return Readable.fromWeb(body.stream() as Parameters<typeof Readable.fromWeb>[0]);
	}
	throw new TypeError("fetchBlobUrl: unsupported request body over a Unix socket");
}
