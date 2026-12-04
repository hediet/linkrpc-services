import { describe, expect, it } from "vitest";
import { planProbes } from "./connect";
import type { Endpoint } from "./interface";

const socket: Endpoint = {
	kind: "tcp",
	host: "/run/direct/example/hub/ext/pg-proxy",
	port: 6432,
	user: "db",
	database: "db",
	sslMode: "disable",
};
const tcp: Endpoint = { kind: "tcp", host: "pg-proxy", port: 6432, user: "db", database: "db", sslMode: "disable" };
const ws: Endpoint = { kind: "pgOverWs", url: "wss://db.example.com", user: "db", database: "db" };

const plan = (candidates: Endpoint[], existing: string[]) =>
	planProbes(candidates, 400, (path) => existing.includes(path)).map(({ endpoint, delayMs }) => [
		endpoint.kind === "tcp" ? endpoint.host : endpoint.url,
		delayMs,
	]);

describe("planProbes", () => {
	it("probes a mounted socket first, then TCP, then ws", () => {
		expect(plan([socket, tcp, ws], ["/run/direct/example/hub/ext/pg-proxy/.s.PGSQL.6432"])).toEqual([
			["/run/direct/example/hub/ext/pg-proxy", 0],
			["pg-proxy", 400],
			["wss://db.example.com", 800],
		]);
	});

	it("skips a socket that is not mounted here", () => {
		expect(plan([socket, tcp, ws], [])).toEqual([
			["pg-proxy", 0],
			["wss://db.example.com", 400],
		]);
		expect(plan([socket], [])).toEqual([]);
	});

	it("keeps the TCP head start over ws without a socket candidate", () => {
		expect(plan([tcp, ws], [])).toEqual([
			["pg-proxy", 0],
			["wss://db.example.com", 400],
		]);
		expect(plan([ws], [])).toEqual([["wss://db.example.com", 0]]);
	});

	it("starts ws right after a socket when there is no TCP candidate", () => {
		expect(plan([socket, ws], ["/run/direct/example/hub/ext/pg-proxy/.s.PGSQL.6432"])).toEqual([
			["/run/direct/example/hub/ext/pg-proxy", 0],
			["wss://db.example.com", 400],
		]);
	});
});
