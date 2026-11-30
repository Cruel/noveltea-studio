# Milestone 4 offline integrity certification (#53)

Status: **offline integrity acceptance passed; not runtime or release authorization**.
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

## Follow-up certification — 0909d50

The follow-up implementation is commit `0909d5049331af3af798712d0a99b61463a097e6`.
It adds real maintenance-process SIGKILL injection through an isolated test
preload and synchronous diagnostic boundaries (no production fault switch).

The six-scenario Compose rehearsal passed:

| Engine / scenario | Project | VERIFIED SHA-256 / recovery |
| --- | --- | --- |
| SQLite empty | nt53cert-b66906f3 | `d1f7098157bc6f9f6d0c3d2b83c8bad0c5426a8f260aa71825281d566a12a33b` |
| SQLite populated | nt53cert-43a88a79 | `4aee11388144985b04f58756049b27e204248ab55453dd994efaac533811195f` |
| SQLite interrupted activation | nt53cert-ee5800cc | Restoration passed |
| PostgreSQL empty | nt53cert-a6a47d75 | `6b8c1f60f83d84f987f7f2f908bb5e5897f80da978437694e02771b27f252446` |
| PostgreSQL populated | nt53cert-15f964aa | `796228c1d34bbee2904e1f8e5bb3b480857530d6bc613b5546f4b527436f3761` |
| PostgreSQL interrupted activation | nt53cert-edada40d | Restoration passed |

All six restored the original stores. Both populated projects recovered from
seven process-loss injections: backup entry, stage DB copy, SQL shadow-graph
rebuild, checkpoint precommit, Git object union, pre-stage-journal, and
pre-verification-receipt. The SQLite interrupted-activation case recovered
after removal of the old checkpoint file and two interrupted restores; the
PG case recovered after checkpoint rewrite, file removal during restore,
transactional database rename and pre-restore-journal. Each interruption
left the startup gate closed. Additional local managed and external-local
CLI cases proved recovery after repository relocation or external link
repair, then another interruption while installing restored entries.
The Compose cases use actual maintenance images and real database and Git
stores; no provider calls or network-dependent SQL were required.

The populated fixture now includes an archived Publication-bearing ancestor,
a fork, linked and pending Publications, private draft/rescue refs, historical
checkpoint IDs across two namespaces and pending review Send/author text.
The fresh-schema entrypoint and populated migration match actual SQLite
and PostgreSQL schema/constraint/index manifests; catalog and recent-Thread
query plans use owner-scoped index access. PostgreSQL planner choices are
not required to be identical to SQLite on tiny fixtures. The Git regression
tests prove preservation of divergent non-ancestor upstream observations,
different clone-created default branches, missing tracking refs and linked
deletions; ambiguous dirty primary/index states, missing objects, unsafe
admin symlinks, locks and unsupported object formats fail closed.
The default-branch configuration correction ignores only the verified
clone scaffold's original remote/merge pair when comparing common settings;
source manifests retain the original observations.

Additional executed checks:

- `NT_DOCKER_TEST=1 pnpm cert:maintenance-compose`: six scenarios passed.
- `NT_TEST_PG_ROLE_GRANTS=1 pnpm typecheck` and `pnpm test` with a disposable
  PostgreSQL URL: engine 134 passed, 17 opt-in skips; web 180 passed,
  2 opt-in skips; zero failures. The full suite ran before the last narrowly
  scoped Git/schema/CLI crash test refinements.
- Final affected tests: Git 6 passed, same-engine fresh/upgrade catalog 2
  passed (neither engine skipped), managed/external CLI crash 2 passed.
- `pnpm --filter @noveltea/studio typegen:check` and
  `pnpm --filter @noveltea/studio schema:parity` with disposable PG: passed.
  Generated current/historical types and cross-engine columns, defaults,
  keys, foreign keys, checks, indexes and value parity verified.

The Compose image run preceded the final narrow scaffold-config correction;
that correction and the final manifest comparison were separately tested.
No claim of exhaustive power-loss testing at every filesystem syscall is
made. The standards review found no hard violation. The spec review found
no demonstrated integrity defect but flagged the old certification record's
unproven items and the breadth of the crash matrix. The executed follow-up
cases above resolve the earlier Publication/fork/history, pathological Git,
schema parity and major operation-boundary gaps. Actual role restart/health,
authorization refresh, inspect/rewind/fork/resume, COMPLETE transitions and
live cutover remain runtime/release certification (#54 onward, #63/#64).
The clean schema comparison is the supported 0005 disposable entrypoint,
not a future baseline migration. No runtime was released or live data
changed.
