import { maintenanceBoundary } from './boundary'
// Independent offline integrity gate; never starts runtime or releases a generation.
import { existsSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import Database from 'better-sqlite3'
import { manifestDigest, type CatalogPlan } from '../migrations/catalog-plan'
import { readApprovedCutoverManifest, assertMatchingGeneration, readGitGeneration } from '../storage-generation'
import { hashMaintenanceFile, writeMaintenanceEvidence } from './evidence'
import { verifyFileBackup, inventoryStore, type BackupPaths } from './backup'
import { fileManifest } from './git-storage'
import type { OwnedStorageInventory } from './owned-storage'
import type { StageEvidenceBase } from './activate'
import { verifyActivatedPostgres } from './postgres'
import { expectedPiLayout, verifyPiLayout } from './pi-layout'
import { preservationManifest, assertPreservedRows } from './preservation'
import type { PostgresMaintenanceOptions } from './postgres-snapshot'

function fail(reason: string): never { throw new Error('Maintenance integrity: ' + reason) }
async function sqlitePreservation(path: string, plan: CatalogPlan, source: boolean) {
  const db = new Database(path, { readonly: true, fileMustExist: true })
  try { return await preservationManifest(table => db.prepare('select * from "' + table + '"').all() as Record<string, unknown>[], plan, source) }
  finally { db.close() }
}
type Stage = StageEvidenceBase & { appSha256: string; checkpointSha256: string }

// Sparse alignment legitimately changes Git bytes after the offline integrity
// gate. Bind the entire aligned owned and external Git state to that gate.
export function alignedStorageDigest(inventory: OwnedStorageInventory, external: readonly { path: string }[]) {
  return manifestDigest({
    groups: inventory.groups.map(group => ({ target: group.target, digest: manifestDigest(fileManifest(group.target)) })),
    locals: inventory.locals.map(local => ({ target: local.target, digest: manifestDigest(fileManifest(local.target)) })),
    external: external.map(item => ({ path: item.path, digest: manifestDigest(fileManifest(item.path)) })),
  })
}

export async function verifyOfflineIntegrity(paths: BackupPaths, pg: PostgresMaintenanceOptions | null = null) {
  const { manifest, journal, generation } = await readApprovedCutoverManifest(paths.manifestPath, paths.journalPath)
  const { VERIFIED: _previous, SPARSE_ALIGNED: aligned, ...steps } = journal.steps
  if (journal.phase !== 'ACTIVATING' || !steps.SQL_ACTIVE || !steps.CHECKPOINT_ACTIVE || !steps.STORAGE_ACTIVE)
    fail('all activation steps must be recorded before verification')
  // Before alignment, invalidate the old verification before repeating it.
  // After alignment the journal remains non-COMPLETE and every release
  // attempt revalidates the original and aligned attestations.
  const pending = { ...journal, steps }
  if (_previous && !aligned) await writeMaintenanceEvidence(paths.journalPath, pending, 0o640, true)
  const digest = manifestDigest({ generation, stage: journal.stageSha256, backup: journal.backupSha256, steps })
  if (aligned && _previous !== digest) fail('sparse alignment lacks the original integrity attestation')
  const backup = await verifyFileBackup(paths, false)
  const evidencePath = join(paths.dataStage, 'stage-evidence.json')
  if (!journal.stageSha256 || await hashMaintenanceFile(evidencePath) !== journal.stageSha256) fail('stage evidence changed')
  const staged = JSON.parse(await readFile(evidencePath, 'utf8')) as Stage
  assertMatchingGeneration({ generationId: staged.generationId, manifestSha256: staged.manifestSha256, schemaVersion: staged.schemaVersion }, generation)
  if (staged.version !== 1 || staged.appSha256 !== steps.SQL_ACTIVE || staged.checkpointSha256 !== steps.CHECKPOINT_ACTIVE ||
    manifestDigest({ git: staged.git, locals: staged.locals }) !== staged.gitSha256) fail('stage and activation evidence differ')
  if (pg) await verifyActivatedPostgres(paths, pg, staged, manifest.catalog)
  else {
    if (backup.postgres) fail('database backend differs from backup')
    for (const [name, expected] of [['studio.sqlite', staged.appSha256], ['checkpoints.sqlite', staged.checkpointSha256]] as const) {
      const path = join(paths.data, name)
      if (['-wal', '-journal'].some(suffix => existsSync(path + suffix) && statSync(path + suffix).size > 0)) fail('unverified SQLite sidecar exists')
      if (await hashMaintenanceFile(path) !== expected) fail('activated SQLite database differs from verified stage')
      const db = new Database(path, { readonly: true, fileMustExist: true })
      try {
        if (db.pragma('integrity_check', { simple: true }) !== 'ok' || (db.pragma('foreign_key_check') as unknown[]).length)
          fail('SQLite integrity or foreign key check failed')
        const rows = db.prepare('select singleton, generation_id as generationId, manifest_sha256 as manifestSha256, schema_version as schemaVersion from studio_storage_generation').all() as ({ singleton: number } & typeof generation)[]
        if (rows.length !== 1 || rows[0]?.singleton !== 1) fail('invalid SQLite generation receipt')
        const { singleton: _, ...receipt } = rows[0]!
        assertMatchingGeneration(receipt, generation)
      } finally { db.close() }
    }
    assertPreservedRows(
      await sqlitePreservation(join(paths.backup, 'data', 'studio.sqlite'), manifest.catalog, true),
      await sqlitePreservation(join(paths.data, 'studio.sqlite'), manifest.catalog, false))
  }
  const inventory = manifest.inventory as OwnedStorageInventory
  if (staged.git.length !== inventory.groups.length || staged.locals.length !== inventory.locals.length) fail('activated Git inventory differs')
  const actual = staged.git.map((group, i) => {
    const source = inventory.groups[i]!
    if (group.target !== source.target || group.repositoryId !== source.repositoryId || group.ownerId !== source.ownerId) fail('Repository identity differs')
    return { repositoryId: group.repositoryId, digest: manifestDigest(fileManifest(group.target)) }
  })
  for (const [i, local] of staged.locals.entries()) {
    const source = inventory.locals[i]!
    if (local.target !== source.target || local.repositoryId !== source.repositoryId || local.admin !== source.admin ||
      await readFile(join(source.admin, 'gitdir'), 'utf8') !== (source.path === source.target ? source.gitdir : join(source.target, '.git') + '\n'))
      fail('local Thread administrative link differs')
    actual.push({ repositoryId: local.repositoryId, digest: manifestDigest(fileManifest(local.target)) })
  }
  if (aligned) {
    const path = join(paths.dataStage, 'sparse-alignment.json')
    if (await hashMaintenanceFile(path) !== aligned) fail('sparse alignment evidence changed')
    const evidence = JSON.parse(await readFile(path, 'utf8'))
    assertMatchingGeneration(evidence.generation, generation)
    if (evidence.integrity !== digest || evidence.storageSha256 !== alignedStorageDigest(inventory, backup.external))
      fail('aligned Git storage differs from verified alignment')
  } else {
    // External local repositories are not part of the owned storage digest.
    // Their sole allowed mutation is the explicitly planned admin back pointer.
    for (const item of backup.external) {
      const links = new Set(inventory.locals.filter(local => local.path !== local.target)
        .map(local => relative(item.path, join(local.admin, 'gitdir'))))
      const omitLinks = (entries: ReturnType<typeof fileManifest>) => entries.filter(entry => !links.has(entry.path))
      if (manifestDigest(omitLinks(fileManifest(item.path))) !==
        manifestDigest(omitLinks(fileManifest(join(paths.backup, 'external', item.name)))))
        fail('external Repository changed outside approved administrative links')
    }
    if (manifestDigest(actual) !== steps.STORAGE_ACTIVE) fail('activated Git bytes differ')
  }
  assertMatchingGeneration(await readGitGeneration(paths.workspace), generation)
  // Recompute the exact legacy filename-to-logical-ID mapping independently
  // from the protected original backup. All transcript bytes remain unchanged.
  const pi = expectedPiLayout(join(paths.backup, 'data'))
  if (pi !== (manifest.piLayoutSha256 ?? null) || pi !== staged.piSha256) fail('Pi layout differs from backed-up source mapping')
  if (pi) verifyPiLayout(paths.data, pi)
  // All other non-migrated data must remain identical.
  const unchanged = (entries: Awaited<ReturnType<typeof inventoryStore>>) =>
    entries.filter(e => !['studio.sqlite', 'checkpoints.sqlite', 'repos', 'worktrees', ...(pi ? ['pi-sessions'] : [])].includes(e.name))
  if (manifestDigest(unchanged(await inventoryStore(paths.data, true))) !== manifestDigest(unchanged(backup.copies.data)))
    fail('retained data files differ from backup')
  if (aligned) return digest // Never replace the original verified/aligned evidence.
  maintenanceBoundary('verify:before-receipt')
  await writeMaintenanceEvidence(paths.journalPath, { ...pending, steps: { ...steps, VERIFIED: digest } }, 0o640, true)
  return digest
}
