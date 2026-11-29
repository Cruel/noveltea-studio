# syntax=docker/dockerfile:1
FROM node:22-trixie-slim AS build
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ ca-certificates && rm -rf /var/lib/apt/lists/*
RUN npm install -g pnpm@11.15.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/web/package.json apps/web/package.json
COPY packages/engine/package.json packages/engine/package.json
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm --filter @noveltea/engine build && pnpm --filter @noveltea/studio build

FROM node:22-trixie-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app /app
# Source entrypoints use the locked tsx loader; no dependency install at runtime.
FROM runtime AS web
WORKDIR /app/apps/web
CMD ["sh", "-ec", "node --import tsx src/db/ready-cli.ts && exec node .output/server/index.mjs"]

FROM runtime AS init
RUN apt-get update && apt-get install -y --no-install-recommends util-linux && rm -rf /var/lib/apt/lists/*
CMD ["sh", "-ec", "flock -n -E 75 /run/noveltea/controller.lock node --import ./apps/web/node_modules/tsx/dist/loader.mjs deploy/compose-init.mjs || { code=$?; if [ \"$code\" = 75 ]; then exec node --import ./apps/web/node_modules/tsx/dist/loader.mjs deploy/compose-init.mjs --verify-only; else exit \"$code\"; fi; }"]

FROM docker:29-cli AS docker-cli
FROM runtime AS controller
RUN apt-get update && apt-get install -y --no-install-recommends util-linux && rm -rf /var/lib/apt/lists/*
COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
WORKDIR /app/apps/web
CMD ["flock", "-n", "-F", "/run/noveltea/controller.lock", "sh", "-ec", "rm -f /run/noveltea/controller.sock; exec node --import tsx src/lib/sandbox-controller-cli.ts"]

FROM runtime AS agent
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates libstdc++6 && rm -rf /var/lib/apt/lists/*
COPY --from=noveltea-cli noveltea /usr/local/bin/noveltea
RUN noveltea --version
WORKDIR /app/apps/web
CMD ["node", "--import", "tsx", "src/lib/agent-worker-cli.ts"]
