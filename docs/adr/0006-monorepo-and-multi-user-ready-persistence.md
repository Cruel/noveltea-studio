---
status: accepted
---

# Workspace Monorepo Layout and Multi-User-Ready Persistence

NovelTea Studio is organized as a pnpm workspace monorepo separating `packages/engine` (the headless 6-node LangGraph authoring engine, Git draft-ref helpers, Pi tool layer, and `langgraph.json`) from `apps/web` (the Milestone 1 TanStack Start Studio UI, Kysely store, and worker). `packages/engine` carries an opaque `ownerId` and pluggable `PiRuntimeProvider` seam with zero Web/HTTP dependencies; Milestone 1 builds `apps/web` with `ownerId`-scoped Kysely tables and SQLite/Postgres parity (for both Kysely and LangGraph checkpointers), starting with a local default admin mode before enabling Better Auth GitHub/GitLab OAuth.

## Considered Options

- **pnpm workspace (`packages/engine` + `apps/web`) + unified SQLite/Postgres checkpointer + `ownerId`-scoped schema (chosen):** Keeps the headless engine cleanly testable and runnable in `langgraphjs dev` without Web/Auth baggage while avoiding a painful multi-tenant schema retrofit later and eliminating `noveltea-gen`'s scattered per-job SQLite files.
- **Single root package with per-job SQLite files (rejected):** Encouraged tight coupling between Web persistence, legacy `Job` state, and LangGraph orchestration in `noveltea-gen`.
- **Single-user schema first, retrofit `ownerId` later (rejected):** Adding tenant columns and per-user cache/worktree scoping across every table and query after the fact is high-churn compared to carrying `ownerId` with a local default admin user from the start.

## Consequences

- Milestone 0 uses local Pi credentials and SQLite (`SqliteSaver`) with no Web server or OAuth configuration required.
- Milestone 1 swaps in Kysely-backed per-user credentials via `PiRuntimeProvider` and shares the SQLite/Postgres deployment choice cleanly between Kysely app tables and LangGraph checkpoints.
