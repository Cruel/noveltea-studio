import { createFileRoute } from '@tanstack/react-router'
import { studioServices } from '../../../lib/studio.server'
import { authError, checkOrigin } from '../../../lib/session.server'

async function handle({ request }: { request: Request }) {
  const { config, auth } = await studioServices()
  if (config.mode !== 'oauth' || !auth) return authError(404, 'Authentication unavailable')
  const path = new URL(request.url).pathname
  // The browser only needs session and OAuth flows. Provider tokens remain
  // server-side for GitHostingProvider; do not publish token retrieval APIs.
  const callback = path.match(/^\/api\/auth\/callback\/([^/]+)$/)
  if (!callback && !['/api/auth/get-session', '/api/auth/sign-in/social', '/api/auth/link-social',
    '/api/auth/sign-out', '/api/auth/list-accounts', '/api/auth/error'].includes(path))
    return authError(404, 'Authentication endpoint unavailable')
  if (callback && !Object.hasOwn(config.providers, callback[1]!)) return authError(404, 'Provider disabled')
  if (request.method === 'POST') {
    try { checkOrigin(config, request) } catch (error) { if (error instanceof Response) return error; throw error }
    if (path.endsWith('/sign-in/social') || path.endsWith('/link-social')) {
      const input = await request.clone().json().catch(() => null)
      if (!input || typeof input.provider !== 'string' || !Object.hasOwn(config.providers, input.provider))
        return authError(404, 'Provider disabled')
    }
  }
  return auth.handler(request)
}

export const Route = createFileRoute('/api/auth/$')({ server: { handlers: { GET: handle, POST: handle } } })
