# linkrpc-services

Reusable [LinkRPC](https://github.com/hediet/linkrpc) infrastructure services, libraries, and [graphb](https://github.com/hediet/graphs) deployment components.

## Packages

- `packages/node-debugger` (`@hediet/linkrpc-node-debugger`) — Out-of-process Node.js inspector/debugger helper over LinkRPC.
- `packages/node-peercred` (`@hediet/node-peercred`) — Linux `SO_PEERCRED` / `SO_PEERPIDFD` native addon for Unix domain sockets.
- `packages/docker-provenance` (`@hediet/linkrpc-docker-provenance`) — Docker container provenance resolution from Unix socket peer credentials.

## Services & Graphb Components

- `services/hub` — LinkRPC Hub container (Unix sockets / local loopback).
- `services/docker-proxy` (`@hediet/linkrpc-docker-proxy`) — Hub provenance proxy that attests connecting containers by `graphb.key`.
- `services/postgres` — Unix-socket-only PostgreSQL 16 container.
- `services/pg-proxy` (`@hediet/linkrpc-pg-proxy`) — Capability-gated PostgreSQL access broker (direct Unix socket + Hub LinkRPC query/access surface).
- `services/blob-service` (`@hediet/linkrpc-blob-service`) — Direct-socket + Hub LinkRPC blob storage backed by PostgreSQL.
- `graphs/` — Reusable `hub-extension.graphs` and `service-socket.graphs` components.

## Using the components from Soll

With `docker` mapped to the Soll Docker library in the consuming project's
`graphb.json`, import [main.soll](main.soll) from a checkout or through Git:

```graphs
const git = $.import("git");
const Services = git.import("github:hediet/linkrpc-services@soll-imports/main.soll");
```

Pass `Services.repository` to `Services.Hub.hub`, `Services.Postgres.postgres`
and `Services.PgProxy.pgProxyStandalone`. It is the directory of the same
revision as the code. `Services.HubClient` and `Services.ServiceSocket` expose
the shared bindings. For a Git import run `soll lock` and commit `soll.lock`.

The [Ansible helper](graphs/ansible-playbook.graphs) can be imported directly
with just the `host` package. Neither it nor the Docker components grant host
access. The caller supplies the machine, capabilities and scopes.

Graphs callers keep their `.graphs` imports, including both exports of
[the proxy component](services/pg-proxy/component.graphs). Its Hub extension
variant still uses the Graphs build pipeline; the [standalone implementation](services/pg-proxy/standalone.graphs)
is shared without loading that pipeline in Soll.

Keep the standalone image context in sync with its [Dockerfile](services/pg-proxy/Dockerfile).
New runtime files under `services/pg-proxy/src` and `packages/node-debugger/src`
are included automatically. Directory filters match literal names, so add new
colocated `*.test.ts` files to the exclusion list. `Dockerfile.dockerignore`
also keeps tests out of direct builds from an unfiltered checkout.
