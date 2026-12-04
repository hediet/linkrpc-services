import * as fs from "node:fs";
import * as http from "node:http";
import { pipeline } from "node:stream/promises";
import type { ServiceLogger } from "@hediet/linkrpc-infra/logging";
import type { BlobStore } from "./store";
import { NamespaceQuotaExceededError } from "./store";
import type { BlobTokenSigner } from "./tokens";

export interface BlobHttpServerOptions {
	store: BlobStore;
	signer: BlobTokenSigner;
	logger?: ServiceLogger;
}

export function createBlobHttpServer(options: BlobHttpServerOptions): http.Server {
	return http.createServer((request, response) => {
		void handleRequest(options, request, response).catch((error) => {
			options.logger?.error("blob HTTP request failed", error);
			if (!response.headersSent) response.writeHead(500, { "Content-Type": "text/plain" });
			response.end("internal error");
		});
	});
}

async function handleRequest(
	options: BlobHttpServerOptions,
	request: http.IncomingMessage,
	response: http.ServerResponse,
): Promise<void> {
	const url = new URL(request.url ?? "/", "http://blob-service");
	if (url.pathname === "/health") {
		response.writeHead(200, { "Content-Type": "application/json" });
		response.end('{"ok":true}');
		return;
	}
	const token = url.searchParams.get("token") ?? "";
	if (url.pathname === "/upload" && request.method === "PUT") {
		const claims = options.signer.verify(token, "upload");
		if (!claims) return send(response, 401, "invalid or expired upload token");
		const streamed = await options.store.writeStreamToTemp(request);
		try {
			const object = await options.store.finalize({
				namespace: claims.namespace,
				key: claims.key,
				tempPath: streamed.tempPath,
				metadata: claims.metadata,
				contentType: claims.contentType ?? request.headers["content-type"],
				expiresAt: claims.expiresAt,
				expectedSha256: claims.expectedSha256,
				expectedSize: claims.expectedSize,
				canEvict: claims.canEvict,
			});
			response.writeHead(201, { "Content-Type": "application/json" });
			response.end(JSON.stringify(object));
		} catch (error) {
			send(
				response,
				error instanceof NamespaceQuotaExceededError ? 507 : 400,
				error instanceof Error ? error.message : String(error),
			);
		}
		return;
	}
	if (url.pathname === "/object" && (request.method === "GET" || request.method === "HEAD")) {
		const claims = options.signer.verify(token, "download");
		if (!claims) return send(response, 401, "invalid or expired download token");
		const opened = await options.store.openObject(claims.namespace, claims.key);
		if (!opened) return send(response, 404, "blob object not found");
		const range = parseRange(request.headers.range, opened.object.size);
		if (range === "invalid") {
			response.writeHead(416, { "Content-Range": `bytes */${opened.object.size}` });
			response.end();
			return;
		}
		const headers: http.OutgoingHttpHeaders = {
			"Accept-Ranges": "bytes",
			"Content-Type": opened.object.contentType ?? "application/octet-stream",
			ETag: `"sha256-${opened.object.sha256}"`,
			"Cache-Control": "private, max-age=60",
		};
		if (claims.downloadFileName) {
			headers["Content-Disposition"] = contentDisposition(claims.downloadFileName);
		}
		if (range) {
			headers["Content-Length"] = range.end - range.start + 1;
			headers["Content-Range"] = `bytes ${range.start}-${range.end}/${opened.object.size}`;
			response.writeHead(206, headers);
		} else {
			headers["Content-Length"] = opened.object.size;
			response.writeHead(200, headers);
		}
		if (request.method === "HEAD") {
			response.end();
			return;
		}
		await pipeline(options.store.createReadStream(opened.path, range || undefined), response);
		return;
	}
	send(response, 404, "not found");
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

export function contentDisposition(fileName: string): string {
	const fallback = fileName
		.replace(/[\r\n"\\]/g, "_")
		.replace(/[^\x20-\x7e]/g, "_")
		.slice(0, 255);
	const encoded = encodeURIComponent(fileName).replace(
		/['()*]/g,
		(character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
	);
	return `attachment; filename="${fallback || "download"}"; filename*=UTF-8''${encoded}`;
}

export function parseRange(
	value: string | undefined,
	size: number,
): { start: number; end: number } | "invalid" | undefined {
	if (!value) return undefined;
	const match = /^bytes=(\d*)-(\d*)$/.exec(value);
	if (!match || size <= 0) return "invalid";
	const startText = match[1] ?? "";
	const endText = match[2] ?? "";
	if (!startText && !endText) return "invalid";
	let start: number;
	let end: number;
	if (!startText) {
		const suffix = Number(endText);
		if (!Number.isSafeInteger(suffix) || suffix <= 0) return "invalid";
		start = Math.max(0, size - suffix);
		end = size - 1;
	} else {
		start = Number(startText);
		end = endText ? Number(endText) : size - 1;
		if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) return "invalid";
		end = Math.min(end, size - 1);
	}
	if (start >= size) return "invalid";
	return { start, end };
}

function send(response: http.ServerResponse, status: number, message: string): void {
	response.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" });
	response.end(message);
}
