import { openMigratedDatabase } from './migrations'
import { assertLegacyRuntimeNotInMaintenance } from './legacy-runtime-guard'
import { databaseOptions } from './options'

await assertLegacyRuntimeNotInMaintenance()
const connection = await openMigratedDatabase(databaseOptions())
await connection.shared.close()
console.log('Studio migrations current.')
