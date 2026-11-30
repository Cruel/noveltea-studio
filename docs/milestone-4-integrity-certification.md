# Milestone 4 offline integrity certification (#53)

Status: **partial certification; not release authorization**.
Execution date: 2026-11-30. Approved design revision: `165291b`.
Implementation candidate: `6362fd56e5509bef8682c646183444a878dd2377`
(parent `3595adc3ad1ca3ddc3dc924e725b2122dff6b2e2`).
The documentation commit does not alter the tested implementation.

## Executed evidence

Rootless Docker 29.10.0, Compose v5.8.0, host Node v24.18.0,
pnpm 11.15.0, host Git 2.43.0, maintenance container Node v22.23.5
and Git 2.47.3, SQLite 3.53.2, disposable PostgreSQL 17.11.
The candidate maintenance image manifest-list digest was
`sha256:c8b9a818b493214a600e880f9bb04e945dfa0bbfe8d07128d51971ad3cba19ae`.

Commands (PostgreSQL URL is a disposable admin database, never the
development/production database):

```sh
# Point NT_TEST_PG_URL and NT_CERT_PG_URL at a disposable PostgreSQL instance.
NT_TEST_PG_ROLE_GRANTS=1 pnpm typecheck
NT_TEST_PG_ROLE_GRANTS=1 pnpm test
pnpm --filter @noveltea/studio typecheck
pnpm --filter @noveltea/studio exec tsx --test test/maintenance-postgres-cutover.test.ts
NT_DOCKER_TEST=1 pnpm cert:maintenance-compose
```

The full suite exited 0 on the implementation working tree before the
final PostgreSQL transaction cleanup and row-corruption test were added
(web: 178 passed, 2 opt-in sandbox skips, 0 failures). Typechecking and
the updated PostgreSQL cutover test (4 passed, no skips) then passed with
those final changes. Compose was rerun from the committed candidate.

Each row below is a separate disposable Compose project, executing actual
schema init and maintenance image prepare, stage, activate, verify and
restore. Both engines ran. Empty fixtures initialize an empty 0003 schema
and migrate it to 0005; this is not certification of a future target-only
runtime installation.

| Engine / source | Project | VERIFIED SHA-256 | Restore |
| --- | --- | --- | --- |
| SQLite / empty | nt53cert-eed496fd | `9375fe13db8b718dea822718ada738d1118da99c9a9bdb130da8965402589829` | Pass |
| SQLite / populated | nt53cert-152408f2 | `19bc43d7a4de4044a7c3edc8707530aa90d855eb7b2ce4e4570b3db989a0a5e5` | Pass |
| PostgreSQL / empty | nt53cert-389c36d6 | `285bda1e4866e8293bb7bcd135b4b261129ded21e628dad92c27fa6ce5d4b964` | Pass |
| PostgreSQL / populated | nt53cert-e4b0ff1d | `93255f8d07e03600963c0674cbc5360f7a3715420c10680440121d9e16d327d1` | Pass |

The populated fixtures include same-owner sibling remote Stories,
a second owner with the same remote identity, ambiguous/missing Git login
bindings, real no-checkout clones, encrypted synthetic Pi credentials,
owner settings, an archived Thread, staged/unstaged edits, untracked
binary data, author message and Steering, retained Pi transcript, real
saver checkpoint and pending write. The database network is internal;
Git sources use an invalid provider hostname. No real provider calls,
credentials or remote writes were used. All fixture projects and their
volumes were removed after restoration.

The offline verifier compares pre/post hashes of preserved SQL rows and
mapped Story/Thread relationships, stage and activated database/checkpoint
digests, generation receipts, activated repository/worktree byte manifests,
external-local Git admin links, unchanged data files and backup integrity
(including deployment configuration). SQLite additionally runs integrity
and foreign-key checks. PostgreSQL digesting includes schema metadata;
existing migration tests exercise actual relational constraints.
The journal remains ACTIVATING, even after VERIFIED; no COMPLETE is
written. Source values and secrets are not printed.

## Recovery evidence

- SQLite local and managed fixtures: interrupted activation after
  SQL_ACTIVE, CHECKPOINT_ACTIVE, STORAGE_ACTIVE restores original worktree
  and checkpoint root. CLI tests refuse a wrong approval digest; reject
  changed Git bytes, clear VERIFIED, re-verify repaired fixture, restore.
  The local CLI fixture also exercises partial-backup and partial-stage
  retry/quarantine.
- PostgreSQL: real coordinated activation and restore after each of the
  three durable activation steps; live connection blocks quiescence.
  A changed preserved user row invalidates verification; restoring its
  value permits re-verification. The source database remains disabled
  between maintenance operations.
- Existing tests exercise owner isolation, ambiguous mappings, constraint
  violations, private refs, differing remote observations, pending sends,
  shared PG checkpoint blobs, checkpoint conversion rollback, unknown
  machine paths, Pi boundary identity and non-COMPLETE/mismatched-generation
  readiness rejection. These tests ran with PostgreSQL enabled.

## Outstanding certification

This is not the entire §7 matrix. Still unproven are target-only clean
installation equivalence; exhaustive mid-operation crash/retry tests
(including database rebuild, individual receipt/rename writes, restore
interruption); full populated integrated Publication/fork/history fixtures;
all pathological Git inventory cases, and complete catalog query-plan
equivalence. The future runtime role restart/health/COMPLETE and
inspect/rewind/fork/resume/Publication operations require aligned services
(#54 onward, #63/#64); they are not claimed here. Do not deploy.

Independent standards review found no hard coding-standard violation and
flagged backend-specific gate structure as a possible duplication; row
comparison is shared, while engine-specific physical checks are deliberate.
The configuration-check concern is covered by verifyFileBackup's
unconditional comparison of both current and backup configuration hashes.
The spec review flagged incomplete crash and clean-install coverage.
The reported archived Story concern does not apply to 0003: the approved
catalog conversion initializes replacement Story archivedAt to null;
legacy Thread archivedAt is preserved and exercised. These review findings
do not close the remaining certification gaps.
