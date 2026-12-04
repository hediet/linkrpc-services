import { describe, expect, it } from "vitest";
import { BlobTokenSigner } from "./tokens";

describe("BlobTokenSigner", () => {
	it("round-trips scoped claims and rejects the wrong operation", () => {
		const signer = new BlobTokenSigner(Buffer.alloc(32, 7));
		const { token } = signer.mint(
			{ operation: "upload", namespace: "artifacts", key: "one", metadata: { run: 1 }, canEvict: true },
			60_000,
		);
		expect(signer.verify(token, "upload")).toMatchObject({
			namespace: "artifacts",
			key: "one",
			canEvict: true,
		});
		expect(signer.verify(token, "download")).toBeUndefined();
	});

	it("rejects expired and modified tokens", () => {
		const signer = new BlobTokenSigner(Buffer.alloc(32, 7));
		const { token } = signer.mint({ operation: "download", namespace: "a", key: "b" }, 1000);
		expect(signer.verify(token, "download", Date.now() + 1001)).toBeUndefined();
		expect(signer.verify(`${token}x`, "download")).toBeUndefined();
	});
});
