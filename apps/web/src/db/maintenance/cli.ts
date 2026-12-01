// One-time, offline maintenance command. No normal runtime imports this CLI.
import { existsSync, lstatSync, mkdirSync, realpathSync, readdirSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { openSchemaConnection } from '../kysely-connection'
import { assertDatabaseReady } from '../migrations'
import { manifestDigest } from '../migrations/catalog-plan'
import { readMaintenanceJournal, readPreparedCutoverManifest } from '../storage-generation'
import { cutoverSchemaVersion } from '../migrations/cutover-manifest'
import { assertNoOpenFiles, assertComposeStopped, withMaintenanceLocks } from './admission'
import { buildMaintenancePlan } from './plan'
import { hashMaintenanceFile, writeMaintenanceEvidence } from './evidence'
import { captureSqliteBackup, validateBackupPaths, externalRootsForMaintenance, verifyFileBackup } from './backup'
import { stageBackedUpSqliteCutover, activateSqliteCutover, restoreSqliteCutover, durableMove } from './activate'
import { capturePostgresBackup, stagePostgresCutover, activatePostgresCutover, restorePostgresCutover } from './postgres'
import { alignRetainedSparseWorktrees } from './sparse-alignment'
import type { StudioDb } from '../studio-db'
import { alignedStorageDigest, verifyOfflineIntegrity } from './verify'
import type { OwnedStorageInventory } from './owned-storage'
import { releaseCutover } from './release'
import { execFileSync } from 'node:child_process'
import { sourceDatabase, withAdmin, assertNoSessions, allowConnections, type PostgresMaintenanceOptions } from './postgres-snapshot'

const path = z.string().refine(isAbsolute)
const id = z.string().regex(/^[a-zA-Z0-9_-]+$/).max(100)
const configSchema = z.strictObject({
  designRevision: z.literal('165291b'),
  generationId: id,
  observedAt: z.iso.datetime(),
  paths: z.strictObject({ data: path, workspace: path, dataStage: path, gitStage: path, backup: path,
    manifestPath: path, journalPath: path, configuration: z.array(path).min(1) }),
  deployment: z.discriminatedUnion('kind', [z.strictObject({ kind: z.literal('local') }),
    z.strictObject({ kind: z.literal('compose'), namespace: id, lifecycleLock: path })]),
  database: z.discriminatedUnion('backend', [z.strictObject({ backend: z.literal('sqlite') }),
    z.strictObject({ backend: z.literal('postgres'), sourceUrlEnv: id, adminUrlEnv: id, storagePath: path, grantController: z.boolean() })]),
  decisions: z.strictObject({ selectedAccounts: z.array(z.strictObject({ ownerId: id, provider: z.enum(['github','gitlab']),
    remoteRepoId: z.string().min(1), loginAccountId: id })), publicationTargets: z.array(z.strictObject({ threadId: id, branch: z.string().min(1) })) }),
})
async function main() {
  const [command, configPath, confirmation, approval, retry] = process.argv.slice(2)
  const prepareRetry = command === 'prepare' && approval === '--retry' && retry === undefined
  if (!command || !['prepare','stage','activate','verify','align-sparse','release','restore'].includes(command) || !configPath || confirmation !== '--offline-confirmed' ||
    (['stage','activate','verify','align-sparse','release'].includes(command) && !/^[a-f0-9]{64}$/.test(approval ?? '')) ||
    (command === 'release' ? retry !== '--release-approved' : retry !== undefined && (command !== 'stage' || retry !== '--retry')) || process.argv.length > 7)
    throw new Error('Usage: maintenance:cutover prepare|stage|activate|verify|align-sparse|release|restore /absolute/config.json --offline-confirmed [approved-manifest-sha256] [--retry|--release-approved] (release requires explicit approval; prepare --retry retries incomplete backup)')
  if (!isAbsolute(configPath) || realpathSync(configPath) !== configPath || !lstatSync(configPath).isFile() || lstatSync(configPath).mode & 0o077)
    throw new Error('Maintenance configuration must be a protected canonical regular file')
  const config = configSchema.parse(JSON.parse(await readFile(configPath, 'utf8')))
  const paths = { ...config.paths, configuration: [...new Set([...config.paths.configuration, configPath])] }
  // Pin the exact approved design + maintainer approval record. A changed
  // persistent contract needs a new reviewed converter, not an override.
  const design = fileURLToPath(new URL('../../../../../docs/milestone-4-cutover-design.md', import.meta.url))
  if (await hashMaintenanceFile(design) !== '8a1f3bc15732c2b9d51e29795a7438a00022dd51876f1f436f994dca42c73414')
    throw new Error('Maintenance design does not match maintainer-approved revision')
  if (config.deployment.kind === 'compose') {
    if (config.deployment.namespace !== process.env.NT_MAINTENANCE_NAMESPACE || paths.data !== '/data' || paths.workspace !== '/cache' || paths.journalPath !== '/maintenance/journal.json' ||
      config.deployment.lifecycleLock !== '/run/noveltea/controller.lock') throw new Error('Compose cutover requires canonical deployment mounts')
  } else if (process.env.NT_INIT_MANAGED === '1' || paths.journalPath !== join(paths.data, 'migrations', 'journal.json')) throw new Error('Local cutover requires canonical journal path')
  mkdirSync(dirname(paths.journalPath), { recursive: true, mode: 0o750 })
  for (const dir of [paths.dataStage, paths.gitStage, paths.backup]) {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 })
  }
  validateBackupPaths(paths)
  const pg: PostgresMaintenanceOptions | null = config.database.backend === 'postgres' ? {
    sourceUrl: process.env[config.database.sourceUrlEnv] ?? '', adminUrl: process.env[config.database.adminUrlEnv] ?? '',
    storagePath: config.database.storagePath, grantController: config.database.grantController,
  } : null
  if (pg) sourceDatabase(pg)
  const locks = [join(dirname(paths.journalPath), 'admission.lock'),
    ...(config.deployment.kind === 'compose' ? [config.deployment.lifecycleLock] : [])]
  await withMaintenanceLocks(locks, async () => {
    if (config.deployment.kind === 'compose') assertComposeStopped(config.deployment.namespace)
    assertNoOpenFiles([paths.data, paths.workspace])
    if (pg) await withAdmin(pg, admin => assertNoSessions(admin, sourceDatabase(pg)))
    if (command === 'prepare') {
      if (prepareRetry) {
        const prior = await readMaintenanceJournal(paths.journalPath)
        if (prior.phase !== 'QUIESCING' || prior.generationId !== config.generationId || prior.backupRef || prior.backupSha256 ||
          Object.keys(prior.steps).length || [paths.dataStage, paths.gitStage].some(dir => readdirSync(dir).length))
          throw new Error('Maintenance prepare retry requires the same unactivated QUIESCING generation')
        if (prior.planSha256 && (!existsSync(paths.manifestPath) || await hashMaintenanceFile(paths.manifestPath) !== prior.planSha256))
          throw new Error('Maintenance previous plan evidence differs')
        if (readdirSync(paths.backup).length) {
          // Retain every partial backup; a fresh attempt gets an empty private directory.
          await durableMove(paths.backup, paths.backup + '.failed-' + randomUUID())
          mkdirSync(paths.backup, { mode: 0o700 })
        }
        if (pg) await withAdmin(pg, admin => allowConnections(admin, sourceDatabase(pg), true))
      } else {
        if (existsSync(paths.journalPath) || existsSync(paths.manifestPath) ||
          [paths.dataStage, paths.gitStage, paths.backup].some(dir => readdirSync(dir).length))
          throw new Error('Maintenance intent, plan, backup or stage already exists; preserve it and recover explicitly')
        await writeMaintenanceEvidence(paths.journalPath, { version: 1, generationId: config.generationId, manifestSha256: null,
          sourceSchemaHistory: [], sourceSchemaSha256: null, schemaVersion: cutoverSchemaVersion, planRef: null, planSha256: null,
          backupRef: null, backupSha256: null, phase: 'QUIESCING', steps: {} }, 0o640)
      }
      assertNoOpenFiles([paths.data, paths.workspace])
      const options = pg ? { backend: 'postgres' as const, connection: { connectionString: pg.sourceUrl } } :
        { backend: 'sqlite' as const, path: join(paths.data, 'studio.sqlite'), fileMustExist: true }
      const db = openSchemaConnection<any>(options)
      let manifest
      try {
        await assertDatabaseReady(db.db)
        const localSources = await db.db.selectFrom('stories').select('repoPath').where('sourceKind', '=', 'local').execute()
        assertNoOpenFiles(localSources.map(row => row.repoPath))
        manifest = await buildMaintenancePlan(db.db, paths, config.generationId, config.observedAt, config.decisions)
      } finally { await db.shared.close() }
      const journal = await readMaintenanceJournal(paths.journalPath)
      const digest = manifestDigest(manifest)
      if (journal.manifestSha256 && journal.manifestSha256 !== digest) throw new Error('Maintenance source plan changed before backup retry')
      let planSha256: string
      if (existsSync(paths.manifestPath)) {
        if (!prepareRetry || manifestDigest(JSON.parse(await readFile(paths.manifestPath, 'utf8'))) !== digest)
          throw new Error('Maintenance existing plan differs from source')
        planSha256 = await hashMaintenanceFile(paths.manifestPath)
      } else planSha256 = await writeMaintenanceEvidence(paths.manifestPath, manifest, 0o600)
      await writeMaintenanceEvidence(paths.journalPath, { ...journal, manifestSha256: digest, sourceSchemaHistory: manifest.catalog.sourceSchemaHistory,
        sourceSchemaSha256: manifest.catalog.sourceSchemaSha256, planRef: config.generationId, planSha256 }, 0o640, true)
      assertNoOpenFiles(await externalRootsForMaintenance(paths))
      if (pg) await capturePostgresBackup(paths, pg)
      else await captureSqliteBackup(paths)
      console.log('BACKED_UP. Review the protected manifest; approve exactly: ' + digest)
      return
    }
    const { journal, generation, manifest } = await readPreparedCutoverManifest(paths.manifestPath, paths.journalPath)
    if (generation.generationId !== config.generationId || journal.planRef !== config.generationId)
      throw new Error('Maintenance config generation differs')
    assertNoOpenFiles(await externalRootsForMaintenance(paths))
    if (command !== 'restore' && approval !== generation.manifestSha256) throw new Error('Explicit approved plan digest differs')
    if (command === 'stage') {
      if (retry === '--retry') {
        if (journal.phase !== 'BACKED_UP') throw new Error('Retry is only valid before activation')
        await verifyFileBackup(paths, true)
        const ownedGitNames = new Set(['local', ...((manifest.inventory as ReturnType<typeof import('./owned-storage').inventoryOwnedStorage>).groups.map(group => group.repositoryId))])
        for (const [dir, allowed] of [[paths.gitStage, ownedGitNames], [paths.dataStage, new Set(['studio.sqlite','checkpoints.sqlite','studio.sqlite-wal','studio.sqlite-shm','checkpoints.sqlite-wal','checkpoints.sqlite-shm','studio.sqlite-journal','checkpoints.sqlite-journal','stage-evidence.json','pi-sessions'])]] as const) {
          const entries = readdirSync(dir).filter(name => !name.startsWith('.failed-'))
          if (entries.some(name => !allowed.has(name))) throw new Error('Unclassified staging output; do not overwrite')
          if (!entries.length) continue
          const failed = join(dir, '.failed-' + randomUUID())
          mkdirSync(failed, { mode: 0o700 })
          for (const name of entries) await durableMove(join(dir, name), join(failed, name))
        }
      }
      if (pg) await stagePostgresCutover(paths, pg)
      else await stageBackedUpSqliteCutover(paths)
      console.log('STAGED. No runtime release performed.')
    } else if (command === 'activate') {
      if (pg) await activatePostgresCutover(paths, pg)
      else await activateSqliteCutover(paths)
      console.log('ACTIVATING: SQL, checkpoint and Git steps verified. Integrity/runtime release gates remain closed.')
    } else if (command === 'verify') {
      const digest = await verifyOfflineIntegrity(paths, pg)
      console.log('VERIFIED offline integrity: ' + digest + '. Runtime release remains blocked.')
    } else if (command === 'align-sparse') {
      if (journal.phase !== 'ACTIVATING' || !journal.steps.VERIFIED || journal.steps.SPARSE_ALIGNED) throw new Error('Maintenance sparse alignment requires verified offline integrity')
      // Verify the exact prior state again, before this distinct mutation.
      const integrity = await verifyOfflineIntegrity(paths, pg)
      const options = pg ? { backend: 'postgres' as const, connection: { connectionString: pg.sourceUrl } }
        : { backend: 'sqlite' as const, path: join(paths.data, 'studio.sqlite'), fileMustExist: true }
      const align = async () => {
        const connection = openSchemaConnection<StudioDb>(options)
        try { return await alignRetainedSparseWorktrees(connection.db, paths.workspace) }
        finally { await connection.shared.close() }
      }
      // Offline verification deliberately leaves the source database closed.
      // Reopen it only under the maintenance lock, and close it before
      // publishing alignment evidence even when alignment fails.
      const threads = pg ? await withAdmin(pg, async admin => {
        const database = sourceDatabase(pg)
        try {
          await allowConnections(admin, database, true)
          return await align()
        } finally { await allowConnections(admin, database, false) }
      }) : await align()
      const backup = await verifyFileBackup(paths, false)
      for (const root of [paths.workspace, ...backup.external.map(item => item.path)]) execFileSync('sync', ['-f', root])
      const storageSha256 = alignedStorageDigest(manifest.inventory as OwnedStorageInventory, backup.external)
      const digest = await writeMaintenanceEvidence(join(paths.dataStage, 'sparse-alignment.json'), { generation, integrity, threads, storageSha256 }, 0o600)
      const current = await readMaintenanceJournal(paths.journalPath)
      await writeMaintenanceEvidence(paths.journalPath, { ...current, steps: { ...current.steps, SPARSE_ALIGNED: digest } }, 0o640, true)
      console.log('SPARSE_ALIGNED: retained Thread worktrees verified. Runtime remains blocked.')
    } else if (command === 'release') {
      await releaseCutover(paths, pg)
      console.log('COMPLETE: verified generation released. Start the current services in dependency order.')
    } else {
      if (pg) await restorePostgresCutover(paths, pg)
      else await restoreSqliteCutover(paths)
      console.log('RESTORED_LEGACY. Original backup and failed attempt retained. Runtime remains stopped.')
    }
  })
}
try { await main() }
catch (error) {
  // Never emit SQL driver errors, child stderr, paths, config values or
  // authored content that might include credentials.
  const message = error instanceof Error ? error.message : ''
  const safe = /^(Maintenance |PostgreSQL (cutover|maintenance): |Git cutover: |Storage cutover: |Catalog cutover: |Checkpoint cutover: |Usage: |Noncanonical maintenance lock|Unsafe maintenance lock|Unable to verify open storage|Storage has open handles|Compose writers|Sandbox containers|Invalid encrypted Pi credential|Local cutover|Compose cutover|Explicit approved plan|Retry is only valid|Unclassified staging output)/
  console.error(safe.test(message) ? message : 'Maintenance operation failed; inspect protected evidence and logs under exclusive maintenance.')
  process.exitCode = 1
}
