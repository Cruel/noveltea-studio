import { sql, type Kysely } from 'kysely'
import { Migrator } from 'kysely/migration'
import { openSchemaConnection, type DatabaseOptions } from '../kysely-connection'
import { migrateDatabase } from '../migrations'
import { migrations } from './registry'
import { gitConnectionsMigration } from './0004_git_connections'
import { repositoryCatalogMigration } from './0005_repository_catalog'
import { createCatalogPlan, manifestDigest, verifyCatalogPlan } from './catalog-plan'
import { cutoverSchemaVersion, verifyManifestDigest, type CutoverManifest } from './cutover-manifest'
import type { MigrationBackend } from './cutover-column'

export const cutoverMigrationNames = [...Object.keys(migrations), '0004_git_connections', cutoverSchemaVersion]
export interface StorageGeneration {
  generationId: string
  manifestSha256: string
  schemaVersion: typeof cutoverSchemaVersion
}
export async function assertCutoverHistory(db: Kysely<any>) {
  const names = (await sql<{ name: string }>`select name from kysely_migration order by name`.execute(db)).rows.map(r => r.name)
  if (names.join(',') !== cutoverMigrationNames.join(','))
    throw new Error('Cutover app migration history is not current')
}
export async function assertAppGeneration(db: Kysely<any>, expected: StorageGeneration, controller = false) {
  if (!controller) await assertCutoverHistory(db)
  const rows = await db.selectFrom('studioStorageGeneration')
    .select(['singleton', 'generationId', 'manifestSha256', 'schemaVersion']).execute()
  const row = rows[0]
  if (rows.length !== 1 || row?.singleton !== 1 || row.generationId !== expected.generationId ||
    row.manifestSha256 !== expected.manifestSha256 || row.schemaVersion !== expected.schemaVersion)
    throw new Error('App storage generation does not match the approved manifest')
}

/** Maintenance caller MUST hold the exclusive deployment lifecycle lock and
 * quiesce all writers. The caller supplies the immutable approved manifest.
 * Do not invoke this from ordinary startup. #52 owns that lifecycle. */
export async function migrateCutoverDatabase(
  db: Kysely<any>, backend: MigrationBackend, manifest: CutoverManifest, approvedSha256: string,
) {
  verifyManifestDigest(manifest, approvedSha256)
  const plan = manifest.catalog
  const connectionMigration = gitConnectionsMigration(plan.observedAt, backend)
  const migrator = new Migrator({ db, provider: { async getMigrations() {
    return {
      ...migrations,
      '0004_git_connections': {
        ...connectionMigration,
        async up(tx: Kysely<any>) {
          await verifyCatalogPlan(tx, plan)
          await connectionMigration.up(tx)
        },
      },
      [cutoverSchemaVersion]: repositoryCatalogMigration(backend, plan, approvedSha256),
    }
  } } })
  // A populated plan was constructed from a 0003 snapshot. Only that exact
  // source or a previously verified forward maintenance state can proceed.
  const history = (await sql<{ name: string }>`select name from kysely_migration order by name`.execute(db)).rows.map(r => r.name)
  if (![3, 4, 5].includes(history.length) ||
    history.join(',') !== cutoverMigrationNames.slice(0, history.length).join(','))
    throw new Error('Unexpected source migration history; restore the coordinated backup')
  const result = await migrator.migrateToLatest()
  if (result.error) throw result.error
  await assertAppGeneration(db, {
    generationId: plan.generationId, manifestSha256: approvedSha256, schemaVersion: cutoverSchemaVersion,
  })
}

/** Only for disposable empty-schema type generation and parity certification.
 * Refuses a nonempty database and never opens a configured runtime database. */
export async function openCutoverSchemaForVerification(options: DatabaseOptions) {
  const connection = openSchemaConnection<any>(options)
  try {
    if ((await connection.db.introspection.getTables({ withInternalKyselyTables: true })).length)
      throw new Error('Schema verification requires a disposable empty database')
    await migrateDatabase(connection.db, '0003_multi_user')
    const catalog = await createCatalogPlan(connection.db, {
      generationId: 'schema-verification', observedAt: '2026-11-30T00:00:00.000Z',
      evidence: { stories: [], threads: [], selectedAccounts: [] },
    })
    const manifest: CutoverManifest = { version: 1, catalog, inventory: { kind: 'schema-verification' } }
    await migrateCutoverDatabase(connection.db, options.backend, manifest, manifestDigest(manifest))
    return connection
  } catch (error) {
    await connection.shared.close()
    throw error
  }
}
