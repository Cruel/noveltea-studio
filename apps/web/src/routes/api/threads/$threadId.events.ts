import { createFileRoute } from '@tanstack/react-router'
import { z } from 'zod'
import { studioContext } from '../../../lib/studio.server'

export const Route = createFileRoute('/api/threads/$threadId/events')({
  server: { handlers: {
    GET: async ({ params, request }) => {
      if (!z.string().uuid().safeParse(params.threadId).success) return new Response('Invalid Thread', { status: 400 })
      const context = await studioContext(request).catch(error => { if (error instanceof Response) return error; throw error })
      if (context instanceof Response) return context
      const { user, store, eventResponse } = context
      try { await store.getThread(user.id, params.threadId) }
      catch { return new Response('Thread not found', { status: 404 }) }
      return eventResponse({ ownerId: user.id, threadId: params.threadId }, request.signal).catch(error => { if (error instanceof Response) return error; throw error })
    },
  } },
})
