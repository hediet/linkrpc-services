// Test helper: spin up a throwaway Postgres in Docker for integration tests.
// Uses only the docker CLI (already a required tool), so no extra npm deps. If
// Docker isn't available the caller should skip — see `isDockerAvailable`.
//
// A random published host port avoids collisions when suites run in parallel;
// `--rm` plus an explicit stop keeps the machine clean even on crash.

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";

export interface DockerPostgres {
	/** postgres:// URL for the trust-auth superuser on the mapped host port. */
	url: string;
	host: string;
	port: number;
	database: string;
	stop(): void;
}

export function isDockerAvailable(): boolean {
	try {
		execFileSync("docker", ["version", "--format", "{{.Server.Version}}"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

/**
 * Start a trust-auth Postgres (the faithful analog of the prod deployment, which
 * uses `POSTGRES_HOST_AUTH_METHOD=trust`). Blocks until it accepts connections.
 */
export function startDockerPostgres(
	opts: { image?: string; database?: string; readyTimeoutMs?: number } = {},
): DockerPostgres {
	const image = opts.image ?? "postgres:16";
	const database = opts.database ?? "personalbot";
	const name = `pgproxy-it-${randomBytes(4).toString("hex")}`;
	const readyTimeoutMs = opts.readyTimeoutMs ?? 60_000;

	execFileSync(
		"docker",
		[
			"run",
			"-d",
			"--rm",
			"--name",
			name,
			"-e",
			"POSTGRES_HOST_AUTH_METHOD=trust",
			"-e",
			`POSTGRES_DB=${database}`,
			"-p",
			"0:5432", // publish to a random free host port
			image,
		],
		{ stdio: "ignore" },
	);

	const stop = (): void => {
		try {
			execFileSync("docker", ["rm", "-f", name], { stdio: "ignore" });
		} catch {
			/* already gone */
		}
	};

	try {
		// Resolve the randomly-assigned host port: "0.0.0.0:49153".
		const mapping = execFileSync("docker", ["port", name, "5432/tcp"], { encoding: "utf8" }).trim();
		const port = Number(mapping.split(":").pop());
		if (!Number.isFinite(port)) throw new Error(`could not parse mapped port from "${mapping}"`);

		// Wait for readiness. Force a TCP check (-h 127.0.0.1): the postgres image's
		// init phase runs a temporary UNIX-socket-only server, so a default
		// pg_isready would pass during init and then the real server restart would
		// reset an established TCP connection. Requiring TCP avoids that race.
		const deadline = Date.now() + readyTimeoutMs;
		for (;;) {
			try {
				execFileSync(
					"docker",
					["exec", name, "pg_isready", "-h", "127.0.0.1", "-U", "postgres", "-d", database],
					{ stdio: "ignore" },
				);
				break;
			} catch {
				if (Date.now() > deadline) throw new Error(`postgres not ready within ${readyTimeoutMs}ms`);
				// brief sync spin-wait before the next readiness poll
				const until = Date.now() + 500;
				while (Date.now() < until) {
					/* busy wait */
				}
			}
		}

		return {
			url: `postgres://postgres@127.0.0.1:${port}/${database}`,
			host: "127.0.0.1",
			port,
			database,
			stop,
		};
	} catch (e) {
		stop();
		throw e;
	}
}
