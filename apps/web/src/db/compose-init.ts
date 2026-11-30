import { openRuntimeDatabase } from './migrations'
import { databaseOptions, studioDataDir, studioWorkspaceDir } from './options'
import { maintenanceJournalPath } from './storage-generation'
import { initializeFreshGeneration, journalExists } from './fresh-generation'
import { assertLocalStorageReady } from './storage-readiness'

export async function initializeSchema(mode: 'verify' | 'migrate') {
  const options = databaseOptions()
  const journal = maintenanceJournalPath()
  const data = studioDataDir(), workspace = studioWorkspaceDir()
  if (mode === 'migrate' && !await journalExists(journal))
    await initializeFreshGeneration(options, data, workspace, journal, process.env.NT_COMPOSE_CONTROLLER_GRANT === '1')
  const connection = await openRuntimeDatabase(options, true)
  try { await assertLocalStorageReady(connection.db, journal, workspace, options, data) }
  finally { await connection.shared.close() }
}
