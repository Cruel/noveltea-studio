# Milestone 4 migrated-runtime certification (#63)

Status: **release gate remains blocked**. No live cutover or runtime release
has been authorized. This is separate from #53's offline integrity gate.

## Isolated real development rehearsal

2026-11-30; source implementation `51bab235e93603d1de5544d122da6ba7e332deb9`;
approved design `165291b`. Host Node 24.18.0, pnpm 11.15.0, Git 2.43.0,
NovelTea CLI 1.0.0, SQLite 3.53.2, Docker Compose 5.8.0. Synthetic
PostgreSQL certification uses PostgreSQL 17.11.

The legacy local deployment contains two users, five Stories (four managed,
one remote), five Threads, one Publication, one login account, one encrypted
Pi credential and 150 historical checkpoints. No authored text, identities,
credentials, remote URLs or private transcript contents are in this report.

The actual database, data store, Git workspace and configuration were copied
into a private 0700 temporary directory; both SQLite databases were copied
using the SQLite backup API. Open-file admission was checked. The rehearsal
used bubblewrap with a read-only host filesystem, no external network, and
writable private copies mounted at the original canonical absolute paths.
Thus no path rewriting of the original deployment and no external Git/provider
writes were necessary. The private evidence is retained locally; the
operator can locate it through the protected `/tmp/nt63-dev-rehearsal-path`
file. Do not upload that directory or its manifest/configuration.

Executed in the isolated copy with the real maintenance CLI:

| Step | Result |
| --- | --- |
| prepare | Initial key not supplied; retry using the copied deployment's key succeeded. |
| stage | Blocked: `Checkpoint cutover: missing retained Pi session`. |
| activate / verify / align-sparse | Not attempted after failed staging. |
| restore | Passed; journal `RESTORED_LEGACY`, original backup and failed attempt retained. |
| Current runtime readiness after restore | Rejected non-COMPLETE journal as required. |

The approved plan/backup digest from prepare was
`ee01d24eb31812408fea5f7f24804f71f1edf21bbd2d4a82688e93b652fef9c9`.
The failure prevents any positive preservation or activation certification
of the real copy.

Investigation of the isolated checkpoint tuples and transcript filenames
identified 20 distinct retained writer session IDs present as flat legacy
`<timestamp>_<session-id>.jsonl` files under the Thread directory, rather
than logical session directories with current Pi metadata. Git history
confirms that the earlier provider looked up flat sessions by ID before
`5f0c43a`. The current retained-history converter requires the nested
layout and rejects the flat files. This is not evidence that all transcript
content has been lost. It is evidence of an unhandled historic layout.

Design §5 specifies preserving Pi bytes, logical IDs and boundary entries,
and §7 requires reporting/remediating discrepancies. A reviewed offline
conversion or other explicit resolution of the old format is required
before this rehearsal can pass. Do not bypass session verification, delete
historical checkpoints, infer missing planner anchors, or add a permanent
runtime fallback. The next rehearsal must compare the preservation manifest,
verify native runtime operations, and retain a successful restore rehearsal.
No modifications were made to the live stores.

## Automated migrated runtime coverage

`apps/web/test/migrated-runtime.test.ts` prepares a disposable legacy schema,
real Git worktrees and real LangGraph history with a loopback Pi model
fixture. It runs prepare, stage, activate, verify and align-sparse using the
production maintenance CLI. Only after verified/aligned receipts and a
negative readiness assertion does the isolated test harness mark its own
disposable journal COMPLETE. This does not implement a production release
command. PostgreSQL uses a generated database on a disposable instance.

The test exercises embedded services and authenticated private worker RPC,
historical checkpoint inspection, native catalog validation, author resume,
historical fork and rewind, pre-cutover interruption and resume, owner
isolation, relocated worktrees, baseline/history, retained author message,
settings and unrelated Git tree preservation. Git authorization, verified
Publication, new Story import/empty bootstrap and archive/restore/delete
are exercised after migration using loopback fixture providers, not live
provider writes. The old development deployment's existing Publication
has not been runtime-certified due to the rehearsal blocker.

During certification PostgreSQL sparse alignment failed because integrity
verification closes database connections. The CLI now opens the source only
inside the maintenance lock, closes the connection and disables new database
connections before writing alignment evidence. The test asserts the database
remains closed between maintenance operations.

Reproduce on an isolated local PostgreSQL instance with a disposable admin
database URL (never a development or production database):

```sh
NT_TEST_PG_URL=<disposable-admin-url> pnpm --filter @noveltea/studio exec tsx --test test/migrated-runtime.test.ts
pnpm --filter @noveltea/studio typecheck
NT_TEST_PG_URL=<disposable-admin-url> pnpm test
```

The targeted migrated-runtime run passed both tests (2 passed, 0 failed,
0 skipped), and the Studio typecheck passed.

The new local migrated-runtime test uses the actual worker RPC boundary but
does not prove the migrated Compose controller and Docker sandbox roles.
The prior #53 Compose maintenance certification is an offline gate, not a
substitute for this remaining runtime certification.

## Remaining release conditions

- Reconcile flat legacy Pi session storage under a reviewed offline plan;
  rerun the isolated real development migration to successful verification,
  sparse alignment and runtime acceptance.
- Certify actual populated migrated Compose worker/controller and rootless
  sandbox runtime with the final generation on both applicable backends.
- Obtain explicit operator review and approval before any live cutover.
  Keep production admission closed and #63 open until all gates pass.
