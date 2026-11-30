# Milestone 4 schema stage (#51)

This is a maintenance-stage implementation on `milestone-4-cutover`, against the
approved design in `milestone-4-cutover-design.md` (revision `165291b`, approval
recorded under #48). Do not deploy this intermediate branch or run a migration
against live authoring data. The legacy runtime remains intentionally
incompatible with schema 0005.

## Converter handoff (#52)

- Quiesce all writers and hold the exclusive deployment lifecycle lock. Inventory
  the actual Git roots/common dirs, directory aliases, historical branch/base
  evidence, worktrees and checkpoint state. The SQL planner does not probe Git,
  follow paths or make network requests; it requires that verified evidence.
- Against the quiesced 0003 source, call `createCatalogPlan(db, { generationId,
  observedAt, evidence })` in `db/migrations/catalog-plan.ts`. Review all reported
  unresolved bindings/targets and metadata conflicts; hard conflicts abort the
  plan. Keep all IDs and history intact. Include this plan and the complete
  storage inventory in a `CutoverManifest` v1. The plan exposes the reviewed
  Story-to-Repository mapping, original Story remote metadata, and original/
  resolved Thread Publication targets; the converter must consume these exact
  mappings rather than deriving another set. The canonical `manifestDigest`
  covers the entire immutable manifest; the journal also records the SHA-256
  of its exact serialized file bytes. Keep this evidence private.
- `initializeCutoverSchema(options, { manifestPath, journalPath, grantController })`
  in `db/cutover-schema.ts` is the maintenance SQL entrypoint. It checks the
  protected journal and manifest before opening the existing database. It runs
  0004/0005 through Kysely, revalidates the legacy snapshot and checks the
  actual SQL generation row. `grantController` enables the PostgreSQL
  column-scoped grants in the split deployment. The caller must supply and
  retain the lock; this API is not a standalone operator migration command.
- SQL is forward-only; on ambiguous failure restore the coordinated backup.
  A verified 0004-only intermediate state may resume. The 0005 receipt alone
  is not activation: #52 owns atomic journal transitions, checkpoint and W
  receipt writes, physical conversion and rollback. For fresh initialization,
  #52 must establish empty stores under the same maintenance protocol before
  creating an empty plan (the disposable schema verifier is not runtime init).

## Runtime handoff (#54)

`storage-readiness.ts` provides fail-closed per-role comparisons of the actual
receipts and downstream generations; the converter supplies the checkpoint/W
receipts and the runtime alignment connects the checks to authenticated health,
RPC and mount admission. The interim legacy startup refuses a cutover journal
or unknown schema; it is not the final readiness gate.

`studio-db.ts` is generated from the normalized 0005 schema. The 0003 type
snapshot under `db/migrations/legacy-studio-db.ts` keeps the old runtime and
historical certification compiling on this intermediate branch. #54 must remove
its imports from runtime code, replace the interim legacy guard, and adopt the
current schema/init; retain the old types only for historical migration evidence.
The historic registry is unchanged for those tests; the maintenance migration
provider extends it with forward-only 0004/0005 and an approved manifest.

## Verification

Use disposable databases only. The focused tests cover both SQLite and
PostgreSQL, including populated rollback after a late graph-swap failure,
0004-only resume validation, owner/provider FK and source checks, exact retained
history, deterministic plan conflicts, and generation mismatch rejection. The Repository/Connection transaction
guards are tested across connections on both engines (including independent
owner-scoped PostgreSQL locks). The shadow graph checks exact transformed
parent rows as well as all unchanged dependent rows before dropping sources.
PostgreSQL controller grants are exercised using a temporary restricted role.
Run the migration tests with `NT_TEST_PG_URL` and `NT_TEST_PG_ROLE_GRANTS=1`;
run `pnpm typecheck`, `pnpm test` (with the disposable `NT_CERT_PG_URL` as well),
`pnpm --filter @noveltea/studio typegen:check` and
`pnpm --filter @noveltea/studio schema:parity`. This does not certify actual
physical storage conversion, production startup or migrated-runtime operations.
