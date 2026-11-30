// Fresh-only initialization. Never interprets a missing receipt on existing
// data as permission to migrate or reconstruct a generation.
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, realpath } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import Database from 'better-sqlite3'
import { Pool } from 'pg'
import { openSchemaConnection, type DatabaseOptions } from './kysely-connection'
import { migrateDatabase } from './migrations'
import { createCatalogPlan, manifestDigest } from './migrations/catalog-plan'
import { migrateCutoverDatabase, type StorageGeneration } from './migrations/cutover'
import { cutoverSchemaVersion } from './migrations/cutover-manifest'
import { grantCutoverControllerCatalog } from './migrations/controller-grants'
import { writeMaintenanceEvidence } from './maintenance/evidence'
import { withMaintenanceLocks } from './maintenance/admission'
import { initializeCheckpointer } from '../lib/checkpointer.server'
import { assertLocalStorageReady, assertCheckpointGeneration } from './storage-readiness'
import { assertAppGeneration } from './migrations/cutover'
import { assertMatchingGeneration, readGitGeneration, type MaintenanceJournal } from './storage-generation'

export async function journalExists(path: string) {
  return lstat(path).then(() => true, (error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return false; throw error })
}

export async function initializeFreshGeneration(options: DatabaseOptions, data: string, workspace: string, journal: string, grantController = false) {
  for (const root of [data, workspace, dirname(journal)]) {
    await mkdir(root, { recursive: true, mode: 0o750 })
    if (await realpath(root) !== root) throw new Error('Fresh storage roots must be canonical')
  }
  if (workspace === data || workspace.startsWith(data + '/') || data.startsWith(workspace + '/'))
    throw new Error('Storage roots must be separate')
  await withMaintenanceLocks([join(dirname(journal), 'admission.lock')], async () => {
    if (await journalExists(journal)) throw new Error('Existing generation requires verification, not fresh initialization')
    const dataEntries = (await readdir(data)).filter(name => join(data, name) !== dirname(journal))
    if (dataEntries.length || (await readdir(workspace)).length ||
        (await readdir(dirname(journal))).some(name => name !== 'admission.lock'))
      throw new Error('Existing storage without a generation requires explicit maintenance')
    if (options.backend === 'sqlite' && options.path !== join(data, 'studio.sqlite'))
      throw new Error('Fresh SQLite path must be the canonical application database')
    if (options.backend === 'postgres') {
      const pool = new Pool(options.connection)
      try {
        const { rows } = await pool.query("select schema_name from information_schema.schemata where schema_name = 'studio_checkpoints'")
        if (rows.length) throw new Error('Existing checkpoint schema without a generation')
      } finally { await pool.end() }
    }
    const db = openSchemaConnection(options)
    try {
      if ((await db.db.introspection.getTables({ withInternalKyselyTables: true })).length)
        throw new Error('Existing app schema without a generation requires explicit maintenance')
      const generationId = randomUUID()
      const observedAt = new Date().toISOString()
      let state: MaintenanceJournal = { version: 1, generationId, manifestSha256: null,
        sourceSchemaHistory: [], sourceSchemaSha256: null, schemaVersion: cutoverSchemaVersion,
        planRef: null, planSha256: null, backupRef: null, backupSha256: null, phase: 'QUIESCING', steps: {} }
      const write = async (change: Partial<MaintenanceJournal>, replace = true) => {
        state = { ...state, ...change }
        await writeMaintenanceEvidence(journal, state, 0o640, replace)
      }
      await write({}, false)
      // The source is demonstrably empty. Record that fact separately from
      // the migration plan; there are no pre-existing files to back up.
      const backupSha256 = await writeMaintenanceEvidence(join(dirname(journal), 'fresh-source.json'),
        { version: 1, generationId, observedAt, backend: options.backend, appTables: [], checkpointTables: [], dataEntries, workspaceEntries: [] }, 0o600)
      await migrateDatabase(db.db)
      const catalog = await createCatalogPlan(db.db, { generationId, observedAt, evidence: { stories: [], threads: [], selectedAccounts: [] } })
      const manifest = { version: 1 as const, catalog, inventory: { kind: 'fresh-empty', backupSha256 } }
      const manifestSha256 = manifestDigest(manifest)
      const planSha256 = await writeMaintenanceEvidence(join(dirname(journal), 'fresh-plan.json'), manifest, 0o600)
      await write({ phase: 'BACKED_UP', manifestSha256, planRef: generationId, planSha256, backupRef: generationId, backupSha256,
        sourceSchemaHistory: catalog.sourceSchemaHistory, sourceSchemaSha256: catalog.sourceSchemaSha256 })
      const generation: StorageGeneration = { generationId, manifestSha256, schemaVersion: cutoverSchemaVersion }
      await migrateCutoverDatabase(db.db, options.backend, manifest, manifestSha256)
      if (options.backend === 'postgres' && grantController) await grantCutoverControllerCatalog(db.db)
      await initializeCheckpointer(options, data)
      const columns = '(singleton integer not null primary key check (singleton = 1), generation_id text not null, manifest_sha256 text not null, schema_version text not null, created_at text not null)'
      const values = [generationId, manifestSha256, cutoverSchemaVersion, observedAt]
      if (options.backend === 'sqlite') {
        const checkpoint = new Database(join(data, 'checkpoints.sqlite'), { fileMustExist: true })
        try {
          checkpoint.exec('create table studio_storage_generation ' + columns)
          checkpoint.prepare('insert into studio_storage_generation values (1, ?, ?, ?, ?)').run(...values)
          if (checkpoint.pragma('integrity_check', { simple: true }) !== 'ok') throw new Error('Fresh checkpoint integrity failed')
        } finally { checkpoint.close() }
      } else {
        const pool = new Pool(options.connection)
        try {
          await pool.query('create table studio_checkpoints.studio_storage_generation ' + columns)
          await pool.query('insert into studio_checkpoints.studio_storage_generation values (1, $1, $2, $3, $4)', values)
        } finally { await pool.end() }
      }
      const gitDigest = await writeMaintenanceEvidence(join(workspace, 'storage-generation.json'), { version: 1, ...generation }, 0o640)
      await assertAppGeneration(db.db, generation)
      await assertCheckpointGeneration(options, data, generation)
      assertMatchingGeneration(await readGitGeneration(workspace), generation)
      // Separate attestations of the three freshly created stores, plus a
      // durable joint receipt. The journal is the sole runtime release point.
      const steps = { SQL_ACTIVE: manifestDigest({ role: 'app', generation }), CHECKPOINT_ACTIVE: manifestDigest({ role: 'checkpoint', generation }), STORAGE_ACTIVE: gitDigest }
      const verified = await writeMaintenanceEvidence(join(dirname(journal), 'fresh-verified.json'), { generation, steps, backupSha256, planSha256 }, 0o600)
      await write({ phase: 'COMPLETE', steps: { ...steps, VERIFIED: verified } })
      await assertLocalStorageReady(db.db, journal, workspace, options, data)
    } finally { await db.shared.close() }
  })
}
