import { definePlugin } from 'nitro'
import { readStudioGitIdentity } from '@noveltea/engine'
import { loadStudioEnv } from '../src/db/options'
import { readAuthConfig } from '../src/lib/auth-config'
import { studioServices } from '../src/lib/studio.server'

// Nitro registers the listener before its async plugins have completed.
// Validate configuration synchronously at module load, not in a request or
// an async readiness hook. Direct node invocation also defaults to loopback.
loadStudioEnv()
if (!process.env.NITRO_HOST && !process.env.HOST) process.env.HOST = '127.0.0.1'
readAuthConfig()
readStudioGitIdentity()

export default definePlugin(async () => {
  await studioServices()
})
