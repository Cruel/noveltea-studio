# Offline migration certification and baseline lifecycle

Issue #49 establishes a reusable **synthetic, disposable-state** certification seam. It does not implement the Milestone 4 storage converter, new schema, production backup tooling, or a live upgrade procedure.

## Run

Use a disposable PostgreSQL server (17 was used for the original rehearsal) with a role that can create/drop databases and clone its own databases using PostgreSQL templates. The harness creates randomly named databases and does not migrate the database named in the supplied URL. Never point this certification at a production server.

```sh
# Provide a disposable server connection in the environment.
pnpm --filter @noveltea/studio cert:migrations
# NT_CERT_PG_URL is mandatory for the command above.
# Existing independent schema checks:
pnpm --filter @noveltea/studio typegen:check
NT_TEST_PG_URL="$NT_CERT_PG_URL" pnpm --filter @noveltea/studio schema:parity
```

Ordinary tests run the SQLite rehearsal and run PostgreSQL when NT_CERT_PG_URL is configured. A successful strict certification requires both engines; an ordinary test skip is not certification. Keep the server and its credentials isolated from the application.

## Seams and coverage

- `apps/web/src/db/migrations/registry.ts` registers immutable historical names in order; the migration bodies live separately. Runtime readiness, the local migration CLI, and deployment's schema initialization still use the same migrator.
- `apps/web/test/migration-certification/harness.ts` owns the reusable capture, preflight, backup, stage, migrate, activate, verify, coordinated restore, and retry protocol. Its adapters must operate with all writers stopped, close database/checkpoint handles, keep staged state disposable, and use the same data paths on restoration. Inject failures before and after each of six boundaries. A failed attempt restores and compares the original manifest before retrying; unexpected errors restore and fail instead of being treated as success.
- `disposable-state.ts` isolates files and database names, clones quiescent PostgreSQL databases (including checkpoint schemas), and copies quiescent SQLite data and Git storage. These are rehearsal adapters, not a production backup policy. The database-only scenario invokes the actual migration CLI; coordinated scenarios invoke the same schema migration and readiness entry point as Compose, without the unrelated token and skill installation.
- `manifest.ts` captures application rows, migration history, schema definitions, Git refs and object identities, worktree identities, indexes, working changes and file hashes, and captures all persisted checkpoint rows (including blob and pending-write task-path data), alongside the actual checkpoint saver for logical verification.
- `existing-migrations.ts` contains the independently retireable historical and current-schema fixtures, expected invariants and fault probes. It compares a populated 0002 → 0003 upgrade with fresh schema installation on each engine; checks that rows and existing migration identities/timestamps survive; and rehearses a coordinated logically neutral staged replacement with two owners, shared remote IDs, separate legacy caches, local/managed sources, encrypted credentials and settings, interrupted and archived Threads, messages and steering, pending checkpoint writes, private refs, dirty worktrees and pending/linked Publications. One fault deliberately deletes a database row, a private Git ref and an interrupted checkpoint and its writes, and corrupts a working file before restoration.

The coordinated rehearsal does not exercise a future Milestone 4 converter or claim migrated-runtime resume, rewind, fork, Publication or live cutover certification. Those are separate acceptance gates in #47 and ADR 0013.

## Production baseline adoption gate

Do not squash migrations or delete migration bookkeeping at this milestone. The present harness verifies fresh-versus-upgraded catalog equivalence within each engine (including indexes and constraints) and row preservation; existing typegen and cross-engine parity remain independent checks. It is a starting point for, not a substitute for, the future adoption procedure.

Before retiring pre-production migrations:

1. Define a supported source schema/history, proposed equivalent production baseline, and explicit retirement policy. Isolate the baseline and its one-time adoption adapter from runtime code.
2. Use the same harness to compare a fresh baseline against an upgrade of every supported populated source. Compare logical column types/defaults, constraints, indexes, FK behavior, generated types, parity and tenant isolation, accounting explicitly for harmless DDL representation differences. Compare complete application, Git and checkpoint manifests; check readiness against mismatched histories.
3. Adopt a populated database only after verified equivalence, coordinated backup, and approval of the exact migration-ledger change. Verify the new ledger and readiness, and inject failures around adoption and activation to demonstrate recovery.
4. Exercise migrated-runtime behavior and rehearse on an isolated development-deployment copy before operator approval. Retire migration modules, converters and version-specific fixtures only when their upgrade paths are no longer supported.

The current implementation deliberately contains no baseline adoption writer or compatibility code for a hypothetical future schema.
