# Build context: repository root, after pnpm --filter @noveltea/engine build.
# Only the Node runtime and typed tool implementation are installed; no Git,
# native NovelTea binary, application credentials, or Docker client.
FROM alpine:3.22
RUN apk add --no-cache nodejs
WORKDIR /story
COPY packages/engine/dist/sandbox-file-tool.js packages/engine/dist/local-workspace-backend.js packages/engine/dist/fs-utils.js packages/engine/dist/local-git.js packages/engine/dist/noveltea-narrative.js packages/engine/dist/path-confinement.js packages/engine/dist/skills.js packages/engine/dist/subprocess-env.js packages/engine/dist/git-status-format.js /opt/noveltea-tool/
RUN printf '{"type":"module"}\n' > /opt/noveltea-tool/package.json
CMD ["sleep", "infinity"]
