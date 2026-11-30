import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { studioDataDir } from './options'

/** Only the intermediate 0003 runtime uses this guard. A cutover journal
 * (including COMPLETE or RESTORED_LEGACY) is not permission to run the old
 * binary. #54 replaces this guard with the current role-scoped generation gate. */
export async function assertLegacyRuntimeNotInMaintenance() {
  const path = process.env.NT_INIT_MANAGED === '1' ? '/maintenance/journal.json'
    : join(studioDataDir(), 'migrations', 'journal.json')
  try { await lstat(path) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error }
  throw new Error('Studio cutover journal exists; the pre-alignment runtime cannot start')
}
