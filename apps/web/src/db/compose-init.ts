import { sql } from 'kysely'
import { openMigratedDatabase, openRuntimeDatabase } from './migrations'
import { databaseOptions, studioDataDir } from './options'
import { initializeCheckpointer, assertCheckpointerReady } from '../lib/checkpointer.server'

export async function initializeSchema(verifyOnly: boolean) {
  const options = databaseOptions()
  const connection = verifyOnly ? await openRuntimeDatabase(options, true) : await openMigratedDatabase(options)
  try {
    if (!verifyOnly) {
      if (options.backend === 'postgres' && process.env.NT_COMPOSE_CONTROLLER_GRANT === '1') {
        await sql`grant usage on schema public to studio_controller`.execute(connection.db)
        await sql`grant select on public.threads, public.stories to studio_controller`.execute(connection.db)
      }
      await initializeCheckpointer(options, studioDataDir())
    }
    await assertCheckpointerReady(options, studioDataDir())
  } finally { await connection.shared.close() }
}
