# Milestone 4 migrated-runtime certification (#63)

Status: **isolated development rehearsal passed; live cutover is not authorized**.
This certification is separate from #53's offline integrity gate.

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
This first attempt did not certify preservation or activation. The follow-up below resolved the blocker.

Investigation of the isolated checkpoint tuples and transcript filenames
identified 20 distinct retained writer session IDs present as flat legacy
`<timestamp>_<session-id>.jsonl` files under the Thread directory, rather
than logical session directories with current Pi metadata. Git history
confirms that the earlier provider looked up flat sessions by ID before
`5f0c43a`. The current retained-history converter requires the nested
layout and rejects the flat files. This is not evidence that all transcript
content has been lost. It is evidence of an unhandled historic layout.

Design §5 specifies preserving Pi bytes, logical IDs and boundary entries,
and §7 requires reporting/remediating discrepancies. The follow-up implements an offline-only conversion that preserves the
existing transcript bytes and derives each destination from its UUID header
and matching legacy filename. Ambiguous sessions, invalid headers and
missing planner boundaries still fail closed. The normalized tree digest is
included in the approved plan and stage evidence, checked before activation,
and independently recomputed from the immutable backup during verification.
Restoration reinstates the original flat tree. No runtime fallback exists.

### Successful follow-up rehearsal

The real deployment copy contains 80 flat transcripts with matching session
headers. All were relocated byte-for-byte, with existing logical IDs retained.
The second successful isolated rehearsal (with the Pi digest bound to the
plan) completed:

| Maintenance step | Result |
| --- | --- |
| prepare | BACKED_UP; approved isolated plan digest `56bb08dd2dbd0e49b7c708528abe82629a6ea69c58d9647c56b93c532d3c2e11` |
| stage | STAGED |
| activate | ACTIVATING, all store steps recorded |
| verify | VERIFIED `efe2f6fa176eb791cc74f9d0e31c1629377bba936ba68d11de4a2906eee42b04` |
| align-sparse | SPARSE_ALIGNED |
| restore | RESTORED_LEGACY; original backup preserved |

A separate disposable clone of the verified/aligned stores was used for
runtime admission and inspection. Non-COMPLETE admission was rejected before
the clone alone was marked COMPLETE for testing. Its filesystem was isolated
with bubblewrap, original absolute paths preserved, network disabled and a
private writable TMPDIR. No model calls or real provider requests were made.

All five Threads and 150 historical checkpoints were readable by the actual
embedded Turn and Inspector services; four native catalogs were valid, one
empty Story had an existing diagnostic. The existing linked Publication was
readable on the GitHub-backed Story without remote authorization. The
interrupted Turn and both paused Turns were readable. Live-authoring of
private development content was not attempted; actual resume, rewind and
fork are exercised against the synthetic populated fixture below. Original
development data and deployment configuration were untouched.

Protected local evidence pointers:
`/tmp/nt63-dev-rehearsal3-path` (backup, manifest, activation and restoration),
`/tmp/nt63-runtime-rehearsal-path` (disposable runtime clone).
Do not upload the contents of either directory.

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
provider writes. The original development Publication was also inspected in the isolated runtime clone.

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

The follow-up targeted run passed all four tests (including both database
backends and the legacy Pi layout regressions); Studio typecheck passed.
The previous full suite passed 134 engine and 237 web tests, with 17 and 4
environment-dependent skips respectively, before the follow-up changes.

The separate migrated Compose certification command is:

```sh
NT_DOCKER_TEST=1 node deploy/certify-migrated-compose.mjs
```

It builds the actual images, seeds a populated legacy database and Git
worktree with a real paused LangGraph Turn through a loopback Pi provider,
runs all maintenance steps in disposable volumes, asserts that init rejects
non-COMPLETE storage, then releases only the test generation. The migrated
probe verifies historical checkpoint identity, author message and baseline,
native catalog, owner isolation, SSE, real read-only/writable sandbox
mounts, historical fork, and normal startup. A second probe verifies
post-upgrade Story creation/deletion. All fixture credentials are synthetic.
A first run failed at web startup because the synthetic independent Git
OAuth client ID was identical to the login client ID; the fixture was
corrected to use distinct clients. The corrected run passed both SQLite
(`nt63cert-21b2976b`) and PostgreSQL (`nt63cert-9d8a0f1e`) migrated
Compose runtime and sandbox probes, including the subsequent ordinary
startup checks. Both synthetic projects were disposable.

## Release conditions

The rehearsal and runtime certification do not authorize live cutover.
Explicit operator review and approval of the real deployment rehearsal
remain mandatory before touching live state. The final application/release
certification in #64 is separate. Do not add a production journal release
bypass or a dual-layout runtime.
