# Offline storage converter (#52)

The converter is a one-time maintenance tool implementing the approved
[Milestone 4 design](milestone-4-cutover-design.md), sections 4–6. It is not a
normal runtime migration path. Only the explicit guarded release command can
release a verified migrated deployment. #53 verifies
integrity independently via the offline verify command; #54 and subsequent runtime tickets align the
services, and #63/#64 gate a live cutover. Do not run this on live data before
those approvals.

## Rehearsal

Run the targeted maintenance tests and the disposable Compose certification:

```sh
pnpm --filter @noveltea/engine build
pnpm --filter @noveltea/studio exec tsx --test test/maintenance-*.test.ts
NT_DOCKER_TEST=1 pnpm cert:maintenance-compose
```

Set `NT_TEST_PG_URL` to a **disposable** PostgreSQL admin database for the
PostgreSQL tests; the Compose certification creates its own isolated
PostgreSQL service with the real application and controller roles. It builds
the actual maintenance target, uses synthetic secrets, and cleans up only
its unique fixture projects and image.

## Operator inputs

Stop ingress, drain external operations, persist interrupted work at a
checkpoint, stop all Studio services and sandbox containers, and keep them
stopped. Quiesce external local repositories and any independent database
writers. Verify the approved design revision and source history. Preserve
deployment configuration, image/version evidence, environment and keys in
protected regular files; the converter copies exactly the listed files.
Provide the actual Pi credential key for decryption checks, not a new key.

For Compose, set `NT_MAINTENANCE_DIR` to a private operator directory mounted
at `/offline`; keep configuration, evidence and backup there. The following
is an example SQLite **rehearsal** configuration (replace namespace and
generation with the actual dedicated rehearsal project; use a fresh
generation and absent destination files):

```json
{
  "designRevision": "165291b",
  "generationId": "rehearsal-1",
  "observedAt": "2026-11-30T00:00:00.000Z",
  "paths": {
    "data": "/data",
    "workspace": "/cache",
    "dataStage": "/data/migrations/rehearsal-1/stage",
    "gitStage": "/cache/.cutover-rehearsal-1",
    "backup": "/offline/backup",
    "manifestPath": "/offline/manifest.json",
    "journalPath": "/maintenance/journal.json",
    "configuration": ["/offline/deployment.env", "/offline/deployment-version.txt"]
  },
  "deployment": {
    "kind": "compose",
    "namespace": "studio-rehearsal",
    "lifecycleLock": "/run/noveltea/controller.lock"
  },
  "database": { "backend": "sqlite" },
  "decisions": { "selectedAccounts": [], "publicationTargets": [] }
}
```

Protect the configuration (mode 0600) and backup directory (0700). For
PostgreSQL, include the existing PostgreSQL Compose overlay and replace
`database` with:

```json
{
  "backend": "postgres",
  "sourceUrlEnv": "DATABASE_URL",
  "adminUrlEnv": "NT_MAINTENANCE_ADMIN_URL",
  "storagePath": "/postgres-storage",
  "grantController": true
}
```

PostgreSQL snapshots are isolated physical database copies on the same
quiesced cluster; database ACLs/settings are reconciled and row/schema
digests checked. Preserve the cluster and its role/secret configuration;
the snapshot is not an off-cluster disaster recovery backup. Retain all
generated backup/stage/restore databases until independently verified and
explicitly released. The PostgreSQL source database remains unavailable to
normal connections after activation/restoration.

Local use has the same commands through
`pnpm --filter @noveltea/studio maintenance:cutover`, with absolute
canonical paths, `deployment: {"kind":"local"}`, and journal at
`D/migrations/journal.json`. Set database credentials through the named
environment variables for PostgreSQL. The converter requires Linux
`flock`, `lsof`, Git and GNU file utilities.

## Command sequence

With the selected Compose files and dedicated project arguments, build the
maintenance service once, then invoke the following:

```sh
docker compose --profile maintenance build maintenance
docker compose --profile maintenance run --rm --no-deps maintenance prepare /offline/config.json --offline-confirmed
docker compose --profile maintenance run --rm --no-deps maintenance stage /offline/config.json --offline-confirmed APPROVED_MANIFEST_SHA256
docker compose --profile maintenance run --rm --no-deps maintenance activate /offline/config.json --offline-confirmed APPROVED_MANIFEST_SHA256
docker compose --profile maintenance run --rm --no-deps maintenance verify /offline/config.json --offline-confirmed APPROVED_MANIFEST_SHA256
docker compose --profile maintenance run --rm --no-deps maintenance align-sparse /offline/config.json --offline-confirmed APPROVED_MANIFEST_SHA256
```

Review the private manifest before approving the exact printed SHA-256.
Resolve any rejected inventory or ambiguous identity explicitly; no remote
requests, guessed publication targets, or automatic cleanup are performed.
The converter checks capacity, exclusive locks, sessions, retained Git and
checkpoint state before activation. The operator remains responsible for
maintaining quiescence between commands and ensuring the selected volumes
and configuration are the intended rehearsal sources.

A failed prepare in QUIESCING may be retried with `--retry` instead of a
digest. A failed stage in BACKED_UP may be retried with the approved digest
followed by `--retry`. Partial outputs are quarantined. After activation
begins, the supported recovery is coordinated restoration, not speculative
replay of individual filesystem moves:

```sh
docker compose --profile maintenance run --rm --no-deps maintenance restore /offline/config.json --offline-confirmed
```

Restore verifies the retained backup and preserves interrupted outputs.
It records RESTORED_LEGACY, which does not authorize starting the new
runtime. Successful activation records SQL_ACTIVE, CHECKPOINT_ACTIVE and
STORAGE_ACTIVE, but leaves the journal ACTIVATING. Independent #53
integrity verification compares the retained backup, approved mapping, stage evidence and active SQL/checkpoint/Git stores. A successful check records VERIFIED but leaves ACTIVATING; a failed recheck invalidates VERIFIED. The later runtime/operator release gates must be satisfied before any COMPLETE transition. See [certification evidence](milestone-4-integrity-certification.md).

## Explicit release (after operator approval only)

After review of the isolated deployment rehearsal, the release certification
and the approved manifest for the actual deployment, keep all services and
external writers quiesced. Verify and align the retained sparse worktrees
using the commands above. The alignment evidence binds the post-alignment
Git state to the original integrity receipt. Then explicitly authorize release:

```sh
docker compose --profile maintenance run --rm --no-deps maintenance release /offline/config.json --offline-confirmed APPROVED_MANIFEST_SHA256 --release-approved
```

Local mode uses the same arguments with `maintenance:cutover`. The digest
and approval flag are both required. The command takes the same exclusive
locks, revalidates the backup, approved plan, database/checkpoint bytes or
logical digests, generation receipts and aligned Git evidence, and only then
re-enables PostgreSQL connections (if applicable) and atomically records
COMPLETE. Do not edit the journal or manually enable PostgreSQL instead.

If interrupted before COMPLETE, keep services stopped and rerun the same
approved release; the journal still denies runtime admission and the command
rechecks all evidence. An interruption during sparse alignment without its
receipt requires coordinated restoration. A mismatch during release is a
blocker; inspect protected evidence and restore rather than overriding the
checks. Once COMPLETE is durable, do not rerun conversion or release: start
current services in dependency order and verify readiness. An interrupted
command may already have committed COMPLETE; inspect the protected journal
before deciding. After runtime writes, restoration requires a new backup and
an explicit recovery decision. Neither a successful test nor this documented
procedure authorizes touching live state.
