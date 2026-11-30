import { createFileRoute } from '@tanstack/react-router'
import { studioContext } from '../../lib/studio.server'
import { authError } from '../../lib/session.server'
import { gitAuthorizationResponse } from '../../lib/git-authorization-http.server'

async function handle({ request }: { request: Request }) {
  try {
    const { user, gitAuthorization } = await studioContext(request)
    if (!gitAuthorization) return authError(404, 'Git authorization unavailable in local mode.')
    return await gitAuthorizationResponse(gitAuthorization, user.id, request)
  } catch (error) { return error instanceof Response ? error : authError(503, 'Git authorization unavailable.') }
}
export const Route = createFileRoute('/api/git-authorization')({ server: { handlers: { GET: handle, POST: handle } } })
