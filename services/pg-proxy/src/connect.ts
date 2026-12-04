// Consumer-side discovery. The broker advertises connect *candidates*; only the
// caller knows which it can actually route to, so it probes them. A probe is a
// real, validated connection (`select 1`) — not a bare TCP connect — because a
// route to the proxy's private IP can blackhole (learned only via timeout) and a
// bare connect says nothing about token validity. The successful probe *is* the
// connection we keep.
//
// A `tcp` candidate whose host is a directory is the proxy's direct Unix socket
// (`<directory>/.s.PGSQL.<port>`, see `./socketPath`): it is probed only if that
// socket exists here, i.e. if this container mounts the proxy's socket volume.
//
// Preference is biased to the socket, then direct TCP, via a Happy-Eyeballs
// stagger: the most direct kind starts immediately, each further kind after
// another head-start, first fully-validated wins, losers are torn down. No
// caching (by request) — discovery runs on each open.

import * as fs from "node:fs";
import * as net from "node:net";
import postgres from "postgres";
import WebSocket, { createWebSocketStream } from "ws";
import type { Endpoint, EndpointOffer, PgProxyClient } from "./interface";
import { isSocketDirectory, pgSocketPath } from "./socketPath";

export interface OpenDb {
	/** Live, validated postgres-js client. Hand to drizzle, etc. */
	sql: ReturnType<typeof postgres>;
	/** Which candidate won. */
	endpoint: Endpoint;
	dispose(): Promise<void>;
}

export interface OpenDatabaseOptions {
	db: string;
	role?: string;
	offer: EndpointOffer;
	/** Per-candidate validation budget. Default 2500ms. */
	probeTimeoutMs?: number;
	/** How long each less direct kind (socket, then TCP, then wss) waits behind the
	 *  previous one present. Default 400ms. */
	tcpHeadStartMs?: number;
	/** postgres-js pool options passthrough (e.g. max). */
	poolOptions?: Record<string, unknown>;
}

const delay = (ms: number, signal: AbortSignal): Promise<void> =>
	new Promise((resolve, reject) => {
		if (ms <= 0) return resolve();
		const t = setTimeout(resolve, ms);
		signal.addEventListener(
			"abort",
			() => {
				clearTimeout(t);
				reject(new Error("aborted"));
			},
			{ once: true },
		);
	});

async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
	let timer: NodeJS.Timeout;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(`probe timed out after ${ms}ms`)), ms);
	});
	try {
		return await Promise.race([p, timeout]);
	} finally {
		clearTimeout(timer!);
	}
}

/** A local loopback→wss tunnel so a normal pg driver can speak to the ws front. */
type TokenProvider = () => Promise<string>;

function startWsTunnel(
	url: string,
	getToken: TokenProvider,
): Promise<{ host: string; port: number; close: () => void }> {
	const server = net.createServer((local) => {
		local.pause();
		void getToken()
			.then((token) => {
				const ws = new WebSocket(url, { headers: { "x-pg-token": token } });
				ws.once("open", () => {
					const stream = createWebSocketStream(ws);
					const teardown = (): void => {
						local.destroy();
						try {
							ws.close();
						} catch {
							/* ignore */
						}
					};
					stream.on("error", teardown);
					local.on("error", teardown);
					local.pipe(stream);
					stream.pipe(local);
					local.resume();
				});
				ws.once("error", () => local.destroy());
			})
			.catch(() => local.destroy());
	});
	return new Promise((resolve) => {
		server.listen(0, "127.0.0.1", () => {
			const addr = server.address() as net.AddressInfo;
			resolve({ host: "127.0.0.1", port: addr.port, close: () => server.close() });
		});
	});
}

/** Open (but do not yet validate) a pool for one endpoint. */
async function connectEndpoint(
	ep: Endpoint,
	getToken: TokenProvider,
	poolOptions: Record<string, unknown>,
): Promise<OpenDb> {
	if (ep.kind === "tcp") {
		const sql = postgres({
			host: ep.host,
			port: ep.port,
			...(isSocketDirectory(ep.host) ? { path: pgSocketPath(ep.host, ep.port) } : {}),
			user: ep.user,
			password: getToken,
			database: ep.database,
			ssl: ep.sslMode === "require",
			...poolOptions,
		});
		return {
			sql,
			endpoint: ep,
			dispose: async () => {
				await sql.end({ timeout: 5 });
			},
		};
	}
	// pgOverWs: stand up a loopback tunnel, point the driver at it.
	const tunnel = await startWsTunnel(ep.url, getToken);
	const sql = postgres({
		host: tunnel.host,
		port: tunnel.port,
		user: ep.user,
		password: getToken,
		database: ep.database,
		...poolOptions,
	});
	return {
		sql,
		endpoint: ep,
		dispose: async () => {
			await sql.end({ timeout: 5 });
			tunnel.close();
		},
	};
}

async function probe(
	ep: Endpoint,
	getToken: TokenProvider,
	startDelayMs: number,
	timeoutMs: number,
	poolOptions: Record<string, unknown>,
	signal: AbortSignal,
): Promise<OpenDb> {
	await delay(startDelayMs, signal);
	if (signal.aborted) throw new Error("aborted");
	const conn = await connectEndpoint(ep, getToken, poolOptions);
	try {
		await withTimeout(conn.sql.unsafe("select 1"), timeoutMs);
		if (signal.aborted) throw new Error("aborted");
		return conn;
	} catch (e) {
		await conn.dispose();
		throw e;
	}
}

/** The kinds of candidate, most direct first. */
type Directness = 0 | 1 | 2;

function directness(ep: Endpoint): Directness {
	if (ep.kind === "pgOverWs") return 2;
	return isSocketDirectory(ep.host) ? 0 : 1;
}

export interface PlannedProbe {
	endpoint: Endpoint;
	delayMs: number;
}

/**
 * Which candidates to probe, and when: socket candidates only if their socket
 * exists here; each kind (socket, TCP, wss) starts one head-start after the more
 * direct kinds present.
 */
export function planProbes(
	candidates: Endpoint[],
	headStartMs: number,
	socketExists: (socketPath: string) => boolean = fs.existsSync,
): PlannedProbe[] {
	const usable = candidates.filter(
		(ep) => ep.kind !== "tcp" || !isSocketDirectory(ep.host) || socketExists(pgSocketPath(ep.host, ep.port)),
	);
	const present = [...new Set(usable.map(directness))].sort();
	return usable.map((endpoint) => ({ endpoint, delayMs: present.indexOf(directness(endpoint)) * headStartMs }));
}

function raceProbes(
	candidates: Endpoint[],
	getToken: TokenProvider,
	opts: Required<Pick<OpenDatabaseOptions, "probeTimeoutMs" | "tcpHeadStartMs">> & {
		poolOptions: Record<string, unknown>;
	},
): Promise<OpenDb> {
	const planned = planProbes(candidates, opts.tcpHeadStartMs);
	if (planned.length === 0) {
		const offered = candidates.map((ep) => (ep.kind === "tcp" ? `${ep.host}:${ep.port}` : ep.url)).join(", ");
		return Promise.reject(new Error(`no database endpoint reachable: none of [${offered}] is usable here`));
	}
	const ac = new AbortController();
	const attempts = planned.map(({ endpoint, delayMs }) =>
		probe(endpoint, getToken, delayMs, opts.probeTimeoutMs, opts.poolOptions, ac.signal),
	);

	return Promise.any(attempts).then(
		(winner) => {
			ac.abort();
			// Tear down any loser that still resolves after the winner.
			attempts.forEach((p) => {
				void p.then(
					(r) => {
						if (r !== winner) void r.dispose();
					},
					() => {},
				);
			});
			return winner;
		},
		(agg: AggregateError) => {
			ac.abort();
			const reasons = (agg.errors ?? []).map((e) => (e as Error).message).join("; ");
			throw new Error(`no database endpoint reachable: ${reasons}`);
		},
	);
}

/**
 * Ask the broker for access to `db`, then probe the returned candidates and
 * return the first that yields a validated connection (biased to the socket,
 * then TCP). Every new
 * physical Postgres connection requests a fresh token so long-running pools
 * survive token expiry and pg-proxy restarts.
 */
export async function openDatabase(proxy: PgProxyClient, opts: OpenDatabaseOptions): Promise<OpenDb> {
	const requestAccess = () =>
		proxy.requestAccess({
			db: opts.db,
			...(opts.role !== undefined ? { role: opts.role } : {}),
			offer: opts.offer,
		});
	const { candidates } = await requestAccess();
	const getToken = async (): Promise<string> => (await requestAccess()).token;
	return raceProbes(candidates, getToken, {
		probeTimeoutMs: opts.probeTimeoutMs ?? 2500,
		tcpHeadStartMs: opts.tcpHeadStartMs ?? 400,
		poolOptions: opts.poolOptions ?? {},
	});
}
