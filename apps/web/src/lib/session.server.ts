import type { StudioStore } from '../db/studio-store'
import type { AuthConfig } from './auth-config'
import type { StudioAuth } from './auth.server'

export function authError(status: number, error: string) {
  return Response.json({ error }, { status, headers: { 'Cache-Control': 'no-store' } })
}

/** Safe user-facing error whose message may cross the agent-worker RPC boundary. */
export class StudioClientError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}
export function checkOrigin(config: AuthConfig, request: Request) {
  if (config.mode === 'oauth' && !['GET', 'HEAD', 'OPTIONS'].includes(request.method) &&
      request.headers.get('origin') !== config.baseURL)
    throw authError(403, 'Invalid request origin')
}

export async function requireUser(store: StudioStore, config: AuthConfig = { mode: 'local' }, auth?: StudioAuth, request?: Request) {
  if (config.mode === 'local') {
    const user = await store.ensureUser({
      id: 'local-admin', email: 'admin@local.invalid', name: 'Local admin', role: 'admin',
    })
    return { id: user.id, name: user.name, email: user.email }
  }
  if (!auth || !request) throw authError(401, 'Authentication required')
  const session = await auth.api.getSession({ headers: request.headers })
  if (!session?.user || session.user.id === 'local-admin') throw authError(401, 'Authentication required')
  checkOrigin(config, request)
  const { id, name, email, image } = session.user
  await store.ensureUser({ id, name, email, role: 'author' })
  return { id, name, email, image: image ?? null }
}
