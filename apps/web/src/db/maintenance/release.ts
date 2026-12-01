// Operator-authorized maintenance release, never imported by normal runtime.
// Caller holds admission/lifecycle locks and has confirmed writer quiescence.
import { readApprovedCutoverManifest, readMaintenanceJournal } from '../storage-generation'
import { type BackupPaths } from './backup'
import { verifyOfflineIntegrity } from './verify'
import { writeMaintenanceEvidence } from './evidence'
import { maintenanceBoundary } from './boundary'
import { allowConnections, sourceDatabase, withAdmin, type PostgresMaintenanceOptions } from './postgres-snapshot'

export async function releaseCutover(paths: BackupPaths, pg: PostgresMaintenanceOptions | null) {
  const { journal } = await readApprovedCutoverManifest(paths.manifestPath, paths.journalPath)
  if (journal.phase !== 'ACTIVATING' || !journal.steps.VERIFIED || !journal.steps.SPARSE_ALIGNED)
    throw new Error('Maintenance release requires verified integrity and sparse alignment')
  // A prior crash may have enabled connections without committing COMPLETE.
  // Re-fence the database before any verification that could itself fail.
  if (pg) await withAdmin(pg, admin => allowConnections(admin, sourceDatabase(pg), false))
  // Recheck the actual stores, backup, manifest and aligned Git bytes. For PG
  // this temporarily opens the database and leaves it disabled afterwards.
  await verifyOfflineIntegrity(paths, pg)
  const current = await readMaintenanceJournal(paths.journalPath)
  const complete = async () => {
    maintenanceBoundary('release:before-complete')
    await writeMaintenanceEvidence(paths.journalPath, { ...current, phase: 'COMPLETE' }, 0o640, true)
    maintenanceBoundary('release:after-complete')
  }
  if (!pg) return complete()
  await withAdmin(pg, async admin => {
    const database = sourceDatabase(pg)
    try {
      // While the journal remains ACTIVATING, opening connections cannot
      // admit Studio runtime. A killed process can retry this same release:
      // verification rechecks the unchanged target and closes connections.
      await allowConnections(admin, database, true)
      maintenanceBoundary('release:connections-enabled')
      await complete()
    } catch (error) {
      // If the atomic journal replacement occurred, do not disable an
      // already released database. Otherwise return to offline admission.
      if ((await readMaintenanceJournal(paths.journalPath)).phase !== 'COMPLETE')
        await allowConnections(admin, database, false)
      throw error
    }
  })
}
