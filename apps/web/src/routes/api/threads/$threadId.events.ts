import { createFileRoute } from '@tanstack/react-router'
import { z } from 'zod'
import { studioContext } from '../../../lib/studio.server'
import { threadEventResponse } from '../../../lib/turn-http.server'

export const Route = createFileRoute('/api/threads/$threadId/events')({
  server: { handlers: {
    GET: async ({ params, request }) => {
      if (!z.string().uuid().safeParse(params.threadId).success) return new Response('Invalid Thread', { status: 400 })
      const { user, store, turns } = await studioContext()
      try { await store.getThread(user.id, params.threadId) }
      catch { return new Response('Thread not found', { status: 404 }) }
      return threadEventResponse(turns, { ownerId: user.id, threadId: params.threadId }, request.signal)
    },
  } },
})
