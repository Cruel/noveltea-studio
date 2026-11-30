import { sql, type Kysely } from 'kysely'
import { Migrator } from 'kysely/migration'
import { openSchemaConnection, type DatabaseOptions } from './kysely-connection'

import { migrations } from './migrations/registry'
import { assertAppStorageReady, maintenanceJournalPath, readCompleteGeneration } from './storage-generation'
import { studioDataDir, studioWorkspaceDir } from './options'
import type { StudioDb } from './studio-db'

function studioMigrator(db: Kysely<any>) {
  return new Migrator({ db, provider: { async getMigrations() { return migrations } } })
}
export async function assertDatabaseReady(db: Kysely<any>) {
  const applied = (await sql<{ name: string }>`select name from kysely_migration order by name`.execute(db)).rows.map(row => row.name)
  if (applied.join(',') !== Object.keys(migrations).join(','))
    throw new Error('Studio database schema is not current; run init.')
}
export async function migrateDatabase(db: Kysely<any>, target?: string) {
  const migrator = studioMigrator(db)
  const result = await (target ? migrator.migrateTo(target) : migrator.migrateToLatest())
  if (result.error) throw result.error
}

export async function openMigratedDatabase(options: DatabaseOptions) {
  const connection = openSchemaConnection(options)
  try {
    await migrateDatabase(connection.db)
    return connection
  } catch (error) {
    await connection.shared.close()
    throw error
  }
}

/** Compose roles never invoke the migration writer; local development retains automatic setup. */
export async function openRuntimeDatabase(options: DatabaseOptions, managed = process.env.NT_INIT_MANAGED === '1') {
  if (!managed && !process.env.NT_AGENT_RPC_URL) {
    const { initializeFreshGeneration, journalExists } = await import('./fresh-generation')
    const journal = maintenanceJournalPath()
    if (!await journalExists(journal)) await initializeFreshGeneration(options, studioDataDir(), studioWorkspaceDir(), journal)
  }
  await readCompleteGeneration(maintenanceJournalPath())
  const connection = openSchemaConnection<StudioDb>(options.backend === 'sqlite' ? { ...options, fileMustExist: true } : options)
  try {
    await assertAppStorageReady(connection.db, maintenanceJournalPath())
    return connection
  } catch (error) {
    await connection.shared.close()
    throw error
  }
}
