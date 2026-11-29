import { createFileRoute } from '@tanstack/react-router'
import { z } from 'zod'
import { studioContext } from '../../../lib/studio.server'
import { threadTurnResponse } from '../../../lib/turn-http.server'

async function handle({ params, request }: { params: { threadId: string }; request: Request }) {
  if (!z.string().uuid().safeParse(params.threadId).success) return new Response('Invalid Thread', { status: 400 })
  const context = await studioContext(request).catch(error => { if (error instanceof Response) return error; throw error })
  if (context instanceof Response) return context
  const { user, store, turns } = context
  try { await store.getThread(user.id, params.threadId) }
  catch { return new Response('Thread not found', { status: 404 }) }
  return threadTurnResponse(turns, { ownerId: user.id, threadId: params.threadId }, request).catch(error => { if (error instanceof Response) return error; throw error })
}

export const Route = createFileRoute('/api/threads/$threadId/turn')({
  server: { handlers: { GET: handle, POST: handle, PATCH: handle } },
})
