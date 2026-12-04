import { describe, expect, it } from "vitest";
import { NamespaceQuotaExceededError, planEvictions } from "./store";

describe("planEvictions", () => {
	it("selects the least recently used candidates until usage fits", () => {
		expect(
			planEvictions("artifacts", 100, 45, [
				{ key: "oldest", size: 30 },
				{ key: "older", size: 25 },
				{ key: "newest", size: 20 },
			]),
		).toEqual(["oldest", "older"]);
	});

	it("does not evict when usage already fits", () => {
		expect(planEvictions("artifacts", 40, 40, [{ key: "oldest", size: 40 }])).toEqual([]);
	});

	it("rejects a quota that protected usage cannot satisfy", () => {
		expect(() => planEvictions("artifacts", 100, 20, [{ key: "evictable", size: 50 }])).toThrow(
			NamespaceQuotaExceededError,
		);
	});

	it("returns all available evictions when setting a quota below protected usage", () => {
		expect(planEvictions("artifacts", 100, 20, [{ key: "evictable", size: 50 }], false)).toEqual(["evictable"]);
	});

	it("rejects a blob larger than the whole namespace quota", () => {
		expect(() => planEvictions("artifacts", 0, -1, [])).toThrow(
			"blob exceeds the artifacts namespace quota by 1 bytes",
		);
	});
});
