import { createFileRoute } from '@tanstack/react-router'
import { z } from 'zod'
import { studioContext } from '../../../lib/studio.server'
import { threadPublicationResponse } from '../../../lib/publication-http.server'
import { authError } from '../../../lib/session.server'

async function handle({ params, request }: { params: { threadId: string }; request: Request }) {
  if (!z.string().uuid().safeParse(params.threadId).success) return authError(400, 'Invalid Thread')
  try {
    const { user, publication } = await studioContext(request)
    return threadPublicationResponse(publication, { ownerId: user.id, threadId: params.threadId }, request)
  } catch (error) {
    if (error instanceof Response) return error
    return authError(500, 'Publication service unavailable.')
  }
}

export const Route = createFileRoute('/api/threads/$threadId/publication')({
  server: { handlers: { GET: handle, POST: handle } },
})
