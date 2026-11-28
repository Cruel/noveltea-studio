import { createServerFn } from '@tanstack/react-start'
import { getRequest, setResponseStatus } from '@tanstack/react-start/server'
import { studioServices, studioContext } from './studio.server'
import { requireUser } from './session.server'

export const getAuthStatus = createServerFn({ method: 'GET' }).handler(async () => {
  const { config, auth, store } = await studioServices()
  const providers = config.mode === 'oauth' ? Object.keys(config.providers) as ('github' | 'gitlab')[] : []
  try {
    const user = await requireUser(store, config, auth, config.mode === 'oauth' ? getRequest() : undefined)
    return { mode: config.mode, providers, user }
  } catch (error) {
    if (!(error instanceof Response) || error.status !== 401) throw error
    return { mode: config.mode, providers, user: null }
  }
})

export const getConnectedAccounts = createServerFn({ method: 'GET' }).handler(async () => {
  const { config, auth } = await studioContext().catch(error => {
    if (error instanceof Response) setResponseStatus(error.status)
    throw error
  })
  if (config.mode !== 'oauth' || !auth) return []
  const accounts = await auth.api.listUserAccounts({ headers: getRequest().headers })
  return accounts.map(({ providerId, accountId }) => ({ providerId, accountId }))
})
