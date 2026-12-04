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
