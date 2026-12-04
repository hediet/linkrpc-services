import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { Readable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { z } from "zod";
import { fetchBlobUrl, parseUnixSocketUrl, unixSocketBaseUrl } from "./directFetch";
import { blobServiceInterface } from "./interface";
import { BlobService } from "./service";
import type { BlobStore } from "./store";
import { BlobTokenSigner } from "./tokens";

describe("http+unix URLs", () => {
	it("encode the socket path as the host and keep path and query", () => {
		const base = unixSocketBaseUrl("/run/direct/example/hub/ext/blob-service/socket");
		expect(base).toBe("http+unix://%2Frun%2Fdirect%2Fexample%2Fhub%2Fext%2Fblob-service%2Fsocket");
		expect(parseUnixSocketUrl(`${base}/object?token=a%2Bb`)).toEqual({
			socketPath: "/run/direct/example/hub/ext/blob-service/socket",
			path: "/object?token=a%2Bb",
		});
		expect(parseUnixSocketUrl("http://blob-service:8300/object?token=x")).toBeUndefined();
	});

	it("are what the service mints for socket clients, and pass the interface's URL check", async () => {
		const store = { statObject: async () => ({}) } as unknown as BlobStore;
		const base = unixSocketBaseUrl("/run/direct/example/hub/ext/blob-service/socket");
		const service = new BlobService(store, new BlobTokenSigner(), base, 60_000, 1024);
		const upload = await service.createUpload({ namespace: "ns", key: "k" });
		const download = await service.createDownload({ namespace: "ns", key: "k" });
		// The zod schema the interface checks results with (a client rejects a URL it fails).
		const result = blobServiceInterface.members.createUpload.resultSchema as unknown as z.ZodType;
		for (const { url } of [upload, download]) {
			expect(parseUnixSocketUrl(url)?.socketPath).toBe("/run/direct/example/hub/ext/blob-service/socket");
			expect(result.safeParse({ url, expiresAt: upload.expiresAt }).success).toBe(true);
		}
		expect(parseUnixSocketUrl(upload.url)?.path).toMatch(/^\/upload\?token=/);
		expect(parseUnixSocketUrl(download.url)?.path).toMatch(/^\/object\?token=/);
	});
});

describe("fetchBlobUrl", () => {
	// Below the package (not the OS temp folder), short enough for a socket path.
	let directory: string;
	let base: string;
	let server: http.Server;
	const received: { method?: string; url?: string; headers: http.IncomingHttpHeaders; body: string }[] = [];

	beforeAll(async () => {
		directory = fs.mkdtempSync(path.join(process.cwd(), ".sock-"));
		const socketPath = path.join(directory, "socket");
		server = http.createServer(async (request, response) => {
			const chunks: Buffer[] = [];
			for await (const chunk of request) chunks.push(chunk as Buffer);
			received.push({ method: request.method, url: request.url, headers: request.headers, body: Buffer.concat(chunks).toString() });
			if (request.url?.startsWith("/missing")) {
				response.writeHead(404, { "Content-Type": "text/plain" });
				response.end("blob object not found");
				return;
			}
			response.writeHead(request.method === "PUT" ? 201 : 200, {
				"Content-Type": "application/octet-stream",
				"Content-Length": "5",
				ETag: '"sha256-x"',
			});
			response.end(request.method === "HEAD" ? undefined : "hello");
		});
		await new Promise<void>((resolve) => server.listen(socketPath, resolve));
		base = unixSocketBaseUrl(socketPath);
	});

	afterAll(async () => {
		await new Promise<void>((resolve) => server.close(() => resolve()));
		fs.rmSync(directory, { recursive: true, force: true });
	});

	it("downloads over the socket with path, query and headers", async () => {
		const response = await fetchBlobUrl(`${base}/object?token=t%2B1`, { headers: { Range: "bytes=0-4" } });
		expect(response.status).toBe(200);
		expect(response.ok).toBe(true);
		expect(response.headers.get("etag")).toBe('"sha256-x"');
		expect(await response.text()).toBe("hello");
		expect(received.at(-1)).toMatchObject({ method: "GET", url: "/object?token=t%2B1" });
		expect(received.at(-1)?.headers.range).toBe("bytes=0-4");
	});

	it("uploads buffers and streams", async () => {
		const put = await fetchBlobUrl(`${base}/upload?token=u`, { method: "PUT", body: new Uint8Array([104, 105]) });
		expect(put.status).toBe(201);
		await put.arrayBuffer();
		expect(received.at(-1)).toMatchObject({ method: "PUT", url: "/upload?token=u", body: "hi" });
		expect(received.at(-1)?.headers["content-length"]).toBe("2");

		const stream = Readable.toWeb(Readable.from([Buffer.from("str"), Buffer.from("eam")])) as ReadableStream<Uint8Array>;
		const streamed = await fetchBlobUrl(`${base}/upload?token=s`, {
			method: "PUT",
			body: stream,
			duplex: "half",
		} as RequestInit & { duplex: "half" });
		expect(streamed.status).toBe(201);
		await streamed.body?.cancel();
		expect(received.at(-1)).toMatchObject({ method: "PUT", body: "stream" });
	});

	it("returns errors as responses and HEAD without a body", async () => {
		const missing = await fetchBlobUrl(`${base}/missing?token=m`);
		expect(missing.status).toBe(404);
		expect(missing.ok).toBe(false);
		expect(await missing.text()).toBe("blob object not found");

		const head = await fetchBlobUrl(`${base}/object?token=h`, { method: "HEAD" });
		expect(head.status).toBe(200);
		expect(head.body).toBeNull();
	});

	it("fails when the socket is not mounted here", async () => {
		await expect(fetchBlobUrl(`${unixSocketBaseUrl(path.join(directory, "absent"))}/object`)).rejects.toThrow(/ENOENT/);
	});

	it("leaves http(s) URLs to the global fetch", async () => {
		const fake = vi.fn(async () => new Response("network"));
		vi.stubGlobal("fetch", fake);
		try {
			const response = await fetchBlobUrl("http://blob-service:8300/object?token=x", { method: "GET" });
			expect(await response.text()).toBe("network");
			expect(fake).toHaveBeenCalledWith("http://blob-service:8300/object?token=x", { method: "GET" });
		} finally {
			vi.unstubAllGlobals();
		}
	});
});
