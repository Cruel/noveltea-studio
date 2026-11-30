import { maintenanceBoundary } from './boundary'
// Offline staging entry point. No service startup, live activation or release.
import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { execFileSync } from 'node:child_process'
import Database from 'better-sqlite3'
import { stagePiLayout } from './pi-layout'
import { retainedHistory } from './retained-history'
import { openSchemaConnection } from '../kysely-connection'
import { initializeCutoverSchema } from '../cutover-schema'
import { readApprovedCutoverManifest } from '../storage-generation'
import { manifestDigest } from '../migrations/catalog-plan'
import { convertSqliteCheckpoints } from './checkpoints'
import { stageOwnedStorage, stageLocalStorage, type OwnedStorageInventory } from './owned-storage'
import { backupSqliteFile, hashMaintenanceFile, writeMaintenanceEvidence } from './evidence'

export interface StagePaths {
  /** Immutable, quiesced source snapshots at their original canonical paths. */
  data: string
  workspace: string
  /** Nonexistent per-Repository children are staged here. */
  gitStage: string
  /** Private, empty directory for converted DB copies and evidence. */
  dataStage: string
  manifestPath: string
  journalPath: string
}
function disjointDirectories(paths: readonly string[]) {
  for (const [i, path] of paths.entries()) {
    if (realpathSync(path) !== path || !lstatSync(path).isDirectory() ||
      paths.some((other, j) => i !== j && (other === path || other.startsWith(path + '/')) &&
        !(i === 0 && j === 3 && other.startsWith(join(path, 'migrations') + '/')) &&
        !(i === 1 && j === 2 && dirname(other) === path && other.split('/').at(-1)!.startsWith('.cutover-'))))
      throw new Error('Maintenance staging requires separate canonical directories')
  }
}

/** The operator must already have verified the coordinated backup, disabled
 * writers and acquired the deployment lifecycle lock. This entry point works
 * on SQLite and owned Git storage only; it never writes either source store.
 * The source DB copies are intentionally made before applying #51. */
export async function stageApprovedSqliteCutover(paths: StagePaths) {
  disjointDirectories([paths.data, paths.workspace, paths.gitStage, paths.dataStage])
  const { manifest, generation, journal } = await readApprovedCutoverManifest(paths.manifestPath, paths.journalPath)
  if (journal.phase !== 'BACKED_UP') throw new Error('Cutover staging requires verified backup phase')
  const inventory = manifest.inventory as OwnedStorageInventory
  if (inventory?.version !== 1 || !Array.isArray(inventory.groups) || !Array.isArray(inventory.threadRoots) || !Array.isArray(inventory.locals))
    throw new Error('Cutover manifest lacks approved owned storage inventory')
  const app = join(paths.dataStage, 'studio.sqlite')
  const checkpoints = join(paths.dataStage, 'checkpoints.sqlite')
  const evidencePath = join(paths.dataStage, 'stage-evidence.json')
  if ([app, checkpoints, evidencePath].some(existsSync)) throw new Error('Staging directory already contains conversion outputs')
  const sourceAppSha256 = await backupSqliteFile(join(paths.data, 'studio.sqlite'), app)
  maintenanceBoundary('stage:database-copy')
  const sourceCheckpointSha256 = await backupSqliteFile(join(paths.data, 'checkpoints.sqlite'), checkpoints)
  const piSha256 = stagePiLayout(paths.data, paths.dataStage)
  if (piSha256 !== (manifest.piLayoutSha256 ?? null)) throw new Error('Maintenance Pi layout: differs from approved plan')
  const history = retainedHistory(manifest.catalog, piSha256 ? paths.dataStage : paths.data)
  const legacy = openSchemaConnection<any>({ backend: 'sqlite', path: app })
  try { await history.sql(legacy.db) } finally { await legacy.shared.close() }
  const git = stageOwnedStorage(manifest.catalog, { data: paths.data, workspace: paths.workspace, stage: paths.gitStage }, inventory)
  const locals = stageLocalStorage({ data: paths.data, workspace: paths.workspace, stage: paths.gitStage }, inventory)
  maintenanceBoundary('stage:git')
  await initializeCutoverSchema({ backend: 'sqlite', path: app }, paths)
  const saverDb = new Database(checkpoints, { fileMustExist: true })
  try {
    await convertSqliteCheckpoints(saverDb, inventory.threadRoots, generation, manifest.catalog.observedAt, history.observe)
    saverDb.pragma('wal_checkpoint(TRUNCATE)')
  } finally { saverDb.close() }
  // The evidence is private; only the non-COMPLETE journal is runtime-readable.
  // Activation must reverify these outputs and must not trust the phase alone.
  const evidence = {
    version: 1, ...generation, sourceAppSha256, sourceCheckpointSha256,
    appSha256: await hashMaintenanceFile(app), checkpointSha256: await hashMaintenanceFile(checkpoints),
    gitSha256: manifestDigest({ git, locals }), git, locals, piSha256,
  }
  for (const root of [paths.dataStage, paths.gitStage]) execFileSync('sync', ['-f', root])
  const stageSha256 = await writeMaintenanceEvidence(evidencePath, evidence, 0o600)
  maintenanceBoundary('stage:before-journal')
  await writeMaintenanceEvidence(paths.journalPath, { ...journal, stageSha256, phase: 'STAGED' }, 0o640, true)
  return evidence
}
