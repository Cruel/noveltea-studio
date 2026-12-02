import { openRuntimeDatabase } from '../db/migrations'
import { maintenanceJournalPath } from '../db/storage-generation'
import { assertLocalStorageReady, assertWebStorageReady } from '../db/storage-readiness'
import { databaseOptions, studioDataDir, studioWorkspaceDir } from '../db/options'
import { StudioStore } from '../db/studio-store'
import { getRequest } from '@tanstack/react-start/server'
import { readAuthConfig, readAgentRpcConfig } from './auth-config'
import { createStudioAuth } from './auth.server'
import { createGitAuthorization, permitsLoginRemoval } from './git-authorization.server'
import { LoginAuthority } from './login-authority.server'
import { requireUser } from './session.server'
import { SettingsService } from './settings.server'
import { createGitHosting } from './git-hosting.server'
import { AgentRpcClient, remoteWorkerClients } from './remote-turn-service.server'
import { threadEventResponse } from './turn-http.server'
import type { StoryGraphRequest } from './story-inspector'

async function initializeStudio() {
  const options = databaseOptions()
  const config = readAuthConfig()
  const connection = await openRuntimeDatabase(options)
  try {
    const store = new StudioStore(connection.shared)
    const authority = config.mode === 'oauth' ? new LoginAuthority(options) : undefined
    const auth = config.mode === 'oauth' ? createStudioAuth(connection.db, config, permitsLoginRemoval) : undefined
    const gitAuthorization = config.mode === 'oauth' && auth && authority
      ? createGitAuthorization(connection.shared, config, auth, authority) : undefined
    const hosting = createGitHosting(config, store, gitAuthorization?.connections)
    if (process.env.NT_AGENT_RPC_URL) {
      const rpc = new AgentRpcClient(readAgentRpcConfig())
      const verify = () => assertWebStorageReady(connection.db, maintenanceJournalPath(), () => rpc.generation())
      await verify()
      const remote = remoteWorkerClients(rpc, store, hosting)
      const settings = new SettingsService(store, remote.catalog)
      return { store, config, auth, hosting, settings, verify, gitAuthorization, ...remote,
        eventResponse: remote.turns.eventResponse.bind(remote.turns) }
    }
    const verify = () => assertLocalStorageReady(connection.db, maintenanceJournalPath(), studioWorkspaceDir(), options, studioDataDir())
    await verify()
    const { createEmbeddedServices } = await import('./worker-services.server')
    const embedded = await createEmbeddedServices(connection, options, config.mode, hosting)
    if (config.mode === 'local') {
      const user = await requireUser(store)
      await embedded.settings.get(user.id)
    }
    return { config, auth, hosting, verify, gitAuthorization, ...embedded,
      eventResponse: (key: import('@noveltea/engine').ThreadKey, signal: AbortSignal) => threadEventResponse(embedded.turns, key, signal) }
  } catch (error) {
    await connection.shared.close()
    throw error
  }
}

let studio: ReturnType<typeof initializeStudio> | undefined
export async function studioServices() {
  studio ??= initializeStudio().catch(error => {
    studio = undefined
    throw error
  })
  const services = await studio
  await services.verify()
  return services
}

export async function studioContext(request?: Request) {
  const services = await studioServices()
  const { store, config, auth } = services
  const user = await requireUser(store, config, auth, request ?? (config.mode === 'oauth' ? getRequest() : undefined))
  await services.gitAuthorization?.ensureLoginConnections(user.id)
  return { ...services, user }
}

export async function readAuthorizedStoryGraph(data: StoryGraphRequest & { threadId: string }, signal?: AbortSignal) {
  const { user, inspector } = await studioContext()
  return inspector.graph({ ownerId: user.id, threadId: data.threadId }, { id: data.id, scope: data.scope, revision: data.revision }, signal)
}
