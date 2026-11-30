import { sql } from 'kysely'
import { assertLegacyRuntimeNotInMaintenance } from './legacy-runtime-guard'
import { openMigratedDatabase, openRuntimeDatabase } from './migrations'
import { databaseOptions, studioDataDir } from './options'
import { initializeCheckpointer, assertCheckpointerReady } from '../lib/checkpointer.server'

export async function initializeSchema(mode: 'verify' | 'migrate') {
  await assertLegacyRuntimeNotInMaintenance()
  const options = databaseOptions()
  const connection = mode === 'verify' ? await openRuntimeDatabase(options, true) : await openMigratedDatabase(options)
  try {
    if (mode === 'migrate') {
      if (options.backend === 'postgres' && process.env.NT_COMPOSE_CONTROLLER_GRANT === '1') {
        await sql`grant usage on schema public to studio_controller`.execute(connection.db)
        await sql`grant select on public.threads, public.stories to studio_controller`.execute(connection.db)
      }
      await initializeCheckpointer(options, studioDataDir())
    }
    await assertCheckpointerReady(options, studioDataDir())
  } finally { await connection.shared.close() }
}
