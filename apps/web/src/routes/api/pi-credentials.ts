import { createFileRoute } from '@tanstack/react-router'
import { studioContext } from '../../lib/studio.server'
import { authError } from '../../lib/session.server'

async function handle({ request }: { request: Request }) {
  try {
    const { user, piCredentials } = await studioContext(request)
    if (!piCredentials) return authError(404, 'Per-user Pi credentials are only available in OAuth mode')
    return await piCredentials(user.id, request)
  } catch (error) {
    return error instanceof Response ? error : authError(503, 'Pi credentials unavailable')
  }
}
export const Route = createFileRoute('/api/pi-credentials')({
  server: { handlers: { GET: handle, POST: handle } },
})
