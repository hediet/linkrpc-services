FROM postgres:16-alpine@sha256:57c72fd2a128e416c7fcc499958864df5301e940bca0a56f58fddf30ffc07777

COPY --chmod=0555 init-databases.sh /docker-entrypoint-initdb.d/10-init-databases.sh
COPY --chmod=0555 init-databases.sh /usr/local/bin/ensure-databases
COPY --chmod=0555 verify-databases.sh /usr/local/bin/verify-databases
