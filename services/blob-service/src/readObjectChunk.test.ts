import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import postgres from "postgres";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_BLOB_READ_CHUNK_BYTES, type BlobObject } from "./interface";
import { BlobService } from "./service";
import { BlobStore } from "./store";
import { BlobTokenSigner } from "./tokens";

describe("readObjectChunk", () => {
	const sql = postgres({ host: "127.0.0.1", max: 1 });
	let directory: string;
	let store: BlobStore;
	let object: BlobObject;
	let bytes: Buffer;
	let file: string;

	beforeEach(async () => {
		directory = await mkdtemp(path.join(os.tmpdir(), "blob-chunks-"));
		file = path.join(directory, "blob");
		bytes = Buffer.alloc(MAX_BLOB_READ_CHUNK_BYTES * 2 + 19, 37);
		bytes[bytes.length - 1] = 99;
		await writeFile(file, bytes);
		object = {
			namespace: "test", key: "large", sha256: createHash("sha256").update(bytes).digest("hex"),
			size: bytes.length, metadata: {}, canEvict: false,
			createdAt: "2026-01-01T00:00:00.000Z", accessedAt: "2026-01-01T00:00:00.000Z",
		};
		store = new BlobStore(sql, directory);
		vi.spyOn(store, "openObject").mockResolvedValue({ object, path: file });
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await rm(directory, { recursive: true });
	});

	it("reconstructs a blob larger than the fallback limit with bounded reads", async () => {
		const chunks: Buffer[] = [];
		let offset = 0;
		do {
			const chunk = await store.readObjectChunk("test", "large", offset, MAX_BLOB_READ_CHUNK_BYTES, object.sha256);
			expect(chunk.offset).toBe(offset);
			expect(chunk.totalSize).toBe(bytes.length);
			expect(chunk.data.length).toBeLessThanOrEqual(MAX_BLOB_READ_CHUNK_BYTES);
			offset += chunk.data.length;
			expect(chunk.complete).toBe(offset === bytes.length);
			chunks.push(chunk.data);
		} while (offset < bytes.length);
		expect(chunks.map(chunk => chunk.length)).toEqual([MAX_BLOB_READ_CHUNK_BYTES, MAX_BLOB_READ_CHUNK_BYTES, 19]);
		const reconstructed = Buffer.concat(chunks);
		expect(reconstructed.equals(bytes)).toBe(true);
		expect(createHash("sha256").update(reconstructed).digest("hex")).toBe(object.sha256);
	});

	it("reads an interior range and returns empty completed chunks at EOF", async () => {
		const chunk = await store.readObjectChunk("test", "large", 3, 8, object.sha256);
		expect({ data: [...chunk.data], offset: chunk.offset, complete: chunk.complete })
			.toEqual({ data: Array(8).fill(37), offset: 3, complete: false });
		const eof = await store.readObjectChunk("test", "large", bytes.length, 8);
		expect({ length: eof.data.length, complete: eof.complete }).toEqual({ length: 0, complete: true });
		await writeFile(file, Buffer.alloc(0));
		vi.mocked(store.openObject).mockResolvedValue({ object: { ...object, size: 0 }, path: file });
		const empty = await store.readObjectChunk("test", "large", 0, 8);
		expect({ length: empty.data.length, complete: empty.complete, totalSize: empty.totalSize })
			.toEqual({ length: 0, complete: true, totalSize: 0 });
	});

	it("rejects invalid ranges before accessing the store", async () => {
		for (const [offset, length] of [[-1, 1], [0.5, 1], [Number.MAX_SAFE_INTEGER + 1, 1], [0, 0], [0, 1.5], [0, MAX_BLOB_READ_CHUNK_BYTES + 1]]) {
			await expect(store.readObjectChunk("test", "large", offset!, length!)).rejects.toThrow(RangeError);
		}
		expect(store.openObject).not.toHaveBeenCalled();
		await expect(store.readObjectChunk("test", "large", bytes.length + 1, 1)).rejects.toThrow(/exceeds blob size/);
	});

	it("rejects missing objects, changed content references and corrupt size metadata", async () => {
		await expect(store.readObjectChunk("test", "large", 0, 1, "a".repeat(64))).rejects.toThrow(/SHA-256 changed/);
		vi.mocked(store.openObject).mockResolvedValue(undefined);
		await expect(store.readObjectChunk("test", "missing", 0, 1)).rejects.toThrow(/not found/);
		vi.mocked(store.openObject).mockResolvedValue({ object: { ...object, size: bytes.length - 1 }, path: file });
		await expect(store.readObjectChunk("test", "large", 0, 1)).rejects.toThrow(/size does not match/);
	});

	it("exposes chunk metadata and honors the configured transport limit", async () => {
		const service = new BlobService(store, new BlobTokenSigner(Buffer.alloc(32, 1)), "http://unused", 60_000, 8);
		await expect(service.readObjectChunk({ namespace: "test", key: "large", offset: bytes.length - 2, length: 8, expectedSha256: object.sha256 }))
			.resolves.toEqual({ object, base64: Buffer.from([37, 99]).toString("base64"), offset: bytes.length - 2, byteLength: 2, totalSize: bytes.length, complete: true });
		await expect(service.readObjectChunk({ namespace: "test", key: "large", offset: 0, length: 9 })).rejects.toThrow(/chunk limit is 8/);
	});
});
