# syntax=docker/dockerfile:1.7

FROM node:22-bookworm-slim
WORKDIR /repo
COPY --from=builder-ca . /usr/local/share/ca-certificates/
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && update-ca-certificates && rm -rf /var/lib/apt/lists/*
ENV NODE_USE_SYSTEM_CA=1 NPM_CONFIG_CAFILE=/etc/ssl/certs/ca-certificates.crt
RUN corepack enable

COPY package.json pnpm-workspace.yaml tsconfig.json ./
COPY external/linkrpc/hediet-linkrpc-0.0.3.tgz external/linkrpc/hediet-linkrpc-infra-0.0.3.tgz ./external/linkrpc/
COPY packages/node-debugger/package.json packages/node-debugger/tsconfig.json ./packages/node-debugger/
COPY services/pg-proxy/package.json services/pg-proxy/tsconfig.json ./services/pg-proxy/
RUN pnpm install --filter @hediet/linkrpc-pg-proxy... --no-frozen-lockfile

COPY packages/node-debugger/src ./packages/node-debugger/src
COPY services/pg-proxy/src ./services/pg-proxy/src

WORKDIR /repo/services/pg-proxy
CMD ["node", "--import", "tsx", "src/main.ts"]
