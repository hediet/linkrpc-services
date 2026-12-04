import type * as net from "node:net";
import type { ConnectionProvenance, ConnectionProvenanceProvider } from "@hediet/linkrpc-hub/hub/server";
import type { NodeSocketTransport } from "@hediet/linkrpc-hub/hub/server/node";
import { type ResolveContainerOptions, resolveContainerForSocket } from "../docker-identity";

export interface DockerProvenanceProviderOptions extends ResolveContainerOptions {
	/**
	 * Identity namespace for all keys this provider emits. Default `"docker"`.
	 */
	readonly identityNamespace?: string;
	/**
	 * Require a Docker-assigned container *name* (not just the id) as the
	 * identity key. When true, a container started without a stable name is
	 * refused. Default false (falls back to the container id).
	 */
	readonly requireContainerName?: boolean;
}

/**
 * {@link ConnectionProvenanceProvider} that attests each connection to the
 * Docker container it originates from, using `node-peercred` (`SO_PEERPIDFD`)
 * plus an unforgeable `/proc/<pid>/cgroup` read. All-or-nothing: any peer it
 * cannot fully attest is refused via `{ error }`.
 */
export class DockerProvenanceProvider implements ConnectionProvenanceProvider<NodeSocketTransport> {
	public readonly identityNamespace: string;
	private readonly _requireName: boolean;
	private readonly _resolveOptions: ResolveContainerOptions;

	constructor(options: DockerProvenanceProviderOptions = {}) {
		this.identityNamespace = options.identityNamespace ?? "docker";
		this._requireName = options.requireContainerName ?? false;
		this._resolveOptions = {
			dockerSocketPath: options.dockerSocketPath,
			skipEnrichment: options.skipEnrichment,
		};
	}

	public async resolve(
		transport: NodeSocketTransport,
		signal: AbortSignal,
	): Promise<ConnectionProvenance | { error: string }> {
		const container = await resolveContainerForSocket(transport.socket, {
			...this._resolveOptions,
			signal,
		});
		if ("error" in container) return container;

		const localKey = container.name ?? (this._requireName ? undefined : container.id);
		if (!localKey) {
			return { error: `container ${container.id} has no stable name` };
		}
		// The ConnectionProvenance contract requires identityKey to begin with
		// `${identityNamespace}/` — withProvenance refuses keys that don't.
		const identityKey = `${this.identityNamespace}/${localKey}`;

		const attributes: Record<string, string | number> = { containerId: container.id };
		if (container.name) attributes["containerName"] = container.name;
		if (container.image) attributes["image"] = container.image;

		return { identityKey, attributes };
	}
}
