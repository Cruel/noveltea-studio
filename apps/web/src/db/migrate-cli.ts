import { openMigratedDatabase } from './migrations'
import { databaseOptions } from './options'

const connection = await openMigratedDatabase(databaseOptions())
await connection.shared.close()
console.log('Studio migrations current.')
