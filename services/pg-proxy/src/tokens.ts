// Short-lived, {db,role}-scoped bearer tokens minted by the broker and verified
// by the wire fronts. Both live in the same process, so the HMAC key is a random
// per-process secret held only in memory — a token is valid only for the life of
// the proxy process, which is exactly the blast-radius we want (no caching, no
// durable secret to steal). Format: `<base64url(payload)>.<base64url(hmac)>`.

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";

export const zTokenClaims = z.object({
	db: z.string().min(1),
	role: z.string().optional(),
	/** Epoch ms issued-at. */
	iat: z.number(),
	/** Epoch ms expiry. */
	exp: z.number(),
});
export type TokenClaims = z.infer<typeof zTokenClaims>;

const b64url = (b: Buffer): string => b.toString("base64url");

export class TokenSigner {
	private readonly _key: Buffer;

	constructor(key?: Buffer) {
		this._key = key ?? randomBytes(32);
	}

	private _mac(payloadB64: string): Buffer {
		return createHmac("sha256", this._key).update(payloadB64).digest();
	}

	/** Mint a token for `db`/`role` valid for `ttlSeconds`. Returns token + expiry. */
	mint(args: { db: string; role?: string; ttlSeconds: number }): { token: string; expiresAt: number } {
		const now = Date.now();
		const exp = now + args.ttlSeconds * 1000;
		const claims: TokenClaims = {
			db: args.db,
			iat: now,
			exp,
			...(args.role !== undefined ? { role: args.role } : {}),
		};
		const payloadB64 = b64url(Buffer.from(JSON.stringify(claims)));
		const macB64 = b64url(this._mac(payloadB64));
		return { token: `${payloadB64}.${macB64}`, expiresAt: exp };
	}

	/** Verify signature + expiry. Returns the claims, or null if invalid/expired. */
	verify(token: string, nowMs: number = Date.now()): TokenClaims | null {
		const dot = token.indexOf(".");
		if (dot <= 0) return null;
		const payloadB64 = token.slice(0, dot);
		const macB64 = token.slice(dot + 1);

		let given: Buffer;
		try {
			given = Buffer.from(macB64, "base64url");
		} catch {
			return null;
		}
		const expected = this._mac(payloadB64);
		if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;

		let claims: TokenClaims;
		try {
			claims = zTokenClaims.parse(JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")));
		} catch {
			return null;
		}
		if (nowMs >= claims.exp) return null;
		return claims;
	}
}
