---
status: accepted
---

# Embedded TurnService in Local Mode and Stateless SSE Catch-Up

In Milestone 1 (local-first Studio Web), the TanStack Start server runs `StoryEngine` in-process behind an explicit async `TurnService` interface and streams live Turn progress over SSE, while `inspectThread()` and Kysely remain the durable catch-up source on reload or reconnect.

## Considered Options

- **Embedded `TurnService` in Milestone 1, extracted to `agent-worker` in Milestone 2 Compose + stateless SSE (chosen):** Gives zero-friction single-process local development (`pnpm dev`), keeps real-time responsiveness for 5–15 minute Turns (and unblocks a live-updating React Flow Story graph later), and preserves a clean boundary for moving Pi/Git execution into a dedicated `agent-worker` container in multi-user Compose without rewriting HTTP routes.
- **Separate `web` and `agent-worker` processes over internal HTTP RPC from day one (rejected):** Adds process-management and RPC boilerplate before multi-tenant Compose or Docker sandboxing exists.
- **Pure polling without engine events, or mirroring full execution timelines in Kysely (rejected):** Polling lags multi-minute authoring runs and live graph overlays, while mirroring step-by-step execution state into Kysely violates ADR 0001's single execution owner rule.

## Consequences

- All Web routes interact with active Turns solely through `TurnService` and Kysely (`thread_messages`, `thread_steering`)—never calling LangGraph or Git helpers directly from route handlers—so Milestone 2 can move `TurnService` behind a worker transport cleanly.
- `packages/engine` exposes a typed `onEvent` callback emitting node transitions, Work unit dispatches, `draftSha` snapshots with changed paths, validation/review verdicts, usage deltas, and `commitSha` promotions; SSE streams are ephemeral and never become a fifth state store.
- Direct local Git repositories attach via `git worktree add` onto `studio/<threadId>` branches (keeping the user's primary checkout untouched), while `StoryRepoManager` preserves a clean seam for managed remote-clone caches in Milestone 2.
