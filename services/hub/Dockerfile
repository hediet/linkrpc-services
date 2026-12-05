# syntax=docker/dockerfile:1.7

FROM node:22-bookworm-slim

WORKDIR /opt/hub

COPY --from=builder-ca . /usr/local/share/ca-certificates/
RUN apt-get update \
	&& apt-get install -y --no-install-recommends ca-certificates gosu \
	&& update-ca-certificates \
	&& rm -rf /var/lib/apt/lists/*

ENV NODE_USE_SYSTEM_CA=1 \
	NPM_CONFIG_CAFILE=/etc/ssl/certs/ca-certificates.crt

COPY --from=hub_packages hediet-linkrpc-0.0.3.tgz hediet-linkrpc-infra-0.0.3.tgz hediet-linkrpc-hub-0.0.3.tgz ./
COPY prepare-socket-directories.mjs /usr/local/libexec/prepare-hub-socket-directories.mjs
COPY prepare-identity-storage.mjs /usr/local/libexec/prepare-hub-identity-storage.mjs

RUN npm init -y >/dev/null \
	&& npm install --omit=dev --legacy-peer-deps ./hediet-linkrpc-0.0.3.tgz ./hediet-linkrpc-infra-0.0.3.tgz ./hediet-linkrpc-hub-0.0.3.tgz \
	&& npm cache clean --force \
	&& install -d -o node -g node /var/lib/hub

RUN printf '%s\n' \
	'#!/bin/sh' \
	'set -eu' \
	'for directory in /var/lib/hub /run/hub/direct /run/hub/extensions /run/hub/channels/global /run/hub/host; do' \
	'	if [ -d "$directory" ]; then chown node:node "$directory"; fi' \
	'done' \
	'gosu node node /usr/local/libexec/prepare-hub-identity-storage.mjs /var/lib/hub' \
	'gosu node node /usr/local/libexec/prepare-hub-socket-directories.mjs "$1"' \
	'exec gosu node /opt/hub/node_modules/.bin/linkrpc-hub "$@"' \
	> /usr/local/bin/hub-entrypoint \
	&& chmod 0755 /usr/local/bin/hub-entrypoint

ENTRYPOINT ["/usr/local/bin/hub-entrypoint"]
