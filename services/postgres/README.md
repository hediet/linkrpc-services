# Fresh PostgreSQL component

This component always initializes a project-scoped named volume. It must never
be configured with a production host path or an existing production volume.

The PostgreSQL 16 Alpine image is pinned by OCI index digest. The server is on
no Docker network and does not listen on TCP (`listen_addresses=''`): its only
listener is the Unix socket `/run/postgresql/.s.PGSQL.5432` in its `socket`
volume, which only its PG proxy mounts (Score Manager's legacy blob store as
well). Authentication uses `trust` only because of that isolation; the PG proxy
is the authentication and authorization boundary for application clients. Do
not give applications the socket volume, a network or published ports; use
password or certificate authentication if that isolation boundary changes.

The database list is an additive desired set. Initial volume creation and every
component reconciliation create any missing listed databases. Adding a database
therefore preserves the existing named volume. Removing a name never drops that
database or its data; destructive database removal is intentionally outside this
component.
