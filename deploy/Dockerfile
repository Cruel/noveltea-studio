# syntax=docker/dockerfile:1
FROM node:22-trixie-slim AS dependencies
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ ca-certificates && rm -rf /var/lib/apt/lists/*
RUN npm install -g pnpm@11.15.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/web/package.json apps/web/package.json
COPY packages/engine/package.json packages/engine/package.json
# Retain downloaded packages across lockfile changes without shipping the store.
RUN --mount=type=cache,id=noveltea-studio-pnpm,target=/pnpm/store,sharing=locked \
    pnpm install --frozen-lockfile --store-dir=/pnpm/store

# Engine and sandbox compilation do not depend on the Web source or bundle.
FROM dependencies AS engine-build
COPY tsconfig.base.json ./
COPY packages/engine/tsconfig.json packages/engine/tsconfig.json
COPY packages/engine/src/ packages/engine/src/
RUN pnpm --filter @noveltea/engine build

FROM engine-build AS web-build
COPY apps/web/tsconfig.json apps/web/vite.config.ts apps/web/components.json apps/web/
COPY apps/web/plugins/ apps/web/plugins/
COPY apps/web/src/ apps/web/src/
RUN pnpm --filter @noveltea/studio build

# Only the fixed typed-tool module allowlist enters the untrusted sandbox.
FROM alpine:3.22 AS sandbox
RUN apk add --no-cache nodejs
WORKDIR /story
COPY --from=engine-build /app/packages/engine/dist/sandbox-file-tool.js /app/packages/engine/dist/local-workspace-backend.js /app/packages/engine/dist/fs-utils.js /app/packages/engine/dist/local-git.js /app/packages/engine/dist/noveltea-narrative.js /app/packages/engine/dist/path-confinement.js /app/packages/engine/dist/skills.js /app/packages/engine/dist/subprocess-env.js /app/packages/engine/dist/git-status-format.js /opt/noveltea-tool/
RUN printf '{"type":"module"}\n' > /opt/noveltea-tool/package.json
CMD ["sleep", "infinity"]

# The shared server payload deliberately excludes UI sources, the Vite output,
# developer configuration, and unrelated tests. BuildKit can cache it independently.
FROM scratch AS server-files
COPY --from=engine-build /app/packages/engine/dist/ /app/packages/engine/dist/
COPY tsconfig.base.json /app/tsconfig.base.json
COPY apps/web/tsconfig.json /app/apps/web/tsconfig.json
COPY apps/web/src/db/ /app/apps/web/src/db/
COPY apps/web/src/lib/ /app/apps/web/src/lib/
COPY deploy/health.mjs /app/deploy/health.mjs

FROM node:22-trixie-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
# Keep OS package installation independent of both app source and lockfile.
# The identical linked dependency layer preserves workspace symlinks, native
# modules and the locked tsx loader across the trusted targets.

FROM runtime AS web
RUN apt-get update && apt-get install -y --no-install-recommends util-linux && rm -rf /var/lib/apt/lists/*
COPY --link --from=dependencies /app/ /app/
COPY --link --from=server-files /app/ /app/
COPY --link --from=web-build /app/apps/web/.output/ /app/apps/web/.output/
WORKDIR /app/apps/web
CMD ["sh", "-ec", "node --import tsx src/db/ready-cli.ts && exec node .output/server/index.mjs"]

FROM runtime AS lifecycle-tools
RUN apt-get update && apt-get install -y --no-install-recommends util-linux && rm -rf /var/lib/apt/lists/*

FROM lifecycle-tools AS init
COPY --link --from=dependencies /app/ /app/
COPY --link --from=server-files /app/ /app/
COPY --link deploy/compose-init.mjs /app/deploy/compose-init.mjs
CMD ["sh", "-ec", "flock -n -E 75 /run/noveltea/controller.lock node --import ./apps/web/node_modules/tsx/dist/loader.mjs deploy/compose-init.mjs || { code=$?; if [ \"$code\" = 75 ]; then exec node --import ./apps/web/node_modules/tsx/dist/loader.mjs deploy/compose-init.mjs --verify-only; else exit \"$code\"; fi; }"]

FROM docker:29-cli AS docker-cli
FROM lifecycle-tools AS maintenance
RUN apt-get update && apt-get install -y --no-install-recommends git lsof ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --link --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --link --from=dependencies /app/ /app/
COPY --link --from=server-files /app/ /app/
COPY --link docs/milestone-4-cutover-design.md /app/docs/milestone-4-cutover-design.md
WORKDIR /app/apps/web
ENTRYPOINT ["node", "--import", "tsx", "src/db/maintenance/cli.ts"]

FROM lifecycle-tools AS controller
COPY --link --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --link --from=dependencies /app/ /app/
COPY --link --from=server-files /app/ /app/
WORKDIR /app/apps/web
CMD ["flock", "-n", "-F", "/run/noveltea/controller.lock", "sh", "-ec", "rm -f /run/noveltea/controller.sock; exec node --import tsx src/lib/sandbox-controller-cli.ts"]

FROM runtime AS agent
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates libstdc++6 util-linux && rm -rf /var/lib/apt/lists/*
COPY --from=noveltea-cli noveltea /usr/local/bin/noveltea
RUN noveltea --version
COPY --link --from=dependencies /app/ /app/
COPY --link --from=server-files /app/ /app/
# The opt-in Compose certification executes this probe inside the real agent.
COPY --link apps/web/test/compose-probe.ts /app/apps/web/test/compose-probe.ts
WORKDIR /app/apps/web
CMD ["node", "--import", "tsx", "src/lib/agent-worker-cli.ts"]
