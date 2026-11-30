import { maintenanceBoundary } from './boundary'
import { existsSync, mkdirSync, readdirSync, realpathSync, renameSync, lstatSync, unlinkSync } from 'node:fs'
import { open, readFile } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readApprovedCutoverManifest, readMaintenanceJournal, assertMatchingGeneration, readGitGeneration } from '../storage-generation'
import { manifestDigest } from '../migrations/catalog-plan'
import { assertAppGeneration } from '../migrations/cutover'
import { openSchemaConnection } from '../kysely-connection'
import { assertCheckpointGeneration } from '../storage-readiness'
import { hashMaintenanceFile, writeMaintenanceEvidence } from './evidence'
import { activateRepositoryLinks, activateLocalWorktree, inventoryLocalWorktree, replaceLocalGitdir, fileManifest } from './git-storage'
import { type OwnedStorageInventory } from './owned-storage'
import { expectedPiLayout, verifyPiLayout } from './pi-layout'
import { stageApprovedSqliteCutover } from './stage'
import { type BackupPaths, copyEntry, inventoryStore, storeNames, verifySqliteBackup, verifyFileBackup, validateBackupPaths, workspaceExclusions } from './backup'

type StageEvidence = Awaited<ReturnType<typeof stageApprovedSqliteCutover>>
function fail(message: string): never { throw new Error('Maintenance activation: ' + message) }
async function syncDirectory(path: string) {
  const handle = await open(path, 'r')
  try { await handle.sync() } finally { await handle.close() }
}
export async function durableMove(source: string, destination: string) {
  if (existsSync(destination) || realpathSync(dirname(source)) !== dirname(source) ||
    realpathSync(dirname(destination)) !== dirname(destination)) fail('unsafe or occupied relocation destination')
  renameSync(source, destination)
  await syncDirectory(dirname(source))
  if (dirname(destination) !== dirname(source)) await syncDirectory(dirname(destination))
}
export async function stageBackedUpSqliteCutover(paths: BackupPaths) {
  await verifySqliteBackup(paths, true)
  const stage = await stageApprovedSqliteCutover(paths)
  await verifySqliteBackup(paths, true)
  return stage
}

export type StageEvidenceBase = Pick<StageEvidence, 'version' | 'generationId' | 'manifestSha256' | 'schemaVersion' | 'gitSha256' | 'git' | 'locals' | 'piSha256'>
export async function readStageEvidence<T extends StageEvidenceBase>(paths: BackupPaths) {
  const { journal, manifest, generation } = await readApprovedCutoverManifest(paths.manifestPath, paths.journalPath)
  const evidencePath = join(paths.dataStage, 'stage-evidence.json')
  if (!journal.stageSha256 || await hashMaintenanceFile(evidencePath) !== journal.stageSha256) fail('stage evidence hash differs')
  const staged = JSON.parse(await readFile(evidencePath, 'utf8')) as T
  assertMatchingGeneration({ generationId: staged.generationId, manifestSha256: staged.manifestSha256, schemaVersion: staged.schemaVersion }, generation)
  const inventory = manifest.inventory as OwnedStorageInventory
  if (staged.version !== 1 || manifestDigest({ git: staged.git, locals: staged.locals }) !== staged.gitSha256 ||
    staged.git.length !== inventory.groups.length || staged.locals.length !== inventory.locals.length) fail('stage inventory differs')
  if (staged.piSha256 !== (manifest.piLayoutSha256 ?? null) || staged.piSha256 !== expectedPiLayout(paths.data)) fail('Pi layout stage mapping differs')
  if (staged.piSha256) verifyPiLayout(paths.dataStage, staged.piSha256)
  for (const [i, group] of staged.git.entries()) {
    const expected = inventory.groups[i]!
    if (group.stage !== join(paths.gitStage, expected.repositoryId) || group.target !== expected.target ||
      group.repositoryId !== expected.repositoryId || group.ownerId !== expected.ownerId ||
      manifestDigest(fileManifest(group.stage)) !== group.stageSha256 || existsSync(group.target))
      fail('staged Git bytes, identity or destination differ')
  }
  for (const [i, local] of staged.locals.entries()) {
    const source = inventory.locals[i]!
    if (manifestDigest(inventoryLocalWorktree(source)) !== manifestDigest(source) ||
      local.path !== source.path || local.target !== source.target ||
      (local.stage !== null && (local.stage !== join(paths.gitStage, 'local', source.ownerId, source.threadId) ||
        manifestDigest(fileManifest(local.stage)) !== local.stageSha256 || existsSync(local.target)))) fail('staged local Thread differs')
  }
  return { journal, manifest, generation, staged, inventory }
}
export async function verifyStage(paths: BackupPaths) {
  const result = await readStageEvidence<StageEvidence>(paths)
  const { staged } = result
  for (const [name, digest] of [['studio.sqlite', staged.appSha256], ['checkpoints.sqlite', staged.checkpointSha256]] as const) {
    if (await hashMaintenanceFile(join(paths.dataStage, name)) !== digest ||
      ['-wal', '-shm', '-journal'].some(s => existsSync(join(paths.dataStage, name + s)))) fail('staged database bytes differ')
  }
  return result
}

async function verifyActivatedSqlite(paths: BackupPaths, generation: StageEvidence) {
  const options = { backend: 'sqlite' as const, path: join(paths.data, 'studio.sqlite'), fileMustExist: true }
  const connection = openSchemaConnection<any>(options)
  const expected = { generationId: generation.generationId, manifestSha256: generation.manifestSha256, schemaVersion: generation.schemaVersion }
  try { await assertAppGeneration(connection.db, expected) }
  finally { await connection.shared.close() }
  await assertCheckpointGeneration(options, paths.data, expected)
  assertMatchingGeneration(await readGitGeneration(paths.workspace), expected)
}

type ActivationStep = 'SQL_ACTIVE' | 'CHECKPOINT_ACTIVE' | 'STORAGE_ACTIVE'
/** Any interruption after ACTIVATING requires explicit coordinated restore.
 * #53 independently certifies the resulting data; never set COMPLETE here. */
export async function activateSqliteCutover(paths: BackupPaths, afterStep?: (step: ActivationStep) => void) {
  await verifySqliteBackup(paths, true)
  const { journal, generation, staged, inventory } = await verifyStage(paths)
  if (journal.phase !== 'STAGED') fail('activation requires STAGED')
  let current = { ...journal, phase: 'ACTIVATING' as const, steps: {} }
  const persist = async () => { await writeMaintenanceEvidence(paths.journalPath, current, 0o640, true) }
  const record = async (step: ActivationStep, digest: string) => {
    current = { ...current, steps: { ...current.steps, [step]: digest } }
    await persist()
    afterStep?.(step)
  }
  const dataRollback = join(paths.dataStage, 'rollback')
  const gitRollback = join(paths.gitStage, 'rollback')
  for (const path of [dataRollback, gitRollback]) mkdirSync(path, { mode: 0o700 })
  await persist()
  maintenanceBoundary('activate:before-sql')
  for (const [name, step, digest] of [['studio.sqlite', 'SQL_ACTIVE', staged.appSha256],
    ['checkpoints.sqlite', 'CHECKPOINT_ACTIVE', staged.checkpointSha256]] as const) {
    await durableMove(join(paths.data, name), join(dataRollback, name))
    maintenanceBoundary('activate:remove-' + name)
    await durableMove(join(paths.dataStage, name), join(paths.data, name))
    if (await hashMaintenanceFile(join(paths.data, name)) !== digest) fail('activated database bytes differ')
    await record(step, digest)
  }
  const actual = await activateGitStorage(paths, staged, inventory, generation, dataRollback, gitRollback)
  await record('STORAGE_ACTIVE', manifestDigest(actual))
  await verifyActivatedSqlite(paths, staged)
  return { generation, repositories: actual }
}

export async function activateGitStorage(paths: BackupPaths, staged: StageEvidenceBase, inventory: OwnedStorageInventory,
  generation: Pick<StageEvidence, 'generationId' | 'manifestSha256' | 'schemaVersion'>, dataRollback: string, gitRollback: string) {
  for (const [root, rollback, names] of [[paths.data, dataRollback, ['repos', 'worktrees']],
    [paths.workspace, gitRollback, ['managed', 'remotes']] ] as const) {
    for (const name of names) if (existsSync(join(root, name))) {
      await durableMove(join(root, name), join(rollback, name))
      maintenanceBoundary('activate:namespace')
    }
  }
  if (staged.piSha256) {
    await durableMove(join(paths.data, 'pi-sessions'), join(dataRollback, 'pi-sessions'))
    maintenanceBoundary('activate:remove-pi-sessions')
    await durableMove(join(paths.dataStage, 'pi-sessions'), join(paths.data, 'pi-sessions'))
    verifyPiLayout(paths.data, staged.piSha256)
  }
  const actual = []
  for (const [i, group] of staged.git.entries()) {
    mkdirSync(dirname(group.target), { recursive: true, mode: 0o700 })
    await durableMove(group.stage, group.target)
    maintenanceBoundary('activate:repository-move')
    const digest = activateRepositoryLinks(group.target, inventory.groups[i]!.inventory, group.objects)
    actual.push({ repositoryId: group.repositoryId, digest })
  }
  for (const local of staged.locals) {
    if (local.stage !== null) {
      mkdirSync(dirname(local.target), { recursive: true, mode: 0o700 })
      await durableMove(local.stage, local.target)
    }
    const digest = activateLocalWorktree(local)
    maintenanceBoundary('activate:external-link')
    actual.push({ repositoryId: local.repositoryId, digest })
    execFileSync('sync', ['-f', local.common])
  }
  execFileSync('sync', ['-f', paths.workspace])
  execFileSync('sync', ['-f', paths.data])
  maintenanceBoundary('activate:before-git-receipt')
  await writeMaintenanceEvidence(join(paths.workspace, 'storage-generation.json'), { version: 1, ...generation }, 0o640)
  return actual
}

/** Restore all stores from the verified backup. Retain partial activation
 * and earlier attempts, and never overwrite an occupied destination. */
export async function restoreFileStores(paths: BackupPaths) {
  validateBackupPaths(paths)
  const journal = await readMaintenanceJournal(paths.journalPath)
  if (!['BACKED_UP', 'STAGED', 'ACTIVATING'].includes(journal.phase)) fail('restoration requires an unreleased cutover')
  const evidence = await verifyFileBackup(paths, false)
  const { manifest } = await readApprovedCutoverManifest(paths.manifestPath, paths.journalPath)
  const inventory = manifest.inventory as OwnedStorageInventory
  const locals = inventory.locals.filter(source => source.path !== source.target)
  // External repositories belong to users. Only exact planned admin links
  // may change; compare every other byte against the verified backup.
  for (const item of evidence.external) {
    const ignored = new Set(locals.flatMap(local => [join(local.admin, 'gitdir'), join(local.admin, '.noveltea-cutover-gitdir')])
      .filter(path => path.startsWith(item.path + '/')).map(path => relative(item.path, path)))
    const before = fileManifest(join(paths.backup, 'external', item.name)).filter(entry => !ignored.has(entry.path))
    const current = fileManifest(item.path).filter(entry => !ignored.has(entry.path))
    if (manifestDigest(before) !== manifestDigest(current)) fail('external Repository changed outside planned admin links')
  }
  for (const local of locals) {
    const path = join(local.admin, 'gitdir')
    const current = await readFile(path, 'utf8')
    if (![local.gitdir, join(local.target, '.git') + '\n'].includes(current)) fail('external worktree link is ambiguous')
    const temp = join(local.admin, '.noveltea-cutover-gitdir')
    if (existsSync(temp)) {
      if (!lstatSync(temp).isFile()) fail('unexpected external link temporary file')
      copyEntry(temp, join(paths.backup, 'interrupted-link-' + randomUUID()))
      execFileSync('sync', ['-f', paths.backup])
      unlinkSync(temp)
      await syncDirectory(local.admin)
    }
    if (current !== local.gitdir) replaceLocalGitdir(local, local.gitdir)
  }
  const attempt = 'restore-' + randomUUID()
  const stores = [[paths.data, paths.dataStage, 'data', true],
    [paths.workspace, paths.gitStage, 'workspace', false]] as const
  for (const [, stage, name, data] of stores) {
    const target = join(stage, attempt)
    mkdirSync(target, { mode: 0o700 })
    const copy = join(target, 'copy')
    mkdirSync(copy, { mode: 0o700 }); mkdirSync(join(target, 'previous'), { mode: 0o700 })
    for (const item of evidence.copies[name]) copyEntry(join(paths.backup, name, item.name), join(copy, item.name))
    if (manifestDigest(await inventoryStore(copy, data)) !== manifestDigest(evidence.copies[name])) fail('restore staging differs from backup')
    execFileSync('sync', ['-f', copy])
  }
  for (const [root, stage, name, data] of stores) {
    const target = join(stage, attempt)
    const copy = join(target, 'copy')
    for (const entry of readdirSync(root).sort()) {
      if ((data && entry === 'migrations') || (!data && workspaceExclusions(paths).includes(entry))) continue
      await durableMove(join(root, entry), join(target, 'previous', entry))
      maintenanceBoundary('restore:remove-entry')
    }
    for (const entry of storeNames(copy, data)) {
      await durableMove(join(copy, entry), join(root, entry))
      maintenanceBoundary('restore:install-entry')
    }
    if (manifestDigest(await inventoryStore(root, data, data ? [] : workspaceExclusions(paths))) !== manifestDigest(evidence.copies[name])) fail('restored store differs from backup')
    execFileSync('sync', ['-f', root])
  }
  for (const local of inventory.locals) if (manifestDigest(inventoryLocalWorktree(local)) !== manifestDigest(local))
    fail('restored external worktree differs')
  return journal
}
export async function restoreSqliteCutover(paths: BackupPaths) {
  await verifySqliteBackup(paths, false)
  const journal = await restoreFileStores(paths)
  maintenanceBoundary('restore:before-journal')
  await writeMaintenanceEvidence(paths.journalPath, { ...journal, phase: 'RESTORED_LEGACY', steps: {} }, 0o640, true)
}
