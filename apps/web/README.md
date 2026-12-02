# NovelTea Studio Web

Run from the monorepo root with Node 22.22+ and pnpm:

```sh
pnpm install
pnpm dev
```

Open http://127.0.0.1:3000. By default, `STUDIO_AUTH_MODE=local` seeds a local admin and needs no OAuth configuration. Local mode rejects non-loopback listeners; do not expose it through a public reverse proxy. Production builds use `pnpm build` and `pnpm --filter @noveltea/studio start` (loopback binding by default).

## Authentication

Set `STUDIO_AUTH_MODE=oauth` in the root environment to test multi-user authentication. Configure `BETTER_AUTH_URL` to the browser-visible origin (HTTPS, or loopback HTTP for local testing), a random `BETTER_AUTH_SECRET` of at least 32 characters, and a canonical base64 32-byte `NT_PI_CREDENTIAL_KEY` for embedded mode. Configure at least one complete provider pair; omit both variables for an unused provider.

- GitHub: `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` from a GitHub App with repository and pull-request permissions, not a classic OAuth App. Register the callback `<origin>/api/auth/callback/github`.
- GitLab: `GITLAB_CLIENT_ID` and `GITLAB_CLIENT_SECRET` from an OAuth application with `api` and `write_repository` permissions. Register `<origin>/api/auth/callback/gitlab`.

Each configured GitHub or GitLab login identity automatically becomes a login-backed Git connection on its first authenticated Studio request. Link additional login methods in Settings even when their email differs, or authorize separate Git identities without granting sign-in access. Explicitly disconnected connections remain disconnected; automatic provisioning never replaces an independent grant or changes a Repository binding. OAuth mode disallows host-path repositories and does not use local Pi credentials. Model execution uses the encrypted per-user Pi credential vault. Better Auth's state and rate limits are stored in the shared Kysely database; raw Git provider tokens are not available through browser auth endpoints.

After building, run `pnpm --filter @noveltea/studio test:auth:http` to verify the production authentication boundary without live provider credentials.

## Persistence

- `.env` (at the repository root, copied from `.env.example`): loaded automatically for local development, Vite, and LangGraph Studio without overwriting shell environment variables.
- `STUDIO_DATA_DIR`: directory for Pi sessions, checkpoints and the default SQLite database (defaults to `.local/studio` relative to the Web package).
- `STUDIO_GIT_CACHE_DIR`: separate workspace root (defaults to the data directory path with a `-git` suffix). It must not overlap the data directory.
- `DATABASE_URL`: optional PostgreSQL connection URL. When set, startup migrates that database's selected schema instead of SQLite. The Git data directory remains local.
- `pnpm --filter @noveltea/studio migrate`: apply the Kysely migrations explicitly; normal startup also migrates.
- `pnpm --filter @noveltea/studio typegen` / `typegen:check`: regenerate or verify the physical schema types from a fresh SQLite database.
- `pnpm --filter @noveltea/studio schema:parity`: check SQLite and, with `DATABASE_URL` or `NT_TEST_PG_URL`, compare PostgreSQL schema and value conversions. PostgreSQL conformance tests create and drop uniquely named schemas and require permission to create schemas. Never use a privileged production connection for testing.
- `pnpm --filter @noveltea/studio test:browser`: after building, exercise the production UI using Chromium (`pnpm --filter @noveltea/studio exec playwright install chromium` if necessary).

Kysely owns application records only. LangGraph execution state, Pi conversation history and canonical Story data do not belong in these tables. Runtime writes use replayable database-only transactions; Git effects belong to StoryRepoManager.

## Stories and Threads

Managed Stories start with a `story/` directory tracked by an empty `.gitkeep` on `main`; both managed and connected Stories receive an initial Main Thread. Connect a local repository by its absolute Git root and optionally provide a committed Story subdirectory (e.g. `story`). New Threads branch from the repository's committed HEAD (or freshly fetched remote default branch), never from dirty files in the primary checkout. Each Thread records its attachment base SHA independently.

New Story offers only registered repositories and the option to create a new Studio-managed repository. Use **Repositories** (/repos) to see the owner-scoped catalog, and **Add repository** (/repos/add) to search writable GitHub App installations and GitLab member projects across authorized Git connections. Registration creates a catalog record without cloning. Choose the Git identity explicitly when more than one can access a repository; use the repository detail view to rebind it or refresh verified metadata. Local mode can register an existing canonical local Git checkout. Select a registered repository and enter its committed Story subdirectory. Remote URLs are derived server-side, never accepted from the browser.

For GitHub installation access management, configure the GitHub App setup URL as `<origin>/api/github/install/callback` and enable **Redirect on update**. Set `GITHUB_APP_SLUG` for the login-backed GitHub App and `GITHUB_GIT_APP_SLUG` for an independent GitHub App if configured. The installation return reopens the Add Repository page and rechecks access with existing authorized Git connections; it does not link a login, trust installation IDs supplied by the browser, or register a repository automatically. Reauthorize expired grants under Settings → Git.

The workspace root contains durable `managed/<owner>/<repository>/` repositories and linked worktrees, evictable `remotes/<owner>/<repository>/` repositories and linked worktrees, and local-mode host-repository worktrees. Remote limits are configured by `STUDIO_GIT_OWNER_BYTES`, `STUDIO_GIT_GLOBAL_BYTES`, `STUDIO_GIT_STORY_BYTES`, and `STUDIO_GIT_STORY_BLOBS` (defaults in `.env.example`). Active or archived Thread rows, unpushed Studio branches, and retained NovelTea refs prevent eviction. A previously evicted remote Story can be attached again. Cache limits are application-level admission and eviction limits, not filesystem quotas: operators should also bound the workspace volume itself to constrain transient Git transfer and agent-write growth. Existing pre-segmentation local-mode Thread paths are retained in unsandboxed local mode so persisted checkpoints are not invalidated; migrating an existing workspace into sandboxed OAuth deployment requires a separate data migration. Each Thread has its own linked worktree. Archiving hides the Thread but preserves it. Deletion removes the linked worktree and cascades message/steering rows; committed branches are retained. Deletion refuses dirty or mismatched worktrees to avoid losing uncommitted work.

## Role profiles and Turn budgets

Open Settings to choose provider/model and thinking levels discovered from the local Pi configuration. The first available reasoning model seeds two editable profiles; no fixed model IDs are assumed. If Pi has no available credentials, budget settings remain editable and profile seeding is deferred until a model is discovered. Run `pi /login` locally or configure a supported API key, then refresh models.

Each base scope (planner, author, reviewer) must have exactly one assignment; specialized scopes override their base. A Thread can inherit the owner's profiles or maintain its own complete profile set. Individual Thread budget fields inherit the owner value when blank; owner blanks are unlimited, and zero is a valid stopping limit. The Thread header also sets its default Creative mode. TurnService calls `SettingsService.resolve(ownerId, threadId)` for fresh engine inputs at Turn start.

For direct Web-package commands that use the engine, build it first (`pnpm --filter @noveltea/engine build`); the root dev, test, typecheck and build commands handle this automatically.
## Thread chat and Turn execution

The chat composer starts Collaborative or Autonomous Turns through the embedded asynchronous TurnService. Active Turns continue independently of the HTTP connection; SSE delivers transient progress and reconnects from the latest engine inspection plus the append-only transcript. Active Work units, drafts, prompts and execution history stay in LangGraph, not Kysely. Paused Turns display checkpoint-bound author-response cards for Question sets, Foundation and Protected canon approval, Validation and Editorial escalation, and Turn or Budget pauses. Staged approval and escalation cards open the exact committed-to-draft diff in the Diff tab. The Outline and Explorer inspect the current Story revision; Diff also supports historical verified commits and retained drafts. Open Timeline to inspect checkpoint ancestry, Work units and usage. Each verified checkpoint can be forked into an independent Thread; superseded author pauses offer Rewind, which explicitly submits a replacement author response while retaining the later history. Ordinary stale author responses are rejected.

SQLite checkpoints live in a separate `checkpoints.sqlite` under `STUDIO_DATA_DIR`; PostgreSQL checkpoints are in a separate `studio_checkpoints` schema. Pi sessions are stored under `pi-sessions` in the same data directory; the local Pi runtime uses its existing credentials. Configure the native `noveltea` CLI on PATH and install the NovelTea authoring skills before running a Turn.

## Milestone 1 live verification

After `pnpm build`, run `pnpm --filter @noveltea/studio test:browser:live` with working local Pi credentials, the native CLI and installed authoring skills. This opt-in smoke test runs against the production Web server, makes real model calls and uses an isolated temporary SQLite database and Story repository. It defaults to `openai-codex/gpt-6.2-sol`; set `NT_LIVE_WEB_MODEL` to another available model if needed. Set `NT_KEEP_LIVE_WEB_DATA=1` to retain diagnostics. The offline integration workflow also runs with PostgreSQL when `DATABASE_URL` or `NT_TEST_PG_URL` is configured.


## Split OAuth worker

Build the workspace, then run `pnpm --filter @noveltea/studio agent-worker` on the trusted host and `pnpm --filter @noveltea/studio start` on web. Both processes use the same Studio database. Supply explicit environment allowlists, rather than sourcing the entire root .env:

- Web: OAuth/Better Auth configuration, `NT_AGENT_RPC_URL` (private HTTP(S) origin), and a random shared `NT_AGENT_RPC_TOKEN` (at least 32 non-whitespace characters). No Pi key, Git workspace or native CLI is needed.
- Worker: `STUDIO_AUTH_MODE=oauth`, `NT_AGENT_RPC_TOKEN`, `NT_PI_CREDENTIAL_KEY`, the Git workspace, installed skills and native CLI. Set `NT_AGENT_RPC_HOST` and `NT_AGENT_RPC_PORT` to configure its private listener (default loopback:3001). Never provide Better Auth or OAuth client secrets. When sandbox tools are required, provide the controller socket and private token file.

The worker must be the single active owner of its workspaces and Turn execution. It reconciles interrupted checkpointed Turns before accepting requests. OAuth Git tokens are resolved on web and supplied only per operation. Keep the RPC listener private; do not expose it to browsers or publish its port from a container. The readiness endpoint GET /health also requires the shared bearer token. Embedded local/OAuth development remains available with no RPC configuration. Container orchestration and volume configuration are separate deployment work (#30).

## Production Docker Compose (Milestone 2)

Use a Linux host with Docker Engine running **rootless**, cgroup v2/systemd, support for named-volume subpaths, and Docker Compose v2.24.4 or newer with BuildKit (a current Compose release is recommended). The public service uses Node 22; trusted Git and native NovelTea run in the agent container, and only typed file tools run in the minimal Alpine sandbox. A host-built Linux `noveltea` CLI is an explicit build input, not downloaded from an unverified release.

From the repo root, copy `.env.example` to `.env` and set:

- `NOVELTEA_SKILLS_DIR`: absolute installed skills directory.
- `NOVELTEA_CLI_DIR`: absolute directory containing the executable `noveltea` (same architecture, compatible with Debian trixie/glibc; a dedicated directory is preferable).
- `NT_DOCKER_SOCKET`: absolute socket of the rootless daemon used by Compose, typically `/run/user/1000/docker.sock`.
- `BETTER_AUTH_URL`: actual HTTPS origin behind the reverse proxy (loopback HTTP is permitted for development); `BETTER_AUTH_SECRET` and at least one complete GitHub/GitLab OAuth client credential pair. Register the corresponding Better Auth callback URLs.
- `NT_AGENT_RPC_TOKEN`: random secret (e.g. `openssl rand -hex 32`); `NT_PI_CREDENTIAL_KEY`: independent 32-byte key (e.g. `openssl rand -base64 32`). Preserve the Pi key alongside backups; losing it makes encrypted Pi credentials unrecoverable.

```sh
docker compose up -d --build --wait
```

Compose builds the sandbox alongside the trusted services and waits for its one-shot initialization before starting the controller. A changed sandbox image causes the controller (and its dependent agent) to restart, so the controller resolves the new immutable image ID. The Engine and sandbox builds are independent of Web source changes; dependency installation and the Web bundle are separate cached stages.

Only the web port is published (default `127.0.0.1:3000`). Put a TLS reverse proxy in front of it for remote access; preserve SSE streams and disable proxy buffering. Do not publish the internal agent or controller endpoints. The controller mounts the host rootless daemon socket; this is a **trusted** service with authority over that user's daemon, not an agent-accessible sandbox. Do not share this daemon with workloads requiring a stronger trust boundary. Use one Compose replica of each service; do not scale the worker or controller horizontally.

### Git commit identity

Studio-generated commits (repository and Story initialization, drafts, checkpoints and recovery) use `STUDIO_GIT_AUTHOR_NAME` and `STUDIO_GIT_AUTHOR_EMAIL`, defaulting to `NovelTea Studio <studio@noveltea.dev>`. These optional server-wide values determine both Git author and committer metadata. They do not grant repository access, do not depend on OAuth credentials or host Git configuration, and are validated at startup. Set them in the repo-root `.env` for embedded development or Compose; for a manually started split worker, provide them in the worker environment. Changing them affects future commits only.

### PostgreSQL overlay

Set three distinct URL-safe random passwords in the same `.env`: `POSTGRES_PASSWORD`, `STUDIO_POSTGRES_PASSWORD`, and `STUDIO_CONTROLLER_PASSWORD` (hex is recommended). Start a fresh Compose project or separately migrate existing data before switching backends; selecting the overlay does not transfer SQLite data.

```sh
docker compose -f compose.yaml -f compose.postgres.yaml up -d --build --wait
```

The PostgreSQL entrypoint provisions `studio_app` (non-superuser, database/schema owner) and `studio_controller` (non-superuser, no DDL or application writes). The init service applies Kysely migrations, initializes the LangGraph checkpoint schema, and grants the controller SELECT on only `public.threads` and `public.stories`. No database port is published. Existing database passwords are not rotated by changing `.env`; rotate them explicitly in PostgreSQL and then update the service URLs.

### Storage, initialization and upgrades

- `noveltea-data`: SQLite application/checkpoint databases (default backend), plus worker Pi sessions. SQLite WAL/SHM requires a writable shared directory, even though the controller opens its application connection read-only. A compromised controller can therefore access the entire SQLite data volume; use PostgreSQL for database-enforced least privilege. In PostgreSQL mode the web and controller do not mount the data volume.
- `noveltea-cache`: durable managed Stories and evictable remote caches, as described above. Only the agent writes this volume; the controller mounts it read-only to authorize exact Story subpaths. The web mounts neither cache nor sandbox runtime.
- `noveltea-skills` and `sandbox-runtime`: auxiliary named volumes for the copied, validated, read-only skill inventory and the private controller token/socket. Neither is an application database or Git volume. Sandbox containers mount only their authorized Story subpath and the read-only skills volume, with no network, Git metadata or host credentials.
- `postgres-data`: database storage only when the overlay is used.

The one-shot init service runs before either application process. Managed startup checks migration history and checkpoint schemas and refuses missing or incompatible stores rather than migrating on web/agent boot. SQLite's upstream saver still performs its idempotent lazy statement/schema initialization against the already-created tables; the worker is their sole runtime owner. A lifecycle lock prevents init from replacing installed skills while the controller is active; repeated startup with unchanged schema/skills is read-only verification. Stop the whole stack before upgrading the code, native CLI or skills, then run the same `docker compose up -d --build --wait` command; it rebuilds only invalidated layers, including the sandbox when needed. Keep the same Compose project name to preserve data and mount identities. Back up the database(s), managed/cache volume and Pi encryption key; `docker compose down --volumes` is destructive and is only appropriate for disposable environments.

### Offline deployment certification

```sh
pnpm cert:compose --config-only # validates both Compose configurations without a daemon
NT_DOCKER_TEST=1 pnpm cert:compose
```

The command uses the current rootless daemon, installed skills, and native CLI (from `NOVELTEA_CLI_DIR` or PATH). It generates disposable credentials and an isolated project with a temporary loopback web port. It checks rendered Compose configuration and actual container boundaries, starts both SQLite and PostgreSQL stacks, exercises RPC/Inspector and real sandbox leases, rejects unmigrated runtime startup, verifies PostgreSQL controller privileges, and runs `pnpm check`, `typegen:check`, and `schema:parity` with the PostgreSQL backend and real sandbox tests enabled. A test-only overlay temporarily publishes the disposable PostgreSQL port to loopback for host-side tests. The certification cleans up its own containers, volumes and tagged images; it does not change the repo's `.env` or production project. It uses scripted/offline fixtures, not real provider credentials or paid model calls.
