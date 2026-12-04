FROM node:22-bookworm-slim

# Generic Node service runtime.
#
# Every ordinary deployable Node service in this repository uses this image. It carries a Node
# runtime and nothing else: no monorepo checkout, no package manager install, no compiler, no
# Typst, no Azure CLI and no Docker tooling. The service dependencies and package-owned files arrive
# through separate immutable BuildKit contexts, so this Dockerfile never sees the monorepo checkout
# and its own build context stays limited to this directory.
#
# Deployed packages keep their own scripts, so Compose selects the entry point per service with an
# explicit `command`. The image runs as root to match the ownership of the named volumes these
# services already have on disk; capability-specific images extend this one instead of adding
# tooling here.

WORKDIR /app
COPY --from=dependencies . /app/node_modules
COPY --from=app . /app

CMD ["node", "--version"]
