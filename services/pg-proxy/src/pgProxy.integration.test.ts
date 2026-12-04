// Integration tests for the pg-proxy data plane, exercised against a REAL
// Postgres spun up in Docker (trust auth, the prod analog). The whole stack runs
// in-process: broker → token → TCP/WS front → splice → real backend, plus the
// client-side discovery race.
//
// Skipped automatically when Docker is unavailable, so `pnpm test` stays green on
// machines/CI without a Docker daemon.

import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BackendResolver, loadConfig, type ProxyConfig } from "./backends";
import { PgProxyBroker } from "./broker";
import { openDatabase } from "./connect";
import type { PgProxyClient } from "./interface";
import type { PgFrontDeps } from "./pgFront";
import { QueryRunner } from "./queryRunner";
import { startSocketFront, startTcpFront, startWsFront } from "./servers";
import { pgSocketPath } from "./socketPath";
import { type DockerPostgres, isDockerAvailable, startDockerPostgres } from "./testUtils/dockerPostgres";
import { TokenSigner } from "./tokens";

const HOOK_TIMEOUT = 120_000;

/** Resolve when a server is listening, tolerating the event having already fired. */
function onceListening(server: { listening?: boolean; once(ev: string, cb: () => void): unknown }): Promise<void> {
	if (server.listening) return Promise.resolve();
	return new Promise((resolve) => {
		server.once("listening", () => resolve());
	});
}

const describeIntegration = isDockerAvailable() ? describe : describe.skip;

describeIntegration("pg-proxy integration (dockerized Postgres)", () => {
	let pg: DockerPostgres;
	let cfg: ProxyConfig;
	let resolver: BackendResolver;
	let signer: TokenSigner;
	let runner: QueryRunner;
	let broker: PgProxyBroker;
	let tcp: ReturnType<typeof startTcpFront>;
	let ws: ReturnType<typeof startWsFront>;
	// In-process PgProxyClient that routes straight to the broker.
	let client: PgProxyClient;

	beforeAll(async () => {
		pg = startDockerPostgres({ database: "personalbot" });
		cfg = loadConfig({
			PGPROXY_BACKEND_HOST: pg.host,
			PGPROXY_BACKEND_PORT: String(pg.port),
			PGPROXY_BACKEND_USER: "postgres",
			PGPROXY_ALLOWED_DBS: "personalbot",
			PGPROXY_ADVERTISE_HOST: "127.0.0.1",
			PGPROXY_TCP_PORT: "0", // ephemeral; real port read back below
			PGPROXY_WS_PORT: "0",
		} as NodeJS.ProcessEnv);

		resolver = new BackendResolver(cfg);
		signer = new TokenSigner();
		runner = new QueryRunner(resolver);
		broker = new PgProxyBroker(cfg, resolver, signer, runner);
		const deps: PgFrontDeps = {
			verifyToken: (t) => signer.verify(t),
			resolve: (db) => resolver.resolve(db),
			log: () => {
				/* quiet in tests */
			},
		};

		tcp = startTcpFront(0, deps);
		ws = startWsFront(0, deps);
		await onceListening(tcp);
		await onceListening(ws.httpServer);
		// Rewrite advertised ports to the ephemeral ones the OS assigned.
		cfg.tcpPort = (tcp.address() as { port: number }).port;
		cfg.wsPort = (ws.httpServer.address() as { port: number }).port;
		cfg.wsUrl = `ws://127.0.0.1:${cfg.wsPort}`;

		client = { requestAccess: async (p: never) => broker.requestAccess(p) } as unknown as PgProxyClient;
	}, HOOK_TIMEOUT);

	afterAll(async () => {
		tcp?.close();
		ws?.wss.close();
		ws?.httpServer.close();
		await runner?.dispose();
		pg?.stop();
	}, HOOK_TIMEOUT);

	it("mints a tcp candidate and splices a token-authenticated connection", async () => {
		const access = broker.requestAccess({
			db: "personalbot",
			role: "tester",
			offer: { transparentTcp: true, pgOverWs: false },
		});
		expect(access.candidates).toHaveLength(1);
		expect(access.candidates[0]!.kind).toBe("tcp");

		const ep = access.candidates[0] as { host: string; port: number; user: string; database: string };
		const sql = postgres({
			host: ep.host,
			port: ep.port,
			user: ep.user,
			password: access.token,
			database: ep.database,
			max: 2,
		});
		try {
			const rows = await sql`select 1 as one, current_database() as db`;
			expect(rows[0]!.one).toBe(1);
			expect(rows[0]!.db).toBe("personalbot");

			// extended protocol (Parse/Bind/Execute) with params
			const p = await sql`select ${42}::int as answer, ${"hi"}::text as greet`;
			expect(p[0]!.answer).toBe(42);
			expect(p[0]!.greet).toBe("hi");

			// session-scoped temp table DML (never touches real tables)
			await sql`create temp table _probe(x int)`;
			await sql`insert into _probe values (7),(8)`;
			const s = await sql`select sum(x)::int as s from _probe`;
			expect(s[0]!.s).toBe(15);
		} finally {
			await sql.end({ timeout: 5 });
		}
	});

	it("rejects an invalid token at the front", async () => {
		const access = broker.requestAccess({ db: "personalbot", offer: { transparentTcp: true, pgOverWs: false } });
		const ep = access.candidates[0] as { host: string; port: number; user: string; database: string };
		const bad = postgres({
			host: ep.host,
			port: ep.port,
			user: ep.user,
			password: "not-a-token",
			database: ep.database,
			max: 1,
		});
		await expect(bad.unsafe("select 1")).rejects.toThrow();
		await bad.end({ timeout: 5 });
	});

	it("serves the direct query/execute surface", async () => {
		const q = await broker.query({ db: "personalbot", sql: "select $1::int + $2::int as sum", params: [2, 3] });
		expect(q.rows[0]!.sum).toBe(5);
		expect(q.fields.some((f) => f.name === "sum")).toBe(true);

		await broker.execute({ db: "personalbot", sql: "create temp table _e(x int)" });
		const e = await broker.execute({ db: "personalbot", sql: "insert into _e values (1),(2),(3)" });
		expect(e.rowCount).toBe(3);
	});

	it("rejects a mutation issued through the read-only query surface", async () => {
		// A READ ONLY transaction makes writes physically impossible (SQLSTATE 25006).
		await expect(broker.query({ db: "personalbot", sql: "create table _should_fail(x int)" })).rejects.toThrow(
			/read-only|read only|25006/i,
		);
		// And the table must not exist afterwards.
		const check = await broker.query({ db: "personalbot", sql: "select to_regclass('public._should_fail') as t" });
		expect(check.rows[0]!.t).toBeNull();
	});

	it("discovery prefers direct TCP when both transports are offered", async () => {
		const opened = await openDatabase(client, {
			db: "personalbot",
			offer: { transparentTcp: true, pgOverWs: true },
		});
		try {
			expect(opened.endpoint.kind).toBe("tcp");
			const r = await opened.sql`select 1 as one`;
			expect(r[0]!.one).toBe(1);
		} finally {
			await opened.dispose();
		}
	});

	it("renews the token when the pool opens a new physical connection", async () => {
		const originalTtlSeconds = cfg.defaultTtlSeconds;
		cfg.defaultTtlSeconds = 1;
		let accessRequests = 0;
		const renewingClient = {
			requestAccess: async (p: never) => {
				accessRequests++;
				return broker.requestAccess(p);
			},
		} as unknown as PgProxyClient;
		const opened = await openDatabase(renewingClient, {
			db: "personalbot",
			offer: { transparentTcp: true, pgOverWs: false },
			poolOptions: { max: 1, idle_timeout: 1 },
		});
		try {
			await opened.sql`select 1`;
			await new Promise((resolve) => setTimeout(resolve, 2_100));
			await opened.sql`select 1`;
			expect(accessRequests).toBeGreaterThanOrEqual(3);
		} finally {
			cfg.defaultTtlSeconds = originalTtlSeconds;
			await opened.dispose();
		}
	});

	describe("over Unix sockets", () => {
		// Below the package (not the OS temp folder), short enough for a socket path.
		let directory: string;
		let backendRelay: net.Server;
		let socketFront: net.Server;
		let socketBroker: PgProxyBroker;
		let socketRunner: QueryRunner;

		beforeAll(async () => {
			directory = fs.mkdtempSync(path.join(process.cwd(), ".sock-"));
			const backendDirectory = path.join(directory, "pg");
			const proxyDirectory = path.join(directory, "proxy");
			fs.mkdirSync(backendDirectory);
			fs.mkdirSync(proxyDirectory);
			// Stands in for PostgreSQL's own socket (`<dir>/.s.PGSQL.5432`), relaying to the container.
			backendRelay = net.createServer((local) => {
				const remote = net.createConnection({ host: pg.host, port: pg.port });
				local.pipe(remote).pipe(local);
				local.on("error", () => remote.destroy());
				remote.on("error", () => local.destroy());
			});
			await new Promise<void>((resolve) => backendRelay.listen(pgSocketPath(backendDirectory, 5432), resolve));

			const socketCfg = loadConfig({
				PGPROXY_BACKEND_HOST: backendDirectory,
				PGPROXY_BACKEND_PORT: "5432",
				PGPROXY_ALLOWED_DBS: "personalbot",
				PGPROXY_ADVERTISE_HOST: "127.0.0.1",
				PGPROXY_TCP_PORT: String(cfg.tcpPort),
				PGPROXY_SOCKET_DIRECTORY: proxyDirectory,
			} as NodeJS.ProcessEnv);
			const socketResolver = new BackendResolver(socketCfg);
			socketRunner = new QueryRunner(socketResolver);
			socketBroker = new PgProxyBroker(socketCfg, socketResolver, signer, socketRunner);
			socketFront = startSocketFront(pgSocketPath(proxyDirectory, cfg.tcpPort), {
				verifyToken: (t) => signer.verify(t),
				resolve: (db) => socketResolver.resolve(db),
				log: () => {},
			});
			await onceListening(socketFront);
		}, HOOK_TIMEOUT);

		afterAll(async () => {
			socketFront?.close();
			backendRelay?.close();
			await socketRunner?.dispose();
			if (directory) fs.rmSync(directory, { recursive: true, force: true });
		});

		it("discovery prefers the direct socket, which reaches the backend through its socket", async () => {
			const socketClient = {
				requestAccess: async (p: never) => socketBroker.requestAccess(p),
			} as unknown as PgProxyClient;
			const opened = await openDatabase(socketClient, {
				db: "personalbot",
				offer: { transparentTcp: true, pgOverWs: false },
			});
			try {
				expect(opened.endpoint).toMatchObject({ kind: "tcp", host: path.join(directory, "proxy") });
				const r = await opened.sql`select 3 as three, current_database() as db`;
				expect(r[0]).toMatchObject({ three: 3, db: "personalbot" });
			} finally {
				await opened.dispose();
			}
		});

		it("serves the query surface through the backend's socket", async () => {
			const q = await socketBroker.query({ db: "personalbot", sql: "select 4 as four" });
			expect(q.rows[0]!.four).toBe(4);
		});

		it("replaces a stale socket file, but nothing else", () => {
			const stale = pgSocketPath(path.join(directory, "proxy"), 1);
			const server = net.createServer();
			return new Promise<void>((resolve, reject) => {
				server.listen(stale, () => {
					// Closing a listener removes its file; simulate a crash by keeping it.
					const front = startSocketFront(stale, { verifyToken: () => null, resolve: () => null, log: () => {} });
					front.once("listening", () => {
						front.close();
						server.close();
						const file = path.join(directory, "file");
						fs.writeFileSync(file, "");
						try {
							expect(() => startSocketFront(file, { verifyToken: () => null, resolve: () => null, log: () => {} })).toThrow(
								/not a socket/,
							);
							resolve();
						} catch (e) {
							reject(e);
						}
					});
					front.once("error", reject);
				});
			});
		});
	});

	it("discovery falls back to the ws tunnel when only ws is offered", async () => {
		const opened = await openDatabase(client, {
			db: "personalbot",
			offer: { transparentTcp: false, pgOverWs: true },
		});
		try {
			expect(opened.endpoint.kind).toBe("pgOverWs");
			const r = await opened.sql`select 2 as two`;
			expect(r[0]!.two).toBe(2);
		} finally {
			await opened.dispose();
		}
	});
});
