import { createFileRoute } from '@tanstack/react-router'
import { studioContext } from '../../lib/studio.server'
import { authError } from '../../lib/session.server'
import { piCredentialsResponse } from '../../lib/pi-credentials-http.server'

async function handle({ request }: { request: Request }) {
  try {
    const { user, vault } = await studioContext(request)
    if (!vault) return authError(404, 'Per-user Pi credentials are only available in OAuth mode')
    return await piCredentialsResponse(vault, user.id, request)
  } catch (error) {
    return error instanceof Response ? error : authError(503, 'Pi credentials unavailable')
  }
}
export const Route = createFileRoute('/api/pi-credentials')({
  server: { handlers: { GET: handle, POST: handle } },
})
