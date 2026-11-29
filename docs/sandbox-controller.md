# Thread-scoped Docker sandbox controller

ADR 0005 uses the same typed file tools in both local and hosted execution. The
sandbox controller is a separate trusted process; only it gets the host
rootless Docker socket. The agent worker gets a private Unix socket and bearer
token file. The sandbox gets neither socket, token, Studio data, Git metadata,
nor credentials.

## Build and run

Build the image with the compiled engine's fixed file-tool entrypoint:

```sh
docker build -f deploy/Dockerfile --target sandbox -t noveltea-studio-sandbox:local .
```

For Compose deployments, the same image is built automatically by `docker compose up -d --build`. The standalone build is only needed when running the controller outside Compose.

The controller entrypoint is `pnpm --filter @noveltea/studio sandbox-controller`.
Run it against a rootless Docker daemon with cgroup v2/systemd and an existing
migrated Studio catalog. Its environment must specify:

- `STUDIO_GIT_CACHE_DIR`: mounted `noveltea-cache` root, at the same absolute path
  as the worker's catalog records.
- `STUDIO_DATA_DIR` and (for Postgres) `DATABASE_URL`: catalog connection only;
  use read-only PostgreSQL credentials with SELECT on Threads and Stories.
  SQLite uses a read-only connection to the existing database and requires its
  WAL/SHM files or directory permissions for SQLite to maintain shared state.
- `NT_SANDBOX_SOCKET`, `NT_SANDBOX_TOKEN_FILE`: absolute paths on a private
  shared runtime directory. The token file must be a regular 0600 file
  containing at least 48 characters.
- `NT_SANDBOX_CACHE_VOLUME`, `NT_SANDBOX_SKILLS_VOLUME`: distinct existing
  named volumes. The cache volume must correspond to the mounted cache root;
  the skills volume must contain the installed skills inventory at its root.
- `NT_SANDBOX_IMAGE`: a prebuilt image, resolved to a local immutable image ID.
  `NT_SANDBOX_NAMESPACE`: unique per deployment; only one controller may own
  that namespace and private socket.

Set `NT_REQUIRE_SANDBOX_TOOLS=1`, the socket and token file on the trusted
worker. The engine resolves the Docker backend at graph construction, without
falling back to local tools if the controller is unavailable. The worker's
skills inventory must be the same as the controller's mounted inventory.
The native CLI and Git are deliberately not installed in the Alpine sandbox.

Read-only steps share a container with concurrent execution. Writable steps
acquire an exclusive lease; disposal stops the container with zero grace
period and removes it before the engine snapshots the draft. The controller
reaps idle leases after five minutes; a live writer renews its lease once a
minute even while the model is thinking. Worker death stops renewal. The
controller reconciles containers in its
deployment namespace at startup. If a controller dies without unlinking its
Unix socket, verify the previous process is gone before removing the stale
socket and restarting; never unlink an active controller socket. If the
worker dies, orphan writers must be quiesced before trusted Git recovery;
the remote-worker startup integration is tracked in #29/#30.

The Compose service topology, credential allowlists and Postgres grants are
tracked by #30, not this controller entrypoint.

## Certification

```sh
pnpm --filter @noveltea/studio exec tsx --test test/sandbox-controller.test.ts
NT_DOCKER_TEST=1 pnpm --filter @noveltea/studio exec tsx --test test/sandbox-controller.test.ts
```

The opt-in test uses uniquely named temporary cache/skills volumes and
containers, verifies real subpath mounts and network isolation, and drives a
complete scripted StoryEngine Turn with real native validation and Git.
`NT_SANDBOX_TEST_IMAGE` overrides the test image tag.
