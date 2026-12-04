import type { BlobServiceClient } from "./interface";
import type { BlobStore } from "./store";
import type { BlobTokenSigner } from "./tokens";

export class BlobService {
	constructor(
		private readonly _store: BlobStore,
		private readonly _signer: BlobTokenSigner,
		private readonly _directBaseUrl: string,
		private readonly _tokenTtlMs: number,
		private readonly _fallbackMaxBytes: number,
	) {}

	createUpload: BlobServiceClient["createUpload"] = async (params) => {
		const minted = this._signer.mint(
			{
				operation: "upload",
				namespace: params.namespace,
				key: params.key,
				metadata: params.metadata,
				contentType: params.contentType,
				expiresAt: params.expiresAt,
				expectedSha256: params.expectedSha256,
				expectedSize: params.expectedSize,
				canEvict: params.canEvict,
			},
			this._tokenTtlMs,
		);
		return {
			url: `${this._directBaseUrl}/upload?token=${encodeURIComponent(minted.token)}`,
			expiresAt: minted.expiresAt.toISOString(),
		};
	};

	createDownload: BlobServiceClient["createDownload"] = async (params) => {
		const object = await this._store.statObject(params.namespace, params.key);
		if (!object) throw new Error(`blob object not found: ${params.namespace}/${params.key}`);
		const minted = this._signer.mint({ operation: "download", ...params }, this._tokenTtlMs);
		return {
			url: `${this._directBaseUrl}/object?token=${encodeURIComponent(minted.token)}`,
			expiresAt: minted.expiresAt.toISOString(),
		};
	};

	statObject: BlobServiceClient["statObject"] = async (params) => {
		const object = await this._store.statObject(params.namespace, params.key);
		return object ? { object } : {};
	};

	deleteObject: BlobServiceClient["deleteObject"] = async (params) => ({
		existed: await this._store.deleteObject(params.namespace, params.key),
	});

	listObjects: BlobServiceClient["listObjects"] = async (params) => ({
		objects: await this._store.listObjects(params.namespace, params.prefix, params.limit),
	});

	getNamespaceQuota: BlobServiceClient["getNamespaceQuota"] = (params) =>
		this._store.getNamespaceQuota(params.namespace);

	setNamespaceQuota: BlobServiceClient["setNamespaceQuota"] = (params) =>
		this._store.setNamespaceQuota(params.namespace, params.quotaBytes);

	putObjectFallback: BlobServiceClient["putObjectFallback"] = async (params) => {
		const value = Buffer.from(params.base64, "base64");
		if (value.byteLength > this._fallbackMaxBytes)
			throw new Error(`HubRPC fallback limit is ${this._fallbackMaxBytes} bytes`);
		return {
			object: await this._store.putBuffer(params.namespace, params.key, value, {
				metadata: params.metadata,
				contentType: params.contentType,
				expiresAt: params.expiresAt,
				canEvict: params.canEvict,
			}),
		};
	};

	getObjectFallback: BlobServiceClient["getObjectFallback"] = async (params) => {
		const result = await this._store.readObject(params.namespace, params.key, this._fallbackMaxBytes);
		return { object: result.object, base64: result.data.toString("base64") };
	};

	readObjectChunk: BlobServiceClient["readObjectChunk"] = async (params) => {
		if (params.length > this._fallbackMaxBytes) throw new RangeError(`HubRPC chunk limit is ${this._fallbackMaxBytes} bytes`);
		const result = await this._store.readObjectChunk(
			params.namespace, params.key, params.offset, params.length, params.expectedSha256,
		);
		return {
			object: result.object,
			base64: result.data.toString("base64"),
			offset: result.offset,
			byteLength: result.data.byteLength,
			totalSize: result.totalSize,
			complete: result.complete,
		};
	};

	collectGarbage: BlobServiceClient["collectGarbage"] = async () => this._store.collectGarbage();
}
