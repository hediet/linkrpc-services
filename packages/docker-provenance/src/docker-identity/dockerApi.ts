import * as http from "node:http";

/** Container metadata enriched from the Docker daemon after cgroup attestation. */
export interface ContainerInfo {
	readonly id: string;
	readonly name?: string;
	readonly image?: string;
	readonly labels?: Readonly<Record<string, string>>;
}

/**
 * Look up a container's name, image, and labels from the Docker daemon by id.
 * The cgroup-attested id binds the returned metadata to the connecting
 * container; callers decide which deployment-owned labels are required.
 */
export async function enrichFromDocker(
	id: string,
	options: { socketPath?: string; signal?: AbortSignal } = {},
): Promise<ContainerInfo> {
	const socketPath = options.socketPath ?? "/var/run/docker.sock";
	try {
		const body = await new Promise<string>((resolve, reject) => {
			const req = http.request(
				{ socketPath, path: `/containers/${id}/json`, method: "GET", signal: options.signal },
				(res) => {
					const chunks: Buffer[] = [];
					res.on("data", (c) => chunks.push(c as Buffer));
					res.on("end", () => {
						if (res.statusCode && res.statusCode >= 400) {
							reject(new Error(`docker API ${res.statusCode}`));
						} else {
							resolve(Buffer.concat(chunks).toString("utf8"));
						}
					});
				},
			);
			req.on("error", reject);
			req.end();
		});
		const json = JSON.parse(body) as {
			Name?: string;
			Config?: { Image?: string; Labels?: Record<string, string> };
		};
		// Docker prefixes container names with '/'.
		const name = json.Name?.replace(/^\//, "");
		return { id, name, image: json.Config?.Image, labels: json.Config?.Labels };
	} catch {
		return { id }; // enrichment is best-effort
	}
}
