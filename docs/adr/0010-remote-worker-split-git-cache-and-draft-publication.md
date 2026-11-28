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
