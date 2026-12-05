# syntax=docker/dockerfile:1.7

FROM node:22-bookworm-slim
WORKDIR /repo
COPY --from=builder-ca . /usr/local/share/ca-certificates/
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && update-ca-certificates && rm -rf /var/lib/apt/lists/*
ENV NODE_USE_SYSTEM_CA=1 NPM_CONFIG_CAFILE=/etc/ssl/certs/ca-certificates.crt
RUN corepack enable

COPY package.json pnpm-workspace.yaml tsconfig.json ./
COPY external/linkrpc ./external/linkrpc
COPY packages/node-debugger ./packages/node-debugger
COPY services/pg-proxy ./services/pg-proxy

RUN pnpm install --filter @hediet/linkrpc-pg-proxy... --no-frozen-lockfile

WORKDIR /repo/services/pg-proxy
CMD ["node", "--import", "tsx", "src/main.ts"]
