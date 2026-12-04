import { describe, expect, it } from "vitest";
import { BackendResolver, loadConfig } from "./backends";
import { BrokerError, PgProxyBroker } from "./broker";
import type { QueryRunner } from "./queryRunner";
import { TokenSigner } from "./tokens";

function makeBroker(overrides: Record<string, string> = {}): { broker: PgProxyBroker; signer: TokenSigner } {
	const cfg = loadConfig({
		PGPROXY_BACKEND_HOST: "db",
		PGPROXY_BACKEND_PORT: "5432",
		PGPROXY_ALLOWED_DBS: "personalbot",
		PGPROXY_ADVERTISE_HOST: "pg-proxy",
		PGPROXY_TCP_PORT: "6432",
		PGPROXY_WS_URL: "wss://db.example.com",
		PGPROXY_WS_PORT: "6433",
		PGPROXY_DEFAULT_TTL_SECONDS: "3600",
		PGPROXY_MAX_TTL_SECONDS: "7200",
		...overrides,
	} as NodeJS.ProcessEnv);
	const resolver = new BackendResolver(cfg);
	const signer = new TokenSigner();
	// The query runner is not exercised by these pure-logic tests.
	const runner = {} as unknown as QueryRunner;
	return { broker: new PgProxyBroker(cfg, resolver, signer, runner), signer };
}

describe("PgProxyBroker.requestAccess", () => {
	it("returns a tcp candidate for a transparentTcp offer, with a verifiable token", () => {
		const { broker, signer } = makeBroker();
		const res = broker.requestAccess({
			db: "personalbot",
			role: "superailu",
			offer: { transparentTcp: true, pgOverWs: false },
		});
		expect(res.candidates).toHaveLength(1);
		expect(res.candidates[0]).toMatchObject({
			kind: "tcp",
			host: "pg-proxy",
			port: 6432,
			user: "personalbot",
			database: "personalbot",
		});
		const claims = signer.verify(res.token);
		expect(claims?.db).toBe("personalbot");
		expect(claims?.role).toBe("superailu");
	});

	it("orders tcp before ws when both are offered (direct-preferred)", () => {
		const { broker } = makeBroker();
		const res = broker.requestAccess({ db: "personalbot", offer: { transparentTcp: true, pgOverWs: true } });
		expect(res.candidates.map((c) => c.kind)).toEqual(["tcp", "pgOverWs"]);
		expect(res.candidates[1]).toMatchObject({ kind: "pgOverWs", url: "wss://db.example.com" });
	});

	it("omits the ws candidate when no wsUrl is configured", () => {
		const { broker } = makeBroker({ PGPROXY_WS_URL: "" });
		const res = broker.requestAccess({ db: "personalbot", offer: { transparentTcp: true, pgOverWs: true } });
		expect(res.candidates.map((c) => c.kind)).toEqual(["tcp"]);
	});

	it("throws when an offer cannot be satisfied (ws-only, no wsUrl)", () => {
		const { broker } = makeBroker({ PGPROXY_WS_URL: "" });
		expect(() =>
			broker.requestAccess({ db: "personalbot", offer: { transparentTcp: false, pgOverWs: true } }),
		).toThrow(BrokerError);
	});

	it("rejects a database outside the allowlist", () => {
		const { broker } = makeBroker();
		expect(() =>
			broker.requestAccess({ db: "secretdb", offer: { transparentTcp: true, pgOverWs: false } }),
		).toThrow(/not available/);
	});

	it("allows any non-empty db when the allowlist is empty", () => {
		const { broker } = makeBroker({ PGPROXY_ALLOWED_DBS: "" });
		const res = broker.requestAccess({ db: "anything", offer: { transparentTcp: true, pgOverWs: false } });
		expect(res.candidates[0]).toMatchObject({ database: "anything" });
	});

	it("clamps the token ttl to the configured maximum", () => {
		const { broker, signer } = makeBroker({ PGPROXY_MAX_TTL_SECONDS: "100" });
		const before = Date.now();
		const res = broker.requestAccess({
			db: "personalbot",
			offer: { transparentTcp: true, pgOverWs: false },
			ttlSeconds: 999_999,
		});
		const claims = signer.verify(res.token)!;
		expect(res.expiresAt - before).toBeLessThanOrEqual(100_000 + 2_000);
		expect(claims.exp).toBe(res.expiresAt);
	});

	it("lists the configured databases", () => {
		const { broker } = makeBroker({ PGPROXY_ALLOWED_DBS: "personalbot,analytics" });
		expect(broker.listDatabases()).toEqual({ databases: ["analytics", "personalbot"], unrestricted: false });
	});

	it("reports unrestricted when no allowlist is configured", () => {
		const { broker } = makeBroker({ PGPROXY_ALLOWED_DBS: "" });
		expect(broker.listDatabases()).toEqual({ databases: [], unrestricted: true });
	});
});

describe("PgProxyBroker.requestAccess with a direct socket", () => {
	const socketEnv = {
		PGPROXY_SOCKET_DIRECTORY: "/run/direct/example/hub/ext/pg-proxy",
		PGPROXY_SOCKET_LISTEN_DIRECTORY: "/run/direct-socket",
	};

	it("advertises the socket directory first, then TCP, then ws", () => {
		const { broker } = makeBroker(socketEnv);
		const res = broker.requestAccess({ db: "personalbot", offer: { transparentTcp: true, pgOverWs: true } });
		expect(res.candidates).toEqual([
			{
				kind: "tcp",
				host: "/run/direct/example/hub/ext/pg-proxy",
				port: 6432,
				user: "personalbot",
				database: "personalbot",
				sslMode: "disable",
			},
			{ kind: "tcp", host: "pg-proxy", port: 6432, user: "personalbot", database: "personalbot", sslMode: "disable" },
			{ kind: "pgOverWs", url: "wss://db.example.com", user: "personalbot", database: "personalbot" },
		]);
	});

	it("advertises only the socket when no network host is configured", () => {
		const { broker } = makeBroker({ ...socketEnv, PGPROXY_ADVERTISE_HOST: "", PGPROXY_WS_URL: "" });
		const res = broker.requestAccess({ db: "personalbot", offer: { transparentTcp: true, pgOverWs: false } });
		expect(res.candidates.map((c) => (c.kind === "tcp" ? c.host : c.url))).toEqual([
			"/run/direct/example/hub/ext/pg-proxy",
		]);
	});

	it("advertises no socket to a caller that offers only ws", () => {
		const { broker } = makeBroker(socketEnv);
		const res = broker.requestAccess({ db: "personalbot", offer: { transparentTcp: false, pgOverWs: true } });
		expect(res.candidates.map((c) => c.kind)).toEqual(["pgOverWs"]);
	});

	it("listens in its own mount of the volume, under the socket port", () => {
		const cfg = loadConfig({ ...socketEnv, PGPROXY_TCP_PORT: "7000" } as NodeJS.ProcessEnv);
		expect(cfg.socket).toEqual({
			listenDirectory: "/run/direct-socket",
			directory: "/run/direct/example/hub/ext/pg-proxy",
			port: 7000,
		});
		expect(loadConfig({} as NodeJS.ProcessEnv).socket).toBeUndefined();
	});
});

describe("BackendResolver", () => {
	it("resolves an allowed db to the backend and a denied one to null", () => {
		const cfg = loadConfig({ PGPROXY_BACKEND_HOST: "/run/postgresql", PGPROXY_ALLOWED_DBS: "a,b" } as NodeJS.ProcessEnv);
		const r = new BackendResolver(cfg);
		expect(r.resolve("a")).toEqual({ host: "/run/postgresql", port: 5432, user: "postgres", database: "a" });
		expect(r.resolve("c")).toBeNull();
	});

	it("passes a backend password on when set", () => {
		const cfg = loadConfig({
			PGPROXY_BACKEND_HOST: "db",
			PGPROXY_BACKEND_USER: "svc",
			PGPROXY_BACKEND_PASSWORD: "p@ss:w/rd",
			PGPROXY_ALLOWED_DBS: "a",
		} as NodeJS.ProcessEnv);
		const r = new BackendResolver(cfg);
		expect(r.resolve("a")).toMatchObject({ user: "svc", password: "p@ss:w/rd" });
	});
});
