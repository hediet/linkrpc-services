import * as fs from "node:fs";

/**
 * Parse a container id out of a `/proc/<pid>/cgroup` body.
 *
 * The container id is assigned by the runtime in the *host* cgroup hierarchy,
 * which a process inside a container cannot rewrite — so this is unforgeable by
 * the peer. Handles the common cgroup v2 (`0::/...`) and v1 forms:
 *   - `0::/system.slice/docker-<64hex>.scope`
 *   - `0::/docker/<64hex>`
 *   - `.../kubepods/.../<64hex>`
 *
 * @returns the 64-hex container id, or undefined if none is present.
 */
export function parseContainerIdFromCgroup(cgroupText: string): string | undefined {
	// Match a 64-char lowercase hex id, optionally wrapped as `docker-<id>.scope`.
	const re = /(?:^|[/-])([0-9a-f]{64})(?:\.scope)?\b/m;
	const m = re.exec(cgroupText);
	return m?.[1];
}

/**
 * Read `/proc/<pid>/cgroup` and extract the container id. The read must be
 * performed inside a {@link import('node-peercred').PeerProcessHandle}
 * liveness guard by the caller, so a recycled pid cannot be trusted.
 *
 * @returns the container id, or `{ error }` if the pid has no container cgroup
 *          or could not be read.
 */
export function readContainerIdForPid(pid: number): { id: string } | { error: string } {
	let text: string;
	try {
		text = fs.readFileSync(`/proc/${pid}/cgroup`, "utf8");
	} catch (err) {
		return { error: `cannot read /proc/${pid}/cgroup: ${(err as Error).message}` };
	}
	const id = parseContainerIdFromCgroup(text);
	if (!id) return { error: `pid ${pid} is not in a recognizable container cgroup` };
	return { id };
}
