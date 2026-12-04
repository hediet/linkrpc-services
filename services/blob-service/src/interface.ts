import { defineInterface, type InterfaceClient, requestType } from "@hediet/linkrpc";
import { z } from "zod";
import { metadataSchema } from "./metadata";

export const MAX_BLOB_READ_CHUNK_BYTES = 4 * 1024 * 1024;

const objectIdSchema = z.object({
	namespace: z.string().min(1).max(128),
	key: z.string().min(1).max(1024),
});
const objectSchema = objectIdSchema.extend({
	sha256: z.string(),
	size: z.number().nonnegative(),
	contentType: z.string().optional(),
	metadata: metadataSchema,
	createdAt: z.string(),
	accessedAt: z.string(),
	expiresAt: z.string().optional(),
	canEvict: z.boolean(),
});
const namespaceQuotaSchema = z.object({
	namespace: z.string().min(1).max(128),
	quotaBytes: z.number().int().nonnegative().nullable(),
	usageBytes: z.number().int().nonnegative(),
	overQuotaBytes: z.number().int().nonnegative(),
	evictableBytes: z.number().int().nonnegative(),
	objectCount: z.number().int().nonnegative(),
	evictableObjectCount: z.number().int().nonnegative(),
});

export const blobServiceInterface = defineInterface(
		{
			id: "blob-service",
			description:
				"Namespaced, content-addressed blob storage. HubRPC controls objects and issues short-lived direct HTTP URLs.",
		},
		{
			createUpload: requestType(
				objectIdSchema.extend({
					metadata: metadataSchema.optional(),
					contentType: z.string().optional(),
					expiresAt: z.string().optional(),
					expectedSha256: z.string().optional(),
					expectedSize: z.number().nonnegative().optional(),
					canEvict: z.boolean().optional(),
				}),
				z.object({ url: z.string().url(), expiresAt: z.string() }),
			),
			createDownload: requestType(
				objectIdSchema.extend({ downloadFileName: z.string().min(1).max(255).optional() }),
				z.object({ url: z.string().url(), expiresAt: z.string() }),
			),
			statObject: requestType(objectIdSchema, z.object({ object: objectSchema.optional() })),
			deleteObject: requestType(objectIdSchema, z.object({ existed: z.boolean() })),
			listObjects: requestType(
				z.object({
					namespace: z.string().min(1).max(128),
					prefix: z.string().optional(),
					limit: z.number().int().min(1).max(1000).optional(),
				}),
				z.object({ objects: z.array(objectSchema) }),
			),
			getNamespaceQuota: requestType(z.object({ namespace: z.string().min(1).max(128) }), namespaceQuotaSchema),
			setNamespaceQuota: requestType(
				z.object({
					namespace: z.string().min(1).max(128),
					quotaBytes: z.number().int().nonnegative().nullable(),
				}),
				namespaceQuotaSchema.extend({ evictedObjects: z.number().int().nonnegative() }),
			),
			putObjectFallback: requestType(
				objectIdSchema.extend({
					base64: z.string(),
					metadata: metadataSchema.optional(),
					contentType: z.string().optional(),
					expiresAt: z.string().optional(),
					canEvict: z.boolean().optional(),
				}),
				z.object({ object: objectSchema }),
			),
			getObjectFallback: requestType(objectIdSchema, z.object({ object: objectSchema, base64: z.string() })),
			readObjectChunk: requestType(
				objectIdSchema.extend({
					offset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
					length: z.number().int().min(1).max(MAX_BLOB_READ_CHUNK_BYTES),
					expectedSha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
				}),
				z.object({
					object: objectSchema,
					base64: z.string(),
					offset: z.number().int().nonnegative(),
					byteLength: z.number().int().nonnegative(),
					totalSize: z.number().int().nonnegative(),
					complete: z.boolean(),
				}),
				{ description: "Read up to 4 MiB through Hub without a direct HTTP URL. Pin expectedSha256 across chunks and verify the assembled bytes. Offset equal to size returns an empty completed chunk; offsets beyond EOF fail." },
			),
			collectGarbage: requestType(
				z.object({}),
				z.object({ deletedObjects: z.number(), deletedBlobs: z.number() }),
			),
		},
	);

export type BlobObject = z.infer<typeof objectSchema>;
export type BlobServiceClient = InterfaceClient<typeof blobServiceInterface>;
