import type * as net from "node:net";
import { close, pidfdIsAlive, readPeerCred, readPeerPidfd, type Ucred } from "./ffi";

export type { Ucred } from "./ffi";

/** Kernel-attested credentials of the peer at connect time. */
export interface PeerCredentials extends Ucred {}

/** Extract the raw file descriptor backing a connected socket. */
function socketFd(socket: net.Socket): number {
	// Node hides the fd; on Linux UDS it is available on the internal handle.
	const fd = (socket as unknown as { _handle?: { fd?: number } })._handle?.fd;
	if (typeof fd !== "number" || fd < 0) {
		throw new Error("socket has no accessible file descriptor (not a connected Unix socket?)");
	}
	return fd;
}

/**
 * Read `SO_PEERCRED` for a connected Unix-domain socket.
 *
 * The returned pid/uid/gid are kernel-attested for the *connect instant*. The
 * pid is racy on its own (it can be recycled after the peer exits); prefer
 * {@link openPeerProcess} when you must trust a pid->container lookup against
 * an adversarial peer.
 */
export function getPeerCredentials(socket: net.Socket): PeerCredentials {
	return readPeerCred(socketFd(socket));
}

/**
 * A handle to the *specific process incarnation* on the other end of the
 * socket, backed by a pidfd (`SO_PEERPIDFD`, Linux >= 6.5). Unlike a bare pid,
 * a pidfd can never be reused: once the peer exits it goes stale, which is the
 * signal {@link runWithLivenessGuard} relies on to close the pid-reuse race.
 *
 * Always {@link dispose} (or `using`) to release the underlying fd.
 */
export interface PeerProcessHandle extends Disposable {
	readonly credentials: PeerCredentials;
	/** True iff the original peer incarnation is still running. */
	isAlive(): boolean;
	/**
	 * Run `fn` bracketed by a post-hoc liveness check. If the peer process had
	 * already exited (so any pid-based lookup `fn` performed could have hit a
	 * *recycled* pid), this throws instead of returning a possibly-spoofed
	 * result. See README for the correctness argument.
	 */
	runWithLivenessGuard<T>(fn: (creds: PeerCredentials) => T): T;
	dispose(): void;
	[Symbol.dispose](): void;
}

/**
 * Open a {@link PeerProcessHandle} for a connected Unix socket using
 * `SO_PEERPIDFD`. Throws with `code === 'ENOPROTOOPT'` on kernels < 6.5 — the
 * caller decides whether to refuse the connection or fall back to a racy,
 * explicitly-trusted pid path.
 */
export function openPeerProcess(socket: net.Socket): PeerProcessHandle {
	const fd = socketFd(socket);
	const credentials = readPeerCred(fd);
	const pidfd = readPeerPidfd(fd);
	let closed = false;

	const isAlive = (): boolean => {
		if (closed) throw new Error("PeerProcessHandle already disposed");
		return pidfdIsAlive(pidfd);
	};
	const dispose = (): void => {
		if (closed) return;
		closed = true;
		close(pidfd);
	};

	return {
		credentials,
		isAlive,
		runWithLivenessGuard<T>(fn: (creds: PeerCredentials) => T): T {
			const result = fn(credentials);
			// If the peer died at any point, its pid could have been freed and
			// recycled, so anything `fn` read via /proc/<pid> is untrustworthy.
			if (!isAlive()) {
				throw new Error("peer process exited during provenance lookup (possible pid reuse) — refusing");
			}
			return result;
		},
		dispose,
		[Symbol.dispose]: dispose,
	};
}
