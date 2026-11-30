import { maintenanceBoundary } from './boundary'
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, statfsSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, normalize } from 'node:path'
import Database from 'better-sqlite3'
import { manifestDigest } from '../migrations/catalog-plan'
import { backupSqliteFile, hashMaintenanceFile, writeMaintenanceEvidence } from './evidence'
import { fileManifest } from './git-storage'
import type { StagePaths } from './stage'
import { readMaintenanceJournal, readPreparedCutoverManifest } from '../storage-generation'
import type { OwnedStorageInventory } from './owned-storage'

export interface BackupPaths extends StagePaths {
  backup: string
  /** Deployment config, secret/key files and image/version evidence supplied
   * by the operator; these are copied privately, not placed in the plan. */
  configuration: readonly string[]
}
type Entry = { name: string; kind: 'file' | 'directory'; digest: string }
const sqliteNames = ['studio.sqlite', 'checkpoints.sqlite'] as const
const isSidecar = (name: string) => sqliteNames.some(db => ['-wal', '-shm', '-journal'].some(s => name === db + s))
function fail(message: string): never { throw new Error('Maintenance backup: ' + message) }
export function canonicalDirectory(path: string) {
  if (!isAbsolute(path) || normalize(path) !== path || realpathSync(path) !== path || !lstatSync(path).isDirectory()) fail('noncanonical directory')
}
export function validateBackupPaths(paths: BackupPaths) {
  const dirs = [paths.data, paths.workspace, paths.backup, paths.gitStage, paths.dataStage]
  for (const dir of dirs) canonicalDirectory(dir)
  if (dirs.some((dir, i) => dirs.some((other, j) => i !== j && (dir === other || dir.startsWith(other + '/')) &&
    !(dir === paths.dataStage && other === paths.data && dir.startsWith(join(other, 'migrations') + '/')) &&
    !(dir === paths.gitStage && other === paths.workspace && dirname(dir) === other && dir.split('/').at(-1)!.startsWith('.cutover-')))))
    fail('overlapping storage and staging roots')
  for (const dir of [paths.backup, paths.gitStage, paths.dataStage]) if (lstatSync(dir).mode & 0o077) fail('backup and stage must be private')
  if (statSync(paths.data).dev !== statSync(paths.dataStage).dev || statSync(paths.workspace).dev !== statSync(paths.gitStage).dev)
    fail('activation requires same-filesystem staging')
  for (const path of [paths.manifestPath, paths.journalPath]) {
    if (!isAbsolute(path) || normalize(path) !== path || realpathSync(dirname(path)) !== dirname(path) ||
      dirs.some(dir => path.startsWith(dir + '/') && !(dir === paths.data && path.startsWith(join(dir, 'migrations') + '/'))))
      fail('journal and plan must be outside mutable store namespaces')
  }
  for (const path of paths.configuration) {
    if (!isAbsolute(path) || realpathSync(path) !== path || !lstatSync(path).isFile() || dirs.some(dir => path.startsWith(dir + '/')))
      fail('configuration must be a separate canonical regular file')
  }
}
export function workspaceExclusions(paths: BackupPaths) {
  return dirname(paths.gitStage) === paths.workspace ? [paths.gitStage.split('/').at(-1)!] : []
}
export function storeNames(root: string, data: boolean, excluded: readonly string[] = []) {
  return readdirSync(root).sort().filter(n => !excluded.includes(n) && (!data || (n !== 'migrations' && !isSidecar(n))))
}
export async function entry(root: string, name: string): Promise<Entry> {
  const path = join(root, name)
  const info = lstatSync(path)
  if (info.isDirectory()) return { name, kind: 'directory', digest: manifestDigest({ mode: info.mode, files: fileManifest(path) }) }
  if (info.isFile()) return { name, kind: 'file', digest: manifestDigest({ mode: info.mode, hash: await hashMaintenanceFile(path) }) }
  return fail('unsupported top-level storage entry')
}
export async function inventoryStore(root: string, data: boolean, excluded: readonly string[] = []) {
  return Promise.all(storeNames(root, data, excluded).map(name => entry(root, name)))
}
export function copyEntry(source: string, destination: string) {
  if (existsSync(destination)) fail('destination already exists')
  execFileSync('cp', ['-a', '--reflink=never', '--', source, destination], { stdio: 'ignore' })
}
function size(root: string): { bytes: bigint; inodes: bigint } {
  const stat = lstatSync(root, { bigint: true })
  const result = { bytes: stat.size > stat.blocks * 512n ? stat.size : stat.blocks * 512n, inodes: 1n }
  if (stat.isDirectory()) for (const name of readdirSync(root)) {
    const child = size(join(root, name)); result.bytes += child.bytes; result.inodes += child.inodes
  }
  return result
}
/** Full backup + full stage, WAL/DB temporary copy and 20% headroom.
 * Aggregate requirements per filesystem, not per directory. */
export function assertCapacity(paths: BackupPaths, external: readonly string[] = []) {
  const data = size(paths.data), git = size(paths.workspace)
  const config = [...paths.configuration, ...external].map(size).reduce((a, b) => ({ bytes: a.bytes + b.bytes, inodes: a.inodes + b.inodes }), { bytes: 0n, inodes: 0n })
  const requirements = new Map<number, { path: string; bytes: bigint; inodes: bigint }>()
  function add(path: string, bytes: bigint, inodes: bigint) {
    const dev = statSync(path).dev
    const old = requirements.get(dev) ?? { path, bytes: 0n, inodes: 0n }
    old.bytes += bytes; old.inodes += inodes; requirements.set(dev, old)
  }
  add(paths.backup, data.bytes + git.bytes + config.bytes, data.inodes + git.inodes + config.inodes)
  add(paths.dataStage, data.bytes * 3n, data.inodes * 3n)
  add(paths.gitStage, git.bytes * 2n, git.inodes * 2n)
  for (const { path, bytes, inodes } of requirements.values()) {
    const free = statfsSync(path, { bigint: true })
    if (free.bavail * free.bsize < (bytes * 6n / 5n) + 16n * 1024n * 1024n || free.ffree < inodes * 6n / 5n + 64n)
      fail('insufficient disk capacity or inodes')
  }
}
async function approvedExternalRoots(paths: BackupPaths) {
  const { manifest } = await readPreparedCutoverManifest(paths.manifestPath, paths.journalPath)
  const inventory = manifest.inventory as OwnedStorageInventory
  if (!Array.isArray(inventory.localRepositories) || !Array.isArray(inventory.locals)) fail('missing external Repository inventory')
  const candidates = [...new Set(inventory.localRepositories.flatMap(repo => [repo.repo, repo.common]))].sort()
  const roots = candidates.filter(path => !candidates.some(other => other !== path && path.startsWith(other + '/')))
  for (const root of roots) {
    canonicalDirectory(root)
    if ([paths.data, paths.workspace, paths.backup, paths.dataStage, paths.gitStage].some(path => root === path || root.startsWith(path + '/') || path.startsWith(root + '/')))
      fail('external Repository overlaps maintenance storage')
  }
  return roots
}
export async function externalRootsForMaintenance(paths: BackupPaths) {
  return approvedExternalRoots(paths)
}
/** Caller holds exclusive deployment lock and has stopped every writer. */
export interface PostgresBackupReceipt {
  database: string
  backupDatabase: string
  sourceSha256: string
  owner: string
  databaseAcl: string | null
  settings: { role: string | null; setting: string }[]
  grants: { grantee: string | null; grantor: string; privilege: string; grantable: boolean }[]
  connectionLimit: number
}
export async function captureFileBackup(paths: BackupPaths, postgres: PostgresBackupReceipt | null) {
  validateBackupPaths(paths)
  const externalRoots = await approvedExternalRoots(paths)
  assertCapacity(paths, externalRoots)
  const journal = await readMaintenanceJournal(paths.journalPath)
  if (journal.phase !== 'QUIESCING' || readdirSync(paths.backup).length) fail('backup requires QUIESCING and an empty private directory')
  if (!postgres) for (const name of sqliteNames) {
    const path = join(paths.data, name)
    const db = new Database(path, { fileMustExist: true, timeout: 0 })
    try {
      const status = db.pragma('wal_checkpoint(TRUNCATE)') as { busy: number }[]
      if (status[0]?.busy !== 0) fail('SQLite writer is still active')
    } finally { db.close() }
  }
  if (readdirSync(paths.data).some(isSidecar) || (postgres && sqliteNames.some(name => existsSync(join(paths.data, name))))) fail('ambiguous SQLite files or sidecars remain after quiescence')
  const source = { data: await inventoryStore(paths.data, true), workspace: await inventoryStore(paths.workspace, false, workspaceExclusions(paths)) }
  for (const [kind, root, entries] of [['data', paths.data, source.data], ['workspace', paths.workspace, source.workspace]] as const) {
    const dest = join(paths.backup, kind)
    mkdirSync(dest, { mode: 0o700 })
    for (const item of entries) {
      if (kind === 'data' && sqliteNames.some(name => name === item.name))
        await backupSqliteFile(join(root, item.name), join(dest, item.name))
      else copyEntry(join(root, item.name), join(dest, item.name))
      maintenanceBoundary('backup:entry')
    }
  }
  const external = []
  const externalDir = join(paths.backup, 'external')
  mkdirSync(externalDir, { mode: 0o700 })
  for (const [i, path] of externalRoots.entries()) {
    const name = String(i)
    const from = await entry(dirname(path), path.split('/').at(-1)!)
    copyEntry(path, join(externalDir, name))
    const copied = await entry(externalDir, name)
    if (from.digest !== copied.digest) fail('external Repository backup differs')
    external.push({ path, name, digest: from.digest })
  }
  const configuration = join(paths.backup, 'configuration')
  mkdirSync(configuration, { mode: 0o700 })
  const configs = []
  for (const [i, path] of paths.configuration.entries()) {
    const name = String(i)
    copyEntry(path, join(configuration, name))
    const hash = await hashMaintenanceFile(path)
    if (hash !== await hashMaintenanceFile(join(configuration, name))) fail('configuration copy differs')
    configs.push({ path, name, hash })
  }
  const copies = { data: await inventoryStore(join(paths.backup, 'data'), true), workspace: await inventoryStore(join(paths.backup, 'workspace'), false) }
  if (manifestDigest(source.workspace) !== manifestDigest(copies.workspace) ||
    manifestDigest(source.data.filter(e => !sqliteNames.some(n => n === e.name))) !== manifestDigest(copies.data.filter(e => !sqliteNames.some(n => n === e.name))) ||
    manifestDigest(source) !== manifestDigest({ data: await inventoryStore(paths.data, true), workspace: await inventoryStore(paths.workspace, false, workspaceExclusions(paths)) }))
    fail('backup or source changed during capture')
  const evidence = { version: 1, generationId: journal.generationId, postgres, roots: { data: paths.data, workspace: paths.workspace }, source, copies, configs, external }
  // Sync all regular files and directories before publishing the backup hash.
  execFileSync('sync', ['-f', paths.backup])
  const backupSha256 = await writeMaintenanceEvidence(join(paths.backup, 'backup-evidence.json'), evidence, 0o600)
  maintenanceBoundary('backup:before-journal')
  await writeMaintenanceEvidence(paths.journalPath, { ...journal, backupRef: journal.generationId, backupSha256, phase: 'BACKED_UP' }, 0o640, true)
  return evidence
}
export const captureSqliteBackup = (paths: BackupPaths) => captureFileBackup(paths, null)
export type BackupEvidence = Awaited<ReturnType<typeof captureFileBackup>>

export async function verifyFileBackup(paths: BackupPaths, requireUnchangedSource: boolean): Promise<BackupEvidence> {
  validateBackupPaths(paths)
  const journal = await readMaintenanceJournal(paths.journalPath)
  const path = join(paths.backup, 'backup-evidence.json')
  if (journal.backupRef !== journal.generationId || await hashMaintenanceFile(path) !== journal.backupSha256) fail('backup hash differs from journal')
  const { readFile } = await import('node:fs/promises')
  const evidence = JSON.parse(await readFile(path, 'utf8')) as BackupEvidence
  if (evidence.version !== 1 || evidence.generationId !== journal.generationId ||
    manifestDigest(evidence.copies) !== manifestDigest({ data: await inventoryStore(join(paths.backup, 'data'), true), workspace: await inventoryStore(join(paths.backup, 'workspace'), false) }))
    fail('backup content differs')
  if (evidence.roots.data !== paths.data || evidence.roots.workspace !== paths.workspace ||
    manifestDigest(evidence.external.map(e => e.path)) !== manifestDigest(await approvedExternalRoots(paths)) ||
    manifestDigest(evidence.configs.map(c => c.path)) !== manifestDigest(paths.configuration)) fail('backup source identity differs')
  for (const item of evidence.external) {
    if ((await entry(join(paths.backup, 'external'), item.name)).digest !== item.digest) fail('external Repository backup content differs')
    if (requireUnchangedSource && (await entry(dirname(item.path), item.path.split('/').at(-1)!)).digest !== item.digest)
      fail('external Repository changed after backup')
  }
  for (const config of evidence.configs) {
    if (await hashMaintenanceFile(join(paths.backup, 'configuration', config.name)) !== config.hash ||
      await hashMaintenanceFile(config.path) !== config.hash) fail('deployment configuration changed; restore explicitly')
  }
  if (requireUnchangedSource && (readdirSync(paths.data).some(isSidecar) ||
    manifestDigest(evidence.source) !== manifestDigest({ data: await inventoryStore(paths.data, true), workspace: await inventoryStore(paths.workspace, false, workspaceExclusions(paths)) })))
    fail('source changed after backup')
  return evidence
}

export async function verifySqliteBackup(paths: BackupPaths, requireUnchangedSource: boolean) {
  const evidence = await verifyFileBackup(paths, requireUnchangedSource)
  if (evidence.postgres !== null) fail('backup is not SQLite')
  return evidence
}
