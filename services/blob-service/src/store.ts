import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { access, mkdir, open, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import type { ServiceLogger } from "@hediet/linkrpc-infra/logging";
import type { Sql, TransactionSql } from "postgres";
import { MAX_BLOB_READ_CHUNK_BYTES, type BlobObject } from "./interface";
import type { BlobMetadata } from "./metadata";

interface ObjectRow {
	namespace: string;
	object_key: string;
	sha256: string;
	size: number;
	content_type: string | null;
	metadata: BlobMetadata;
	created_at: Date;
	accessed_at: Date;
	expires_at: Date | null;
	storage_path: string;
	can_evict: boolean;
}

export interface FinalizeUpload {
	namespace: string;
	key: string;
	tempPath: string;
	metadata?: BlobMetadata;
	contentType?: string;
	expiresAt?: string;
	expectedSha256?: string;
	expectedSize?: number;
	canEvict?: boolean;
}

export interface NamespaceQuota {
	namespace: string;
	quotaBytes: number | null;
	usageBytes: number;
	overQuotaBytes: number;
	evictableBytes: number;
	objectCount: number;
	evictableObjectCount: number;
}

interface NamespaceQuotaRow {
	namespace: string;
	quota_bytes: string | null;
	usage_bytes: string;
	evictable_bytes: string;
	object_count: string;
	evictable_object_count: string;
}

export class NamespaceQuotaExceededError extends Error {}

export interface EvictionCandidate {
	key: string;
	size: number;
}

export class BlobStore {
	readonly tempRoot: string;

	constructor(
		private readonly _sql: Sql,
		private readonly _dataRoot: string,
		private readonly _logger?: ServiceLogger,
	) {
		this.tempRoot = path.join(_dataRoot, "tmp");
	}

	async initialize(): Promise<void> {
		await mkdir(this.tempRoot, { recursive: true });
		await mkdir(path.join(this._dataRoot, "blobs"), { recursive: true });
		await this._sql`
			CREATE TABLE IF NOT EXISTS blobs (
				sha256 text PRIMARY KEY,
				size bigint NOT NULL,
				storage_path text NOT NULL UNIQUE,
				created_at timestamptz NOT NULL DEFAULT now()
			)`;
		await this._sql`
			CREATE TABLE IF NOT EXISTS blob_objects (
				namespace text NOT NULL,
				object_key text NOT NULL,
				blob_sha256 text NOT NULL REFERENCES blobs(sha256),
				content_type text,
				metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
				created_at timestamptz NOT NULL DEFAULT now(),
				accessed_at timestamptz NOT NULL DEFAULT now(),
				expires_at timestamptz,
				can_evict boolean NOT NULL DEFAULT false,
				PRIMARY KEY (namespace, object_key)
			)`;
		await this._sql`
			ALTER TABLE blob_objects
			ADD COLUMN IF NOT EXISTS can_evict boolean NOT NULL DEFAULT false`;
		await this._sql`
			CREATE TABLE IF NOT EXISTS blob_namespace_quotas (
				namespace text PRIMARY KEY,
				quota_bytes bigint NOT NULL CHECK (quota_bytes >= 0),
				updated_at timestamptz NOT NULL DEFAULT now()
			)`;
		await this._sql`
			UPDATE blob_objects
			SET metadata = (metadata #>> '{}')::jsonb
			WHERE jsonb_typeof(metadata) = 'string'`;
		await this
			._sql`CREATE INDEX IF NOT EXISTS blob_objects_expiry_idx ON blob_objects (expires_at) WHERE expires_at IS NOT NULL`;
		await this
			._sql`CREATE INDEX IF NOT EXISTS blob_objects_eviction_idx ON blob_objects (namespace, accessed_at, created_at) WHERE can_evict`;
	}

	createTempPath(): string {
		return path.join(this.tempRoot, randomUUID());
	}

	async writeStreamToTemp(
		source: NodeJS.ReadableStream,
	): Promise<{ tempPath: string; sha256: string; size: number }> {
		const tempPath = this.createTempPath();
		const hash = createHash("sha256");
		let size = 0;
		source.on("data", (chunk: Buffer | string) => {
			const value = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
			hash.update(value);
			size += value.byteLength;
		});
		try {
			await pipeline(source, createWriteStream(tempPath, { flags: "wx" }));
			return { tempPath, sha256: hash.digest("hex"), size };
		} catch (error) {
			await unlink(tempPath).catch(() => undefined);
			throw error;
		}
	}

	async putBuffer(
		namespace: string,
		key: string,
		value: Buffer,
		options: { metadata?: BlobMetadata; contentType?: string; expiresAt?: string; canEvict?: boolean } = {},
	): Promise<BlobObject> {
		const tempPath = this.createTempPath();
		await writeFile(tempPath, value, { flag: "wx" });
		return this.finalize({
			namespace,
			key,
			tempPath,
			...options,
			expectedSha256: createHash("sha256").update(value).digest("hex"),
			expectedSize: value.byteLength,
		});
	}

	async finalize(args: FinalizeUpload): Promise<BlobObject> {
		validateObjectId(args.namespace, args.key);
		const file = await stat(args.tempPath);
		const sha256 = await hashFile(args.tempPath);
		if (args.expectedSize !== undefined && file.size !== args.expectedSize) {
			await unlink(args.tempPath).catch(() => undefined);
			throw new Error(`upload size mismatch: expected ${args.expectedSize}, received ${file.size}`);
		}
		if (args.expectedSha256 !== undefined && sha256 !== args.expectedSha256.toLowerCase()) {
			await unlink(args.tempPath).catch(() => undefined);
			throw new Error(`upload sha256 mismatch: expected ${args.expectedSha256}, received ${sha256}`);
		}

		const relativePath = path.join("blobs", sha256.slice(0, 2), sha256);
		const finalPath = path.join(this._dataRoot, relativePath);
		await mkdir(path.dirname(finalPath), { recursive: true });

		await this._sql.begin(async (sql) => {
			await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`namespace:${args.namespace}`}, 0))`;
			await sql`SELECT pg_advisory_xact_lock(hashtextextended(${sha256}, 0))`;
			let movedTemp = false;
			try {
				let finalFileExists = true;
				try {
					await access(finalPath);
				} catch {
					finalFileExists = false;
				}
				if (finalFileExists) {
					await unlink(args.tempPath);
				} else {
					await rename(args.tempPath, finalPath);
					movedTemp = true;
				}
				await sql`
					INSERT INTO blobs (sha256, size, storage_path)
					VALUES (${sha256}, ${file.size}, ${relativePath})
					ON CONFLICT (sha256) DO NOTHING`;
				await this._enforceQuotaForUpload(sql, args.namespace, args.key, file.size);
				await sql`
					INSERT INTO blob_objects (
						namespace, object_key, blob_sha256, content_type, metadata, expires_at, can_evict
					)
					VALUES (
						${args.namespace},
						${args.key},
						${sha256},
						${args.contentType ?? null},
						${this._sql.json(args.metadata ?? {})},
						${args.expiresAt ? new Date(args.expiresAt) : null},
						${args.canEvict ?? false}
					)
					ON CONFLICT (namespace, object_key) DO UPDATE SET
						blob_sha256 = EXCLUDED.blob_sha256,
						content_type = EXCLUDED.content_type,
						metadata = EXCLUDED.metadata,
						accessed_at = now(),
						expires_at = EXCLUDED.expires_at,
						can_evict = EXCLUDED.can_evict`;
			} catch (error) {
				if (movedTemp) {
					await unlink(finalPath).catch((cleanupError) =>
						this._logger?.warn("failed to remove blob file after database error", {
							sha256,
							error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
						}),
					);
				}
				throw error;
			}
		});
		await this._pruneOrphanRows();
		const object = await this.statObject(args.namespace, args.key);
		if (!object) throw new Error("finalized blob object could not be read back");
		this._logger?.info("blob stored", { namespace: args.namespace, key: args.key, sha256, size: file.size });
		return object;
	}

	async statObject(namespace: string, key: string, touch = false): Promise<BlobObject | undefined> {
		validateObjectId(namespace, key);
		const rows = await this._sql<ObjectRow[]>`
			SELECT o.namespace, o.object_key, b.sha256, b.size, o.content_type, o.metadata,
				o.created_at, o.accessed_at, o.expires_at, b.storage_path, o.can_evict
			FROM blob_objects o
			JOIN blobs b ON b.sha256 = o.blob_sha256
			WHERE o.namespace = ${namespace} AND o.object_key = ${key}
			LIMIT 1`;
		const row = rows[0];
		if (!row) return undefined;
		try {
			await access(path.join(this._dataRoot, row.storage_path));
		} catch (error) {
			this._logger?.error("blob metadata references a missing file", error, {
				namespace,
				key,
				sha256: row.sha256,
			});
			await this.deleteObject(namespace, key);
			return undefined;
		}
		if (touch) {
			await this._sql`
				UPDATE blob_objects SET accessed_at = now()
				WHERE namespace = ${namespace} AND object_key = ${key}`.catch((error) =>
				this._logger?.warn("failed to update blob access time", { error: String(error), namespace, key }),
			);
		}
		return mapObject(row);
	}

	async openObject(namespace: string, key: string): Promise<{ object: BlobObject; path: string } | undefined> {
		const object = await this.statObject(namespace, key, true);
		if (!object) return undefined;
		return { object, path: this.pathForSha(object.sha256) };
	}

	async readObject(namespace: string, key: string, maxBytes: number): Promise<{ object: BlobObject; data: Buffer }> {
		const opened = await this.openObject(namespace, key);
		if (!opened) throw new Error(`blob object not found: ${namespace}/${key}`);
		if (opened.object.size > maxBytes) {
			throw new Error(`blob is ${opened.object.size} bytes; HubRPC fallback limit is ${maxBytes}`);
		}
		return { object: opened.object, data: await readFile(opened.path) };
	}

	async readObjectChunk(
		namespace: string,
		key: string,
		offset: number,
		length: number,
		expectedSha256?: string,
	): Promise<{ object: BlobObject; data: Buffer; offset: number; totalSize: number; complete: boolean }> {
		if (!Number.isSafeInteger(offset) || offset < 0) throw new RangeError("chunk offset must be a nonnegative safe integer");
		if (!Number.isSafeInteger(length) || length < 1 || length > MAX_BLOB_READ_CHUNK_BYTES) {
			throw new RangeError(`chunk length must be between 1 and ${MAX_BLOB_READ_CHUNK_BYTES}`);
		}
		const opened = await this.openObject(namespace, key);
		if (!opened) throw new Error(`blob object not found: ${namespace}/${key}`);
		if (expectedSha256 !== undefined && opened.object.sha256 !== expectedSha256) {
			throw new Error("blob object SHA-256 changed or does not match the expected content");
		}
		const totalSize = opened.object.size;
		if (!Number.isSafeInteger(totalSize) || totalSize < 0) throw new Error("blob size is not a nonnegative safe integer");
		if (offset > totalSize) throw new RangeError(`chunk offset ${offset} exceeds blob size ${totalSize}`);
		const handle = await open(opened.path, "r");
		try {
			if ((await handle.stat()).size !== totalSize) throw new Error("stored blob size does not match its metadata");
			const data = Buffer.alloc(Math.min(length, totalSize - offset));
			let read = 0;
			while (read < data.length) {
				const { bytesRead } = await handle.read(data, read, data.length - read, offset + read);
				if (!bytesRead) throw new Error("stored blob ended before the requested chunk was read");
				read += bytesRead;
			}
			return { object: opened.object, data, offset, totalSize, complete: offset + data.length === totalSize };
		} finally {
			await handle.close();
		}
	}

	async listObjects(namespace: string, prefix = "", limit = 100): Promise<BlobObject[]> {
		validateNamespace(namespace);
		const rows = await this._sql<ObjectRow[]>`
			SELECT o.namespace, o.object_key, b.sha256, b.size, o.content_type, o.metadata,
				o.created_at, o.accessed_at, o.expires_at, b.storage_path, o.can_evict
			FROM blob_objects o
			JOIN blobs b ON b.sha256 = o.blob_sha256
			WHERE o.namespace = ${namespace} AND o.object_key LIKE ${`${escapeLike(prefix)}%`} ESCAPE '\\'
			ORDER BY o.object_key
			LIMIT ${limit}`;
		return rows.map(mapObject);
	}

	async deleteObject(namespace: string, key: string): Promise<boolean> {
		validateObjectId(namespace, key);
		const rows = await this._sql<{ blob_sha256: string }[]>`
			DELETE FROM blob_objects
			WHERE namespace = ${namespace} AND object_key = ${key}
			RETURNING blob_sha256`;
		if (rows.length === 0) return false;
		await this._pruneOrphanRows();
		return true;
	}

	async getNamespaceQuota(namespace: string): Promise<NamespaceQuota> {
		validateNamespace(namespace);
		const rows = await this._sql<NamespaceQuotaRow[]>`
			SELECT
				${namespace}::text AS namespace,
				q.quota_bytes,
				COALESCE(SUM(b.size), 0)::text AS usage_bytes,
				COALESCE(SUM(b.size) FILTER (WHERE o.can_evict), 0)::text AS evictable_bytes,
				COUNT(o.object_key)::text AS object_count,
				COUNT(o.object_key) FILTER (WHERE o.can_evict)::text AS evictable_object_count
			FROM (SELECT ${namespace}::text AS namespace) requested
			LEFT JOIN blob_namespace_quotas q ON q.namespace = requested.namespace
			LEFT JOIN blob_objects o ON o.namespace = requested.namespace
			LEFT JOIN blobs b ON b.sha256 = o.blob_sha256
			GROUP BY q.quota_bytes`;
		const row = rows[0];
		if (!row) throw new Error("failed to read blob namespace quota");
		return mapQuota(row);
	}

	async setNamespaceQuota(
		namespace: string,
		quotaBytes: number | null,
	): Promise<NamespaceQuota & { evictedObjects: number }> {
		validateNamespace(namespace);
		if (quotaBytes !== null && (!Number.isSafeInteger(quotaBytes) || quotaBytes < 0)) {
			throw new Error("namespace quota must be a non-negative safe integer or null");
		}
		const evictedObjects = await this._sql.begin(async (sql) => {
			await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`namespace:${namespace}`}, 0))`;
			if (quotaBytes === null) {
				await sql`DELETE FROM blob_namespace_quotas WHERE namespace = ${namespace}`;
				return 0;
			}
			await sql`
				INSERT INTO blob_namespace_quotas (namespace, quota_bytes, updated_at)
				VALUES (${namespace}, ${quotaBytes}, now())
				ON CONFLICT (namespace) DO UPDATE SET quota_bytes = EXCLUDED.quota_bytes, updated_at = now()`;
			return this._evictToUsage(sql, namespace, quotaBytes, undefined, false);
		});
		await this._pruneOrphanRows();
		return { ...(await this.getNamespaceQuota(namespace)), evictedObjects };
	}

	async collectGarbage(): Promise<{ deletedObjects: number; deletedBlobs: number }> {
		const expired = await this._sql`
			DELETE FROM blob_objects WHERE expires_at IS NOT NULL AND expires_at <= now()`;
		const deletedBlobs = await this._pruneOrphanRows();
		return { deletedObjects: expired.count, deletedBlobs };
	}

	pathForSha(sha256: string): string {
		return path.join(this._dataRoot, "blobs", sha256.slice(0, 2), sha256);
	}

	createReadStream(filePath: string, range?: { start: number; end: number }) {
		return createReadStream(filePath, range);
	}

	private async _pruneOrphanRows(): Promise<number> {
		const candidates = await this._sql<{ sha256: string; storage_path: string }[]>`
			SELECT sha256, storage_path FROM blobs b
			WHERE NOT EXISTS (SELECT 1 FROM blob_objects o WHERE o.blob_sha256 = b.sha256)`;
		let deleted = 0;
		for (const candidate of candidates) {
			deleted += await this._sql.begin(async (sql) => {
				await sql`SELECT pg_advisory_xact_lock(hashtextextended(${candidate.sha256}, 0))`;
				const rows = await sql<{ storage_path: string }[]>`
					DELETE FROM blobs b
					WHERE b.sha256 = ${candidate.sha256}
						AND NOT EXISTS (SELECT 1 FROM blob_objects o WHERE o.blob_sha256 = b.sha256)
					RETURNING b.storage_path`;
				const row = rows[0];
				if (!row) return 0;
				try {
					await unlink(path.join(this._dataRoot, row.storage_path));
				} catch (error) {
					if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
				}
				return 1;
			});
		}
		return deleted;
	}

	private async _enforceQuotaForUpload(
		sql: TransactionSql,
		namespace: string,
		key: string,
		newSize: number,
	): Promise<void> {
		const quotas = await sql<{ quota_bytes: string }[]>`
			SELECT quota_bytes FROM blob_namespace_quotas WHERE namespace = ${namespace} LIMIT 1`;
		const quota = quotas[0];
		if (!quota) return;
		const usages = await sql<{ usage_bytes: string }[]>`
			SELECT COALESCE(SUM(b.size), 0)::text AS usage_bytes
			FROM blob_objects o
			JOIN blobs b ON b.sha256 = o.blob_sha256
			WHERE o.namespace = ${namespace} AND o.object_key <> ${key}`;
		const requiredUsage = Number(usages[0]?.usage_bytes ?? 0) + newSize;
		const quotaBytes = Number(quota.quota_bytes);
		if (requiredUsage <= quotaBytes) return;
		await this._evictToUsage(sql, namespace, quotaBytes - newSize, key);
	}

	private async _evictToUsage(
		sql: TransactionSql,
		namespace: string,
		targetUsage: number,
		excludedKey?: string,
		requireFit = true,
	): Promise<number> {
		if (targetUsage < 0) {
			throw new NamespaceQuotaExceededError(
				`blob exceeds the ${namespace} namespace quota by ${-targetUsage} bytes`,
			);
		}
		const candidates = await sql<{ object_key: string; size: string }[]>`
			SELECT o.object_key, b.size::text
			FROM blob_objects o
			JOIN blobs b ON b.sha256 = o.blob_sha256
			WHERE o.namespace = ${namespace} AND o.can_evict
				AND (${excludedKey ?? null}::text IS NULL OR o.object_key <> ${excludedKey ?? null})
			ORDER BY o.accessed_at ASC, o.created_at ASC, o.object_key ASC
			FOR UPDATE OF o`;
		const usageRows = await sql<{ usage_bytes: string }[]>`
			SELECT COALESCE(SUM(b.size), 0)::text AS usage_bytes
			FROM blob_objects o
			JOIN blobs b ON b.sha256 = o.blob_sha256
			WHERE o.namespace = ${namespace}
				AND (${excludedKey ?? null}::text IS NULL OR o.object_key <> ${excludedKey ?? null})`;
		const usage = Number(usageRows[0]?.usage_bytes ?? 0);
		const keys = planEvictions(
			namespace,
			usage,
			targetUsage,
			candidates.map((candidate) => ({ key: candidate.object_key, size: Number(candidate.size) })),
			requireFit,
		);
		if (keys.length > 0) {
			await sql`
				DELETE FROM blob_objects
				WHERE namespace = ${namespace} AND object_key IN ${sql(keys)}`;
		}
		return keys.length;
	}
}

export function planEvictions(
	namespace: string,
	currentUsage: number,
	targetUsage: number,
	candidatesByLeastRecentAccess: readonly EvictionCandidate[],
	requireFit = true,
): string[] {
	if (targetUsage < 0) {
		throw new NamespaceQuotaExceededError(`blob exceeds the ${namespace} namespace quota by ${-targetUsage} bytes`);
	}
	let usage = currentUsage;
	const keys: string[] = [];
	for (const candidate of candidatesByLeastRecentAccess) {
		if (usage <= targetUsage) break;
		usage -= candidate.size;
		keys.push(candidate.key);
	}
	if (requireFit && usage > targetUsage) {
		throw new NamespaceQuotaExceededError(
			`namespace ${namespace} needs ${usage - targetUsage} more evictable bytes to satisfy its quota`,
		);
	}
	return keys;
}

export function validateNamespace(namespace: string): void {
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(namespace)) {
		throw new Error("namespace must contain 1-128 letters, digits, dots, underscores, or hyphens");
	}
}

export function validateObjectId(namespace: string, key: string): void {
	validateNamespace(namespace);
	if (key.length < 1 || key.length > 1024 || key.includes("\0")) {
		throw new Error("blob key must contain 1-1024 characters and no NUL");
	}
}

async function hashFile(filePath: string): Promise<string> {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(filePath)) hash.update(chunk as Buffer);
	return hash.digest("hex");
}

function mapObject(row: ObjectRow): BlobObject {
	return {
		namespace: row.namespace,
		key: row.object_key,
		sha256: row.sha256,
		size: Number(row.size),
		...(row.content_type ? { contentType: row.content_type } : {}),
		metadata: row.metadata,
		createdAt: row.created_at.toISOString(),
		accessedAt: row.accessed_at.toISOString(),
		...(row.expires_at ? { expiresAt: row.expires_at.toISOString() } : {}),
		canEvict: row.can_evict,
	};
}

function mapQuota(row: NamespaceQuotaRow): NamespaceQuota {
	const quotaBytes = row.quota_bytes === null ? null : Number(row.quota_bytes);
	const usageBytes = Number(row.usage_bytes);
	return {
		namespace: row.namespace,
		quotaBytes,
		usageBytes,
		overQuotaBytes: quotaBytes === null ? 0 : Math.max(0, usageBytes - quotaBytes),
		evictableBytes: Number(row.evictable_bytes),
		objectCount: Number(row.object_count),
		evictableObjectCount: Number(row.evictable_object_count),
	};
}

function escapeLike(value: string): string {
	return value.replace(/[\\%_]/g, "\\$&");
}
