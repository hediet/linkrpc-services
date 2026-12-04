// The data-plane front: terminate a Postgres frontend just far enough to verify
// a broker token, then splice the connection to the real backend.
//
// Flow (Approach: challenge-then-reoriginate):
//   1. Read the client's startup (answering SSL/GSS requests with "no").
//   2. Challenge with AuthenticationCleartextPassword and read the password —
//      which is really the broker-minted token — and verify it.
//   3. Dial the real backend and send *our own* StartupMessage using the real
//      role. The backend (trust auth today) replies AuthenticationOk /
//      ParameterStatus* / BackendKeyData / ReadyForQuery.
//   4. Pure byte-splice both directions. The backend's own AuthenticationOk
//      flows to the client, completing its handshake — so there is exactly one
//      AuthenticationOk and the client sees real server parameters + BackendKeyData.
//
// We never send AuthenticationOk ourselves, which is what keeps the spliced
// stream a faithful, un-duplicated Postgres conversation. The real credential
// lives only here. A future introspection tap goes on the two `pipe`s in step 4.

import * as net from "node:net";
import type { Duplex } from "node:stream";
import type { BackendTarget } from "./backends";
import { isSocketDirectory, pgSocketPath } from "./socketPath";
import type { TokenClaims } from "./tokens";

const SSL_REQUEST_CODE = 80_877_103;
const GSSENC_REQUEST_CODE = 80_877_104;
const PROTOCOL_VERSION_3 = 196_608;

export interface PgFrontDeps {
	/** Verify a bearer token; return its claims or null. */
	verifyToken: (token: string) => TokenClaims | null;
	/** Resolve the real backend for a logical db, or null if not allowed. */
	resolve: (db: string) => BackendTarget | null;
	log: (msg: string) => void;
}

/** Minimal pull-reader over a Duplex in flowing mode; detach hands back leftovers. */
class MessageReader {
	private _buf: Buffer = Buffer.alloc(0);
	private _waiter: { need: number; resolve: () => void; reject: (e: Error) => void } | null = null;
	private _closedErr: Error | null = null;
	private readonly _onData = (d: Buffer): void => {
		this._buf = this._buf.length === 0 ? d : Buffer.concat([this._buf, d]);
		this._check();
	};
	private readonly _onClose = (): void => {
		this._closedErr ??= new Error("client closed during handshake");
		if (this._waiter) {
			const w = this._waiter;
			this._waiter = null;
			w.reject(this._closedErr);
		}
	};

	constructor(private readonly _sock: Duplex) {
		_sock.on("data", this._onData);
		_sock.once("close", this._onClose);
		_sock.once("error", this._onClose);
	}

	private _check(): void {
		if (this._waiter && this._buf.length >= this._waiter.need) {
			const w = this._waiter;
			this._waiter = null;
			w.resolve();
		}
	}

	private _need(n: number): Promise<void> {
		if (this._closedErr) return Promise.reject(this._closedErr);
		if (this._buf.length >= n) return Promise.resolve();
		return new Promise((resolve, reject) => {
			this._waiter = { need: n, resolve, reject };
		});
	}

	private _take(n: number): Buffer {
		const out = this._buf.subarray(0, n);
		this._buf = this._buf.subarray(n);
		return out;
	}

	/** Read a length-prefixed message with NO type byte (startup / SSL request). */
	async readUntyped(): Promise<Buffer> {
		await this._need(4);
		const len = this._buf.readUInt32BE(0);
		if (len < 4 || len > 1_000_000) throw new Error(`bad startup length ${len}`);
		await this._need(len);
		return this._take(len); // includes the 4-byte length prefix
	}

	/** Read a message with a 1-byte type + 4-byte length (regular protocol). */
	async readTyped(): Promise<{ type: number; body: Buffer }> {
		await this._need(5);
		const type = this._buf.readUInt8(0);
		const len = this._buf.readUInt32BE(1);
		if (len < 4 || len > 10_000_000) throw new Error(`bad message length ${len}`);
		await this._need(1 + len);
		const msg = this._take(1 + len);
		return { type, body: msg.subarray(5) };
	}

	/** Stop reading; return any bytes we buffered past the last consumed message. */
	detach(): Buffer {
		this._sock.removeListener("data", this._onData);
		this._sock.removeListener("close", this._onClose);
		this._sock.removeListener("error", this._onClose);
		const rest = this._buf;
		this._buf = Buffer.alloc(0);
		return rest;
	}
}

function authCleartextRequest(): Buffer {
	const b = Buffer.alloc(9);
	b.writeUInt8(0x52, 0); // 'R'
	b.writeUInt32BE(8, 1);
	b.writeUInt32BE(3, 5); // AuthenticationCleartextPassword
	return b;
}

function errorResponse(code: string, message: string): Buffer {
	const fields = Buffer.concat([
		Buffer.from(`S${"FATAL"}\0`, "utf8"),
		Buffer.from(`C${code}\0`, "utf8"),
		Buffer.from(`M${message}\0`, "utf8"),
		Buffer.from([0]),
	]);
	const b = Buffer.alloc(5 + fields.length);
	b.writeUInt8(0x45, 0); // 'E'
	b.writeUInt32BE(4 + fields.length, 1);
	fields.copy(b, 5);
	return b;
}

/** Build a StartupMessage from key/value params (protocol 3.0). */
function buildStartup(params: Record<string, string>): Buffer {
	const parts: Buffer[] = [];
	for (const [k, v] of Object.entries(params)) {
		parts.push(Buffer.from(`${k}\0${v}\0`, "utf8"));
	}
	const body = Buffer.concat([...parts, Buffer.from([0])]);
	const b = Buffer.alloc(8 + body.length);
	b.writeUInt32BE(8 + body.length, 0);
	b.writeUInt32BE(PROTOCOL_VERSION_3, 4);
	body.copy(b, 8);
	return b;
}

/** Parse a StartupMessage body (after the 4-byte length) into params. */
function parseStartupParams(msg: Buffer): { protocol: number; params: Record<string, string> } {
	const protocol = msg.readUInt32BE(4);
	const params: Record<string, string> = {};
	let i = 8;
	while (i < msg.length) {
		const keyEnd = msg.indexOf(0, i);
		if (keyEnd < 0 || keyEnd === i) break;
		const key = msg.toString("utf8", i, keyEnd);
		const valEnd = msg.indexOf(0, keyEnd + 1);
		if (valEnd < 0) break;
		params[key] = msg.toString("utf8", keyEnd + 1, valEnd);
		i = valEnd + 1;
	}
	return { protocol, params };
}

/** Read the password (token) from a PasswordMessage body. */
function parsePassword(body: Buffer): string {
	const end = body.indexOf(0);
	return body.toString("utf8", 0, end < 0 ? body.length : end);
}

/**
 * Serve one frontend connection: authenticate the token, then splice to the
 * real backend. Works for any Duplex (a TCP socket or a ws-backed stream).
 */
export async function servePgFront(client: Duplex, deps: PgFrontDeps): Promise<void> {
	const reader = new MessageReader(client);
	const write = (b: Buffer): void => {
		client.write(b);
	};
	const fail = (code: string, message: string): void => {
		try {
			client.write(errorResponse(code, message));
		} catch {
			/* ignore */
		}
		client.end();
	};

	try {
		// 1) Read startup, answering SSL/GSS negotiation with a plain "no".
		let startup: Buffer | undefined;
		for (;;) {
			const msg = await reader.readUntyped();
			const code = msg.readUInt32BE(4);
			if (code === SSL_REQUEST_CODE || code === GSSENC_REQUEST_CODE) {
				write(Buffer.from("N")); // SSL/GSS not supported on this front
				continue;
			}
			startup = msg;
			break;
		}
		const { protocol, params: clientParams } = parseStartupParams(startup);
		if (protocol !== PROTOCOL_VERSION_3) {
			fail("08000", `unsupported protocol ${protocol}`);
			return;
		}

		// 2) Challenge for the token and verify it.
		write(authCleartextRequest());
		const pwMsg = await reader.readTyped();
		if (pwMsg.type !== 0x70) {
			// 'p'
			fail("08P01", "expected password message");
			return;
		}
		const token = parsePassword(pwMsg.body);
		const claims = deps.verifyToken(token);
		if (!claims) {
			fail("28P01", "invalid or expired access token");
			return;
		}
		const target = deps.resolve(claims.db);
		if (!target) {
			fail("3D000", `database "${claims.db}" is not available`);
			return;
		}

		// 3) Dial the real backend and re-originate the startup as the real role.
		const backend = net.createConnection(
			isSocketDirectory(target.host)
				? { path: pgSocketPath(target.host, target.port) }
				: { host: target.host, port: target.port },
		);
		backend.on("error", (e) => {
			deps.log(`backend error: ${e.message}`);
			client.destroy();
		});
		await new Promise<void>((resolve, reject) => {
			backend.once("connect", resolve);
			backend.once("error", reject);
		});
		const backendStartup: Record<string, string> = {
			user: target.user,
			database: target.database,
		};
		if (clientParams.application_name) backendStartup.application_name = clientParams.application_name;
		backend.write(buildStartup(backendStartup));

		// 4) Splice. The backend's own AuthenticationOk/params/ReadyForQuery flow
		//    to the client, completing its handshake. Future: tap these pipes.
		const leftover = reader.detach();
		if (leftover.length > 0) backend.write(leftover);
		client.pipe(backend);
		backend.pipe(client);
		const teardown = (): void => {
			client.destroy();
			backend.destroy();
		};
		client.once("close", teardown);
		backend.once("close", teardown);
		client.once("error", teardown);
		deps.log(
			`spliced db="${claims.db}"${claims.role ? ` role="${claims.role}"` : ""} -> ${target.host}:${target.port}/${target.database}`,
		);
	} catch (e) {
		deps.log(`front handshake failed: ${(e as Error).message}`);
		try {
			client.destroy();
		} catch {
			/* ignore */
		}
	}
}
