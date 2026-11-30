import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, rm, writeFile, chmod } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { Pool } from 'pg'
import { withDisposableState } from './migration-certification/disposable-state'
import { sql } from 'kysely'
import { openSchemaConnection, type DatabaseOptions } from '../src/db/kysely-connection'
import { migrateDatabase } from '../src/db/migrations'
import { withDisposablePostgres } from '../src/db/disposable-postgres'
import { createCatalogPlan, manifestDigest } from '../src/db/migrations/catalog-plan'
import { openCutoverSchemaForVerification } from '../src/db/migrations/cutover'
import { grantCutoverControllerCatalog } from '../src/db/migrations/controller-grants'
import { initializeCutoverSchema } from '../src/db/cutover-schema'
import { type MaintenanceJournal, readCompleteGeneration } from '../src/db/storage-generation'
import { assertControllerStorageReady, assertLocalStorageReady, assertWebStorageReady, assertWorkerStorageReady } from '../src/db/storage-readiness'
import { initializeCheckpointer } from '../src/lib/checkpointer.server'

const now = '2026-11-30T00:00:00.000Z'
const evidenceDigest = 'a'.repeat(64)
async function testReadiness(optionsFor: (root: string) => DatabaseOptions) {
  const root = await mkdtemp(join(tmpdir(), 'studio-0005-readiness-'))
  const options = optionsFor(root)
  const manifestPath = join(root, 'plan.json')
  const journalPath = join(root, 'journal.json')
  const workspace = join(root, 'git')
  try {
    await mkdir(workspace)
    const source = openSchemaConnection<any>(options)
    let catalog
    try {
      await migrateDatabase(source.db, '0003_multi_user')
      await source.db.insertInto('users').values({ id: 'owner', email: 'owner@example.invalid', name: 'Owner',
        role: 'admin', createdAt: now, updatedAt: now }).execute()
      catalog = await createCatalogPlan(source.db, { generationId: 'generation-1', observedAt: now,
        evidence: { stories: [], threads: [], selectedAccounts: [] } })
    } finally { await source.shared.close() }
    const manifest = { version: 1, catalog, inventory: { fixture: 'test' } }
    const bytes = JSON.stringify(manifest)
    const journal: MaintenanceJournal = {
      version: 1, generationId: 'generation-1', manifestSha256: manifestDigest(manifest),
      sourceSchemaHistory: catalog.sourceSchemaHistory, sourceSchemaSha256: catalog.sourceSchemaSha256,
      schemaVersion: '0005_repository_catalog',
      planRef: 'plan-1', planSha256: createHash('sha256').update(bytes).digest('hex'),
      backupRef: 'backup-1', backupSha256: evidenceDigest, phase: 'BACKED_UP', steps: {},
    }
    const writeJournal = () => writeFile(journalPath, JSON.stringify(journal), { mode: 0o640 })
    await writeFile(manifestPath, bytes, { mode: 0o600 })
    await assert.rejects(initializeCutoverSchema(options, { manifestPath, journalPath }), /journal/)
    await writeJournal()
    await writeFile(manifestPath, bytes + ' ')
    await assert.rejects(initializeCutoverSchema(options, { manifestPath, journalPath }), /plan hash/)
    await writeFile(manifestPath, bytes)
    const generation = await initializeCutoverSchema(options, { manifestPath, journalPath })
    const target = openSchemaConnection<any>(options)
    try {
      await assert.rejects(assertWebStorageReady(target.db, journalPath, async () => generation), /maintenance/)
      journal.phase = 'COMPLETE'
      await writeJournal()
      await assert.rejects(readCompleteGeneration(journalPath), /activation evidence/)
      journal.steps = { SQL_ACTIVE: evidenceDigest, CHECKPOINT_ACTIVE: evidenceDigest, STORAGE_ACTIVE: evidenceDigest, VERIFIED: evidenceDigest }
      await writeJournal()
      await assert.rejects(initializeCutoverSchema(options, { manifestPath, journalPath }), /maintenance-stage/)
      await assert.rejects(assertControllerStorageReady(target.db, journalPath, workspace), /Git storage/)
      await writeFile(join(workspace, 'storage-generation.json'), JSON.stringify({ version: 1, ...generation }), { mode: 0o640 })
      assert.deepEqual(await assertControllerStorageReady(target.db, journalPath, workspace), generation)
      await assert.rejects(assertWebStorageReady(target.db, journalPath, async () => ({ ...generation, generationId: 'wrong' })), /mismatch/)
      await assert.rejects(assertWebStorageReady(target.db, journalPath, async () => { throw new Error('worker offline') }), /worker offline/)
      assert.deepEqual(await assertWebStorageReady(target.db, journalPath, async () => generation), generation)
      // Actual saver initialization and actual checkpoint generation receipt.
      // The production receipt writer belongs to #52.
      await assert.rejects(assertLocalStorageReady(target.db, journalPath, workspace, options, root))
      await initializeCheckpointer(options, root)
      if (options.backend === 'sqlite') {
        const checkpoint = new Database(join(root, 'checkpoints.sqlite'))
        try {
          checkpoint.exec('create table studio_storage_generation (singleton integer not null primary key, generation_id text not null, manifest_sha256 text not null, schema_version text not null, created_at text not null) without rowid')
          checkpoint.prepare('insert into studio_storage_generation values (1, ?, ?, ?, ?)').run(generation.generationId, generation.manifestSha256, generation.schemaVersion, now)
        } finally { checkpoint.close() }
      } else {
        const pool = new Pool(options.connection)
        try {
          await pool.query('create table studio_checkpoints.studio_storage_generation (singleton integer not null primary key, generation_id text not null, manifest_sha256 text not null, schema_version text not null, created_at text not null)')
          await pool.query('insert into studio_checkpoints.studio_storage_generation values (1, $1, $2, $3, $4)',
            [generation.generationId, generation.manifestSha256, generation.schemaVersion, now])
        } finally { await pool.end() }
      }
      assert.deepEqual(await assertLocalStorageReady(target.db, journalPath, workspace, options, root), generation)
      await assert.rejects(assertWorkerStorageReady(target.db, journalPath, workspace, options, root, async () => ({ ...generation, generationId: 'wrong' })), /mismatch/)
      assert.deepEqual(await assertWorkerStorageReady(target.db, journalPath, workspace, options, root, async () => generation), generation)
      await chmod(journalPath, 0o644)
      await assert.rejects(readCompleteGeneration(journalPath), /journal/)
    } finally { await target.shared.close() }
  } finally { await rm(root, { recursive: true, force: true }) }
}
test('SQLite maintenance schema entrypoint and role readiness fail closed', () =>
  testReadiness(root => ({ backend: 'sqlite', path: join(root, 'studio.sqlite') })))
const url = process.env.NT_TEST_PG_URL
test('PostgreSQL maintenance schema entrypoint and role readiness fail closed', { skip: !url }, () =>
  withDisposableState('postgres', url!, state => testReadiness(() => state.options)))

test('PostgreSQL controller grants are column-scoped and deny sensitive data and writes',
  { skip: !url || process.env.NT_TEST_PG_ROLE_GRANTS !== '1' }, () =>
    withDisposablePostgres(url!, async options => {
      const { db, shared } = await openCutoverSchemaForVerification(options)
      const role = 'studio_controller_test_' + randomUUID().replaceAll('-', '').slice(0, 16)
      try {
        await sql`create role ${sql.id(role)} nologin`.execute(db)
        await sql`grant select on stories, threads, accounts to ${sql.id(role)}`.execute(db)
        await db.transaction().execute(tx => grantCutoverControllerCatalog(tx, role))
        const asRole = (statement: ReturnType<typeof sql>) => db.transaction().execute(async tx => {
          await sql`set local role ${sql.id(role)}`.execute(tx)
          await statement.execute(tx)
        })
        await asRole(sql`select owner_id, id, repository_id, story_subdir, archived_at from stories`)
        await asRole(sql`select owner_id, id, story_id, worktree_path, archived_at from threads`)
        await asRole(sql`select owner_id, id, source_kind, archived_at from repositories`)
        await asRole(sql`select generation_id, manifest_sha256, schema_version from studio_storage_generation`)
        for (const statement of [
          sql`select * from accounts`, sql`select * from git_connections`, sql`select * from publications`,
          sql`select title from stories`, sql`select default_mode from threads`, sql`select connection_id from repositories`,
          sql`update threads set archived_at = null`, sql`delete from studio_storage_generation`,
          sql`select * from kysely_migration`,
        ]) await assert.rejects(asRole(statement), /permission denied/)
      } finally {
        // Drop owned grants before dropping the temporary role; no live roles touched.
        await sql`drop owned by ${sql.id(role)}`.execute(db)
        await sql`drop role ${sql.id(role)}`.execute(db)
        await shared.close()
      }
    }))
