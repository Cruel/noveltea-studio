import { openRuntimeDatabase } from './migrations'
import { databaseOptions, studioDataDir, studioWorkspaceDir } from './options'
import { maintenanceJournalPath } from './storage-generation'
import { assertLocalStorageReady, assertWebStorageReady } from './storage-readiness'
import { AgentRpcClient } from '../lib/remote-turn-service.server'
import { readAgentRpcConfig } from '../lib/auth-config'
import { readAuthConfig } from '../lib/auth-config'

const options = databaseOptions()
readAuthConfig()
const connection = await openRuntimeDatabase(options)
try {
  if (process.env.NT_AGENT_RPC_URL) await assertWebStorageReady(connection.db, maintenanceJournalPath(), () => new AgentRpcClient(readAgentRpcConfig()).generation())
  else await assertLocalStorageReady(connection.db, maintenanceJournalPath(), studioWorkspaceDir(), options, studioDataDir())
}
finally { await connection.shared.close() }
