import { createFileRoute } from '@tanstack/react-router'
import { studioContext } from '../../../lib/studio.server'

export const Route = createFileRoute('/api/dashboard/stream')({
  server: { handlers: {
    GET: async ({ request }) => {
      try {
        const { user, turns, config } = await studioContext(request)
        return await turns.dashboardEvents(user.id, request.signal, config.mode === 'local')
      } catch (error) {
        if (error instanceof Response) return error
        throw error
      }
    },
  } },
})
