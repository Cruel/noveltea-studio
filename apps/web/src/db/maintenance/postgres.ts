import { maintenanceBoundary } from './boundary'
import { mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { Pool } from 'pg'
import { manifestDigest, type CatalogPlan } from '../migrations/catalog-plan'
import { assertAppGeneration } from '../migrations/cutover'
import { initializeCutoverSchema } from '../cutover-schema'
import { openSchemaConnection } from '../kysely-connection'
import { readApprovedCutoverManifest, readPreparedCutoverManifest, assertMatchingGeneration, readGitGeneration, readMaintenanceJournal } from '../storage-generation'
import { assertCheckpointGeneration } from '../storage-readiness'
import { type BackupPaths, type PostgresBackupReceipt, captureFileBackup, verifyFileBackup, validateBackupPaths, assertCapacity, externalRootsForMaintenance } from './backup'
import { stageOwnedStorage, stageLocalStorage, type OwnedStorageInventory } from './owned-storage'
import { stagePiLayout } from './pi-layout'
import { retainedHistory } from './retained-history'
import { convertPostgresCheckpoints, type RetainedObserver } from './checkpoints'
import { type StageEvidenceBase, readStageEvidence, activateGitStorage, restoreFileStores } from './activate'
import { writeMaintenanceEvidence } from './evidence'
import { preservationManifest, assertPreservedRows } from './preservation'
import { type PostgresMaintenanceOptions, withAdmin, sourceDatabase, databaseUrl, maintenanceDatabaseName, databaseMetadata, cloneDatabase, assertNoSessions, allowConnections, assertPostgresCapacity, digestPostgres, ident } from './postgres-snapshot'

async function pgPreservation(options: PostgresMaintenanceOptions, database: string, plan: CatalogPlan, source: boolean) {
  const pool = new Pool({ connectionString: databaseUrl(options.adminUrl, database), max: 1 })
  try {
    const client = await pool.connect()
    try {
      await client.query('begin isolation level repeatable read read only')
      return await preservationManifest(async table => (await client.query('select * from public.' + ident(table))).rows, plan, source)
    } finally {
      try { await client.query('rollback') } finally { client.release() }
    }
  } finally { await pool.end() }
}
function fail(reason: string): never { throw new Error('PostgreSQL maintenance: ' + reason) }
function databaseOptions(options: PostgresMaintenanceOptions, database: string) {
  return { backend: 'postgres' as const, connection: { connectionString: databaseUrl(options.sourceUrl, database) } }
}
async function readBackup(paths: BackupPaths, options: PostgresMaintenanceOptions, unchanged: boolean) {
  const evidence = await verifyFileBackup(paths, unchanged)
  const postgres = evidence.postgres
  if (!postgres || postgres.database !== sourceDatabase(options)) fail('PostgreSQL backup source identity differs')
  return postgres
}
async function digestDisabled(admin: Pool, options: PostgresMaintenanceOptions, database: string) {
  await allowConnections(admin, database, true)
  try { return await digestPostgres(options, database) }
  finally { await allowConnections(admin, database, false) }
}
async function verifyBackupDatabase(admin: Pool, options: PostgresMaintenanceOptions, evidence: PostgresBackupReceipt) {
  const actual = await digestDisabled(admin, options, evidence.backupDatabase)
  if (manifestDigest(actual) !== evidence.sourceSha256) fail('backup database data or schema differs')
  const { owner, settings, grants, connectionLimit } = await databaseMetadata(admin, evidence.backupDatabase)
  if (manifestDigest({ owner, settings, grants, connectionLimit }) !==
    manifestDigest({ owner: evidence.owner, settings: evidence.settings, grants: evidence.grants, connectionLimit: evidence.connectionLimit }))
    fail('backup database grants or settings differ')
  return actual
}
export async function capturePostgresBackup(paths: BackupPaths, options: PostgresMaintenanceOptions) {
  validateBackupPaths(paths)
  const { journal } = await readPreparedCutoverManifest(paths.manifestPath, paths.journalPath)
  if (journal.phase !== 'QUIESCING' || readdirSync(paths.backup).length) fail('backup requires QUIESCING and an empty private directory')
  assertCapacity(paths, await externalRootsForMaintenance(paths))
  const receipt = await withAdmin(options, async admin => {
    const database = sourceDatabase(options)
    await assertPostgresCapacity(options, admin, database)
    await assertNoSessions(admin, database)
    const metadata = await databaseMetadata(admin, database)
    const source = await digestDisabled(admin, options, database)
    const backupDatabase = maintenanceDatabaseName(journal.generationId, 'backup')
    await cloneDatabase(admin, database, backupDatabase, metadata)
    maintenanceBoundary('backup:database-copy')
    const result: PostgresBackupReceipt = { database, backupDatabase, sourceSha256: manifestDigest(source), ...metadata }
    await verifyBackupDatabase(admin, options, result)
    return result
  })
  return captureFileBackup(paths, receipt)
}
type PgStage = StageEvidenceBase & { database: string; backupDatabase: string; appSha256: string; checkpointSha256: string }
async function convertCheckpointStore(options: PostgresMaintenanceOptions, database: string, inventory: OwnedStorageInventory,
  generation: Pick<PgStage, 'generationId' | 'manifestSha256' | 'schemaVersion'>, observedAt: string, observe?: RetainedObserver) {
  const pool = new Pool(databaseOptions(options, database).connection)
  try { await convertPostgresCheckpoints(pool, inventory.threadRoots, generation, observedAt, observe) }
  finally { await pool.end() }
}

export async function stagePostgresCutover(paths: BackupPaths, options: PostgresMaintenanceOptions) {
  const backup = await readBackup(paths, options, true)
  const { manifest, generation, journal } = await readApprovedCutoverManifest(paths.manifestPath, paths.journalPath)
  if (journal.phase !== 'BACKED_UP') fail('staging requires BACKED_UP')
  const inventory = manifest.inventory as OwnedStorageInventory
  const piSha256 = stagePiLayout(paths.data, paths.dataStage)
  if (piSha256 !== (manifest.piLayoutSha256 ?? null)) throw new Error('Maintenance Pi layout: differs from approved plan')
  const converted = await withAdmin(options, async admin => {
    await verifyBackupDatabase(admin, options, backup)
    if (manifestDigest(await digestDisabled(admin, options, backup.database)) !== backup.sourceSha256)
      fail('source database changed after backup')
    const database = maintenanceDatabaseName(journal.generationId, 'stage')
    await cloneDatabase(admin, backup.backupDatabase, database, backup)
    maintenanceBoundary('stage:database-copy')
    try {
      if (manifestDigest(await digestPostgres(options, database)) !== backup.sourceSha256) fail('stage database differs from backup')
      const history = retainedHistory(manifest.catalog, piSha256 ? paths.dataStage : paths.data)
      const legacy = openSchemaConnection<any>(databaseOptions(options, database))
      try { await history.sql(legacy.db) } finally { await legacy.shared.close() }
      await initializeCutoverSchema(databaseOptions(options, database), { ...paths, grantController: options.grantController })
      await convertCheckpointStore(options, database, inventory, generation, manifest.catalog.observedAt, history.observe)
      const digests = await digestPostgres(options, database)
      return { database, appSha256: digests.app, checkpointSha256: digests.checkpoints }
    } finally { await allowConnections(admin, database, false) }
  })
  const roots = { data: paths.data, workspace: paths.workspace, stage: paths.gitStage }
  const git = stageOwnedStorage(manifest.catalog, roots, inventory)
  const locals = stageLocalStorage(roots, inventory)
  maintenanceBoundary('stage:git')
  await readBackup(paths, options, true)
  for (const root of [paths.dataStage, paths.gitStage]) execFileSync('sync', ['-f', root])
  const staged: PgStage = { version: 1, ...generation, ...converted, backupDatabase: backup.backupDatabase,
    gitSha256: manifestDigest({ git, locals }), git, locals, piSha256 }
  const stageSha256 = await writeMaintenanceEvidence(join(paths.dataStage, 'stage-evidence.json'), staged, 0o600)
  maintenanceBoundary('stage:before-journal')
  await writeMaintenanceEvidence(paths.journalPath, { ...journal, stageSha256, phase: 'STAGED' }, 0o640, true)
  return staged
}

export async function activatePostgresCutover(paths: BackupPaths, options: PostgresMaintenanceOptions,
  afterStep?: (step: 'SQL_ACTIVE' | 'CHECKPOINT_ACTIVE' | 'STORAGE_ACTIVE') => void) {
  const backup = await readBackup(paths, options, true)
  const { journal, generation, manifest, staged, inventory } = await readStageEvidence<PgStage>(paths)
  if (journal.phase !== 'STAGED' || staged.backupDatabase !== backup.backupDatabase ||
    !staged.database.startsWith('studio_m4_') || staged.database === backup.database || staged.database === backup.backupDatabase)
    fail('stage database identity differs')
  return withAdmin(options, async admin => {
    await verifyBackupDatabase(admin, options, backup)
    const expected = await digestDisabled(admin, options, staged.database)
    if (expected.app !== staged.appSha256 || expected.checkpoints !== staged.checkpointSha256 ||
      manifestDigest(await digestDisabled(admin, options, backup.database)) !== backup.sourceSha256)
      fail('source or staged database changed')
    let current = { ...journal, phase: 'ACTIVATING' as const, steps: {} }
    const persist = () => writeMaintenanceEvidence(paths.journalPath, current, 0o640, true)
    const record = async (step: 'SQL_ACTIVE' | 'CHECKPOINT_ACTIVE' | 'STORAGE_ACTIVE', digest: string) => {
      current = { ...current, steps: { ...current.steps, [step]: digest } }
      await persist(); afterStep?.(step)
    }
    const dataRollback = join(paths.dataStage, 'rollback'), gitRollback = join(paths.gitStage, 'rollback')
    for (const path of [dataRollback, gitRollback]) mkdirSync(path, { mode: 0o700 })
    await persist()
    maintenanceBoundary('activate:before-sql')
    await allowConnections(admin, backup.database, true)
    try {
      await initializeCutoverSchema(databaseOptions(options, backup.database), { ...paths, grantController: options.grantController })
      await assertNoSessions(admin, backup.database)
      const app = await digestPostgres(options, backup.database)
      if (app.app !== expected.app || app.checkpoints !== (await verifyBackupDatabase(admin, options, backup)).checkpoints)
        fail('activated SQL differs from stage or checkpoint source changed')
      await record('SQL_ACTIVE', app.app)
      await convertCheckpointStore(options, backup.database, inventory, generation, manifest.catalog.observedAt)
      await assertNoSessions(admin, backup.database)
      const checkpoints = await digestPostgres(options, backup.database)
      if (checkpoints.app !== expected.app || checkpoints.checkpoints !== expected.checkpoints) fail('activated checkpoint differs from stage')
      await record('CHECKPOINT_ACTIVE', checkpoints.checkpoints)
      const actual = await activateGitStorage(paths, staged, inventory, generation, dataRollback, gitRollback)
      await record('STORAGE_ACTIVE', manifestDigest(actual))
      const dbOptions = databaseOptions(options, backup.database)
      const connection = openSchemaConnection<any>(dbOptions)
      try { await assertAppGeneration(connection.db, generation) }
      finally { await connection.shared.close() }
      await assertCheckpointGeneration(dbOptions, paths.data, generation)
      assertMatchingGeneration(await readGitGeneration(paths.workspace), generation)
      return { generation, repositories: actual }
    } finally {
      // No normal runtime connection may be admitted while the journal
      // remains non-COMPLETE. #53's verifier can open it under maintenance.
      await allowConnections(admin, backup.database, false)
    }
  })
}

/** Restore to a separate verified database, then exchange database names in
 * a transaction so the configured connection remains unchanged. Never drop
 * a damaged DB or backup. The restored legacy DB remains stopped. */
export async function restorePostgresCutover(paths: BackupPaths, options: PostgresMaintenanceOptions) {
  const backup = await readBackup(paths, options, false)
  const journal = await readMaintenanceJournal(paths.journalPath)
  if (!['BACKED_UP', 'STAGED', 'ACTIVATING'].includes(journal.phase)) fail('restoration requires an unreleased generation')
  return withAdmin(options, async admin => {
    await verifyBackupDatabase(admin, options, backup)
    const restored = maintenanceDatabaseName(journal.generationId, 'restore')
    await cloneDatabase(admin, backup.backupDatabase, restored, backup)
    if (manifestDigest(await digestDisabled(admin, options, restored)) !== backup.sourceSha256) fail('restored database differs from backup')
    await allowConnections(admin, backup.database, false)
    await restoreFileStores(paths)
    const previous = maintenanceDatabaseName(journal.generationId, 'previous')
    const client = await admin.connect()
    try {
      await client.query('begin')
      await assertNoSessions(client, backup.database)
      await assertNoSessions(client, restored)
      await client.query('alter database ' + ident(backup.database) + ' rename to ' + ident(previous))
      maintenanceBoundary('restore:database-rename')
      await client.query('alter database ' + ident(restored) + ' rename to ' + ident(backup.database))
      await client.query('commit')
    } catch (error) { await client.query('rollback'); throw error }
    finally { client.release() }
    maintenanceBoundary('restore:before-journal')
    await writeMaintenanceEvidence(paths.journalPath, { ...journal, phase: 'RESTORED_LEGACY', steps: {} }, 0o640, true)
    return { previousDatabase: previous, restoredDatabase: backup.database }
  })
}

/** Reopen the quiesced actual target and the retained backup, independently
 * of the activation process. No runtime connections remain enabled. */
export async function verifyActivatedPostgres(paths: BackupPaths, options: PostgresMaintenanceOptions,
  expected: Pick<PgStage, 'appSha256' | 'checkpointSha256' | 'generationId' | 'manifestSha256' | 'schemaVersion'>, plan: CatalogPlan) {
  const backup = await readBackup(paths, options, false)
  await withAdmin(options, async admin => {
    await verifyBackupDatabase(admin, options, backup)
    await allowConnections(admin, backup.backupDatabase, true)
    let before
    try { before = await pgPreservation(options, backup.backupDatabase, plan, true) }
    finally { await allowConnections(admin, backup.backupDatabase, false) }
    await allowConnections(admin, backup.database, true)
    try {
      assertPreservedRows(before, await pgPreservation(options, backup.database, plan, false))
      const actual = await digestPostgres(options, backup.database)
      if (actual.app !== expected.appSha256 || actual.checkpoints !== expected.checkpointSha256)
        fail('activated database differs from verified stage')
      const dbOptions = databaseOptions(options, backup.database)
      const connection = openSchemaConnection<any>(dbOptions)
      const generation = { generationId: expected.generationId, manifestSha256: expected.manifestSha256, schemaVersion: expected.schemaVersion }
      try { await assertAppGeneration(connection.db, generation) }
      finally { await connection.shared.close() }
      await assertCheckpointGeneration(dbOptions, paths.data, generation)
    } finally { await allowConnections(admin, backup.database, false) }
  })
}
