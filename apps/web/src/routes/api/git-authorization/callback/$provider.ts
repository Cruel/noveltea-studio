import { createFileRoute } from '@tanstack/react-router'
import { studioContext } from '../../../../lib/studio.server'
import { authError } from '../../../../lib/session.server'
import { gitOAuthCallbackResponse } from '../../../../lib/git-authorization-http.server'

export const Route = createFileRoute('/api/git-authorization/callback/$provider')({
  server: { handlers: { GET: async ({ request, params }) => {
    try {
      const { user, gitAuthorization } = await studioContext(request)
      if (!gitAuthorization) return authError(404, 'Git authorization unavailable.')
      return await gitOAuthCallbackResponse(gitAuthorization, user.id, request, params.provider)
    } catch (error) { return error instanceof Response ? error : authError(503, 'Git authorization unavailable.') }
  } } },
})
