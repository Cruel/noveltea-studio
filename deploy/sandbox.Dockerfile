# Compose uses the trusted init image's compiled tools. Standalone
# certification may use host dist after pnpm --filter @noveltea/engine build.
ARG ENGINE_SOURCE=host-dist
FROM scratch AS host-dist
COPY packages/engine/dist/ /app/packages/engine/dist/
FROM ${ENGINE_SOURCE} AS engine
FROM alpine:3.22
RUN apk add --no-cache nodejs
WORKDIR /story
COPY --from=engine /app/packages/engine/dist/sandbox-file-tool.js /app/packages/engine/dist/local-workspace-backend.js /app/packages/engine/dist/fs-utils.js /app/packages/engine/dist/local-git.js /app/packages/engine/dist/noveltea-narrative.js /app/packages/engine/dist/path-confinement.js /app/packages/engine/dist/skills.js /app/packages/engine/dist/subprocess-env.js /app/packages/engine/dist/git-status-format.js /opt/noveltea-tool/
RUN printf '{"type":"module"}\n' > /opt/noveltea-tool/package.json
CMD ["sleep", "infinity"]
