import { createFileRoute } from '@tanstack/react-router'
import { studioContext } from '../../../lib/studio.server'

export const Route = createFileRoute('/api/dashboard/stream')({
  server: { handlers: {
    GET: async ({ request }) => {
      try {
        const { user, turns } = await studioContext(request)
        return await turns.dashboardEvents(user.id, request.signal)
      } catch (error) {
        if (error instanceof Response) return error
        throw error
      }
    },
  } },
})
