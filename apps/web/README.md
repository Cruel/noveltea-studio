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

Use Connected Git Accounts to explicitly link the second provider, even when its email differs. OAuth mode disallows host-path repositories and does not use local Pi credentials. Model execution uses the encrypted per-user Pi credential vault. Better Auth's state and rate limits are stored in the shared Kysely database; raw Git provider tokens are not available through browser auth endpoints.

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

In OAuth mode, New Story lists linked, enabled Git hosts. GitHub discovery uses writable GitHub App installations; GitLab lists writable member projects. Select a repository and enter its committed Story subdirectory. Remote repository URLs are derived server-side, never accepted from the browser. Reconnect expired accounts in Connected Git Accounts.

The workspace root contains durable `managed/<owner>/<story>/` repositories and linked worktrees, evictable `remotes/<owner>/<story>/` repositories and linked worktrees, and local-mode host-repository worktrees. Remote limits are configured by `STUDIO_GIT_OWNER_BYTES`, `STUDIO_GIT_GLOBAL_BYTES`, `STUDIO_GIT_STORY_BYTES`, and `STUDIO_GIT_STORY_BLOBS` (defaults in `.env.example`). Active or archived Thread rows, unpushed Studio branches, and retained NovelTea refs prevent eviction. A previously evicted remote Story can be attached again. Cache limits are application-level admission and eviction limits, not filesystem quotas: operators should also bound the workspace volume itself to constrain transient Git transfer and agent-write growth. Existing pre-segmentation local-mode Thread paths are retained in unsandboxed local mode so persisted checkpoints are not invalidated; migrating an existing workspace into sandboxed OAuth deployment requires a separate data migration. Each Thread has its own linked worktree. Archiving hides the Thread but preserves it. Deletion removes the linked worktree and cascades message/steering rows; committed branches are retained. Deletion refuses dirty or mismatched worktrees to avoid losing uncommitted work.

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
