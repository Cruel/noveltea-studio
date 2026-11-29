---
status: accepted
---

# Remote Worker Split, Per-Owner Git Cache, and Verified Draft Publication

In multi-user Docker Compose deployments, Studio splits into a public `web` server and a private `agent-worker` communicating over authenticated HTTP + SSE behind `RemoteTurnService` (while local `pnpm dev` keeps `EmbeddedTurnService`), pairs it with a per-owner quota-enforced remote Git cache and Thread-scoped rootless Docker `sandbox-controller` (ADR 0005), and publishes verified Thread commits exclusively as Draft Pull Requests / Merge Requests.

## Considered Options

- **`RemoteTurnService` (`web` ↔ `agent-worker`) + per-owner Git cache + Thread-scoped `sandbox-controller` + Draft PR/MR `Publication` (chosen):** Keeps long-running Pi/LangGraph Turns, Pi credential decryption, and Git worktree writes out of the public SSR web server, enforces OS-level `/story` subpath isolation over the shared `noveltea-cache` volume, and makes SSE genuinely event-driven without active-Turn polling.
- **Run `EmbeddedTurnService` inside `web` in Compose too (rejected):** Couples public HTTP request handling directly to long-running agent sessions, Pi credentials, and Git worktree locks.
- **Run Git mutations inside sandbox containers (rejected):** Expanding container mounts to `.git/` weakens tenant isolation over the shared Git repository cache; trusted `agent-worker` retains Git checkpoint plumbing while sandbox containers see only `/story` and read-only `noveltea`/skills.

## Consequences

- Active-Turn polling (`refetchInterval`) is removed while SSE is connected; live node, usage, and revision updates flow over SSE, with durable catch-up only on initial connect, reconnect, or checkpoint/prompt transitions.
- Remote GitHub/GitLab repositories are cloned into a per-owner evictable cache on `noveltea-cache` with disk/blob quotas and ephemeral token-authenticated `git` environments that never persist tokens into `.git/config`.
- `sandbox-controller` authorizes mounts solely by `(ownerId, threadId)` against shared Kysely tables (zero legacy `Job` coupling) and serves `DockerWorkspaceToolBackend` behind `@noveltea/engine`'s `workspaceBackendFactory`.
- Explicit `Publication` runs native `noveltea narrative validate --base <storyBaseSha>` pre-flight before pushing a safe remote branch and creating/updating a Draft PR/MR, returning `409` cleanly on remote divergence.
- Local dev and Docker Compose (`compose.yaml` default SQLite + `compose.postgres.yaml` Postgres overlay) share the single repo-root `.env`, with container-internal paths overridden in Compose `environment:`.

## Addendum (Milestone 2 Review)

- `agent-worker` is the single owner of `TurnService`, `StoryRepoManager`, `StoryInspectorService`, Publication Git/validation (including Draft PR/MR reconciliation using the ephemeral per-RPC OAuth token forwarded by `web`, never persisted on `agent-worker`), and the per-user Pi Credential Vault (`NT_PI_CREDENTIAL_KEY`) behind the `NT_AGENT_RPC_TOKEN` channel, keeping public `web` free of Git volumes, `noveltea`, and `NT_PI_CREDENTIAL_KEY`. Compose services use explicit per-service `${VAR}` interpolation from the single repo-root `.env` (not blanket `env_file:`) so `web`, `agent`, and `controller` hold disjoint secrets.
- `noveltea_narrative` runs in trusted `agent-worker` (alongside `git_status`/`git_diff`) rather than inside `alpine` sandbox containers, because the native CLI dynamically links against glibc/`libstdc++` (incompatible with Alpine's musl) and `validate --base` requires `.git` history. Sandbox containers mount only a validated non-empty `/story` subdirectory and read-only `skills` (split into shared `:ro` and exclusive step-scoped `:rw` containers).
- `noveltea-cache` is segmented into durable, non-evictable `managed/<owner>/...` (defaulting new Studio-managed Stories to `story/`) and evictable, quota-enforced `remotes/<owner>/...` namespaces, keeping `STUDIO_DATA_DIR` off sandbox mounts.
- Explicit Publication pins `baseSha` per Thread (`threads.baseSha`), hard-blocks structural validation errors and unverified protection status, and surfaces `Protected canon` diff findings in the Publish Sheet for explicit author confirmation before pushing `studio/<threadId>`.
- Archiving a Thread hides it; it does not release its worktree or checkpoints. Remote cache eviction therefore requires **no retained Thread rows** (including archived rows), no linked worktrees beyond the primary clone, no unpushed Studio branches, and no retained NovelTea refs. An archived Thread may only release this protection through explicit deletion; automatic eviction must not invalidate its durable checkpoint paths. Quotas reject admission when protected history exhausts capacity.

## Worker RPC and Publication boundary

Web retains provider authentication, token refresh and repository discovery. The worker performs the Draft PR/MR lookup, creation and verification **inside the same idle-Thread Publication lock** as native preflight, Git push and durable Publication intent. It uses only the owner-bound repository identity and ephemeral token resolved by web for that RPC; it does not require OAuth client secrets, persist the token, or expose a reverse RPC service. This is the narrow Publication-specific exception to the parent specification's general placement of provider REST calls on web, preserving the existing Publication consistency boundary.

All worker endpoints (including readiness at `GET /health`) require the shared bearer token. The worker binds to loopback by default; Compose may bind to a container interface, including the wildcard address, but must not publish the worker port. Private network and volume enforcement is the deployment topology's responsibility (#30).
