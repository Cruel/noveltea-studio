import { openRuntimeDatabase } from './migrations'
import { databaseOptions, studioDataDir } from './options'
import { assertCheckpointerReady } from '../lib/checkpointer.server'
import { readAuthConfig } from '../lib/auth-config'

const options = databaseOptions()
readAuthConfig()
const connection = await openRuntimeDatabase(options)
try { await assertCheckpointerReady(options, studioDataDir()) }
finally { await connection.shared.close() }
