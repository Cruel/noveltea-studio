import { createServerFn } from '@tanstack/react-start'
import { getRequest } from '@tanstack/react-start/server'
import { studioServices } from './studio.server'
import { requireUser } from './session.server'

export const getAuthStatus = createServerFn({ method: 'GET' }).handler(async () => {
  const { config, auth, store, gitAuthorization } = await studioServices()
  const providers = config.mode === 'oauth' ? Object.keys(config.providers) as ('github' | 'gitlab')[] : []
  try {
    const user = await requireUser(store, config, auth, config.mode === 'oauth' ? getRequest() : undefined)
    await gitAuthorization?.ensureLoginConnections(user.id)
    return { mode: config.mode, providers, user }
  } catch (error) {
    if (!(error instanceof Response) || error.status !== 401) throw error
    return { mode: config.mode, providers, user: null }
  }
})
