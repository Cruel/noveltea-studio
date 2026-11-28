import { createFileRoute } from '@tanstack/react-router'
import { z } from 'zod'
import { studioContext } from '../../../lib/studio.server'
import { threadTurnResponse } from '../../../lib/turn-http.server'

async function handle({ params, request }: { params: { threadId: string }; request: Request }) {
  if (!z.string().uuid().safeParse(params.threadId).success) return new Response('Invalid Thread', { status: 400 })
  const { user, store, turns } = await studioContext()
  try { await store.getThread(user.id, params.threadId) }
  catch { return new Response('Thread not found', { status: 404 }) }
  return threadTurnResponse(turns, { ownerId: user.id, threadId: params.threadId }, request)
}

export const Route = createFileRoute('/api/threads/$threadId/turn')({
  server: { handlers: { GET: handle, POST: handle, PATCH: handle } },
})
