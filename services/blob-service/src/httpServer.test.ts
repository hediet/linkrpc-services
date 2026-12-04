import { describe, expect, it } from "vitest";
import { contentDisposition, parseRange } from "./httpServer";

describe("parseRange", () => {
	it("parses bounded, open, and suffix ranges", () => {
		expect(parseRange("bytes=2-5", 10)).toEqual({ start: 2, end: 5 });
		expect(parseRange("bytes=7-", 10)).toEqual({ start: 7, end: 9 });
		expect(parseRange("bytes=-3", 10)).toEqual({ start: 7, end: 9 });
	});

	it("rejects unsatisfiable ranges", () => {
		expect(parseRange("bytes=10-", 10)).toBe("invalid");
		expect(parseRange("items=0-1", 10)).toBe("invalid");
	});
});

describe("contentDisposition", () => {
	it("provides UTF-8 and header-safe download names", () => {
		const value = contentDisposition('artifact"\r\nä.tgz');
		expect(value).toContain('filename="artifact____.tgz"');
		expect(value).toContain("filename*=UTF-8''artifact%22%0D%0A%C3%A4.tgz");
		expect(value).not.toContain("\r");
		expect(value).not.toContain("\n");
	});
});
