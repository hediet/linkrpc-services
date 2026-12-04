import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { metadataSchema } from "./metadata";

const claimsSchema = z.object({
	operation: z.enum(["upload", "download"]),
	namespace: z.string(),
	key: z.string(),
	metadata: metadataSchema.optional(),
	contentType: z.string().optional(),
	expectedSha256: z.string().optional(),
	expectedSize: z.number().optional(),
	expiresAt: z.string().optional(),
	canEvict: z.boolean().optional(),
	downloadFileName: z.string().min(1).max(255).optional(),
	exp: z.number(),
});

export type BlobTokenClaims = z.infer<typeof claimsSchema>;

export class BlobTokenSigner {
	private readonly _key: Buffer;

	constructor(key?: Buffer) {
		this._key = key ?? randomBytes(32);
	}

	mint(claims: Omit<BlobTokenClaims, "exp">, ttlMs: number): { token: string; expiresAt: Date } {
		const expiresAt = new Date(Date.now() + ttlMs);
		const payload = Buffer.from(JSON.stringify({ ...claims, exp: expiresAt.getTime() })).toString("base64url");
		const signature = this._sign(payload).toString("base64url");
		return { token: `${payload}.${signature}`, expiresAt };
	}

	verify(token: string, operation: BlobTokenClaims["operation"], now = Date.now()): BlobTokenClaims | undefined {
		const separator = token.indexOf(".");
		if (separator < 1) return undefined;
		const payload = token.slice(0, separator);
		const supplied = Buffer.from(token.slice(separator + 1), "base64url");
		const expected = this._sign(payload);
		if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return undefined;
		try {
			const claims = claimsSchema.parse(JSON.parse(Buffer.from(payload, "base64url").toString("utf8")));
			return claims.operation === operation && now < claims.exp ? claims : undefined;
		} catch {
			return undefined;
		}
	}

	private _sign(payload: string): Buffer {
		return createHmac("sha256", this._key).update(payload).digest();
	}
}
