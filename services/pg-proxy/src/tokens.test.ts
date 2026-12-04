import { describe, expect, it } from "vitest";
import { TokenSigner } from "./tokens";

describe("TokenSigner", () => {
	it("mints and verifies a token with claims", () => {
		const s = new TokenSigner();
		const { token, expiresAt } = s.mint({ db: "personalbot", role: "superailu", ttlSeconds: 60 });
		const claims = s.verify(token);
		expect(claims).not.toBeNull();
		expect(claims!.db).toBe("personalbot");
		expect(claims!.role).toBe("superailu");
		expect(claims!.exp).toBe(expiresAt);
		expect(token.split(".")).toHaveLength(2);
	});

	it("rejects a tampered payload", () => {
		const s = new TokenSigner();
		const { token } = s.mint({ db: "a", ttlSeconds: 60 });
		const [payload, mac] = token.split(".");
		// Flip a byte in the payload; the mac no longer matches.
		const bad = `${payload}x.${mac}`;
		expect(s.verify(bad)).toBeNull();
	});

	it("rejects a token signed by a different key", () => {
		const a = new TokenSigner();
		const b = new TokenSigner();
		const { token } = a.mint({ db: "a", ttlSeconds: 60 });
		expect(b.verify(token)).toBeNull();
	});

	it("rejects an expired token", () => {
		const s = new TokenSigner();
		const { token, expiresAt } = s.mint({ db: "a", ttlSeconds: 1 });
		expect(s.verify(token, expiresAt - 1)).not.toBeNull();
		expect(s.verify(token, expiresAt)).toBeNull();
		expect(s.verify(token, expiresAt + 1000)).toBeNull();
	});

	it("rejects malformed tokens", () => {
		const s = new TokenSigner();
		expect(s.verify("")).toBeNull();
		expect(s.verify("no-dot")).toBeNull();
		expect(s.verify(".onlymac")).toBeNull();
		expect(s.verify("payload.")).toBeNull();
	});
});
