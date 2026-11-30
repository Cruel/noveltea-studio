import { openSchemaConnection, type DatabaseOptions } from './kysely-connection'
import { readApprovedCutoverManifest } from './storage-generation'
import { migrateCutoverDatabase } from './migrations/cutover'
import { grantCutoverControllerCatalog } from './migrations/controller-grants'

/** Called under the trusted exclusive maintenance lifecycle lock by #52.
 * Deliberately NOT a normal init/runtime path; this only stages/activates SQL,
 * leaving checkpoint/Git receipt activation and release to the converter. */
export async function initializeCutoverSchema(options: DatabaseOptions, paths: {
  manifestPath: string; journalPath: string; grantController?: boolean
}) {
  const { manifest, generation } = await readApprovedCutoverManifest(paths.manifestPath, paths.journalPath)
  const connection = openSchemaConnection<any>(options.backend === 'sqlite' ? { ...options, fileMustExist: true } : options)
  try {
    await migrateCutoverDatabase(connection.db, options.backend, manifest, generation.manifestSha256)
    if (options.backend === 'postgres' && paths.grantController)
      await connection.db.transaction().execute(tx => grantCutoverControllerCatalog(tx))
    return generation
  } finally { await connection.shared.close() }
}
