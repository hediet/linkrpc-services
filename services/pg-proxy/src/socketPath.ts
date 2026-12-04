// Unix sockets in libpq's convention: a "host" that starts with "/" is the directory of the
// socket `<directory>/.s.PGSQL.<port>`. PostgreSQL itself, pg-proxy's direct socket and every
// PostgreSQL client (postgres-js, psql) use it, so a `tcp` candidate can name a socket without a
// new candidate kind (which would change the pg-proxy interface's schema hash, and with it every
// consumer's grant).

import * as path from "node:path";

export function isSocketDirectory(host: string): boolean {
	return host.startsWith("/");
}

export function pgSocketPath(directory: string, port: number): string {
	return path.join(directory, `.s.PGSQL.${port}`);
}
