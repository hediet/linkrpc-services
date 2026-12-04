import type * as net from "node:net";
import { openPeerProcess, type PeerProcessHandle } from "node-peercred";
import { readContainerIdForPid } from "./cgroup";
import { type ContainerInfo, enrichFromDocker } from "./dockerApi";

export { parseContainerIdFromCgroup } from "./cgroup";
export type { ContainerInfo } from "./dockerApi";

export interface ResolveContainerOptions {
	/** Path to the Docker socket for name/image enrichment. Default `/var/run/docker.sock`. */
	readonly dockerSocketPath?: string;
	/** Skip the Docker daemon round-trip and return id only. */
	readonly skipEnrichment?: boolean;
	readonly signal?: AbortSignal;
}

/**
 * Resolve the container behind a connected Unix socket, race-safe against an
 * adversarial peer.
 *
 * Pipeline:
 *   1. `SO_PEERPIDFD` -> a non-reusable handle to the peer process incarnation.
 *   2. Inside a liveness guard, read `/proc/<pid>/cgroup` -> container id
 *      (the unforgeable trust anchor; throws if the peer died, i.e. pid reuse).
 *   3. Best-effort enrich name/image via the Docker daemon (never trusted).
 *
 * @returns the container info, or `{ error }` if the peer could not be
 *          attested (e.g. kernel < 6.5, not containerized, or pid reuse).
 */
export async function resolveContainerForSocket(
	socket: net.Socket,
	options: ResolveContainerOptions = {},
): Promise<ContainerInfo | { error: string }> {
	let handle: PeerProcessHandle;
	try {
		handle = openPeerProcess(socket);
	} catch (err) {
		const e = err as NodeJS.ErrnoException;
		if (e.code === "ENOPROTOOPT") {
			return { error: "SO_PEERPIDFD unavailable (kernel < 6.5); refusing un-attestable peer" };
		}
		return { error: `peercred failed: ${e.message}` };
	}

	try {
		// Trust anchor: cgroup read bracketed by the pidfd liveness check.
		let idResult: { id: string } | { error: string };
		try {
			idResult = handle.runWithLivenessGuard((creds) => readContainerIdForPid(creds.pid));
		} catch (err) {
			return { error: (err as Error).message };
		}
		if ("error" in idResult) return idResult;

		if (options.skipEnrichment) return { id: idResult.id };
		return await enrichFromDocker(idResult.id, {
			socketPath: options.dockerSocketPath,
			signal: options.signal,
		});
	} finally {
		handle.dispose();
	}
}
