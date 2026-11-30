import { createFileRoute, redirect } from '@tanstack/react-router'
import { getAuthStatus } from '../lib/auth.functions'

export const Route = createFileRoute('/accounts')({
  validateSearch: (search: Record<string, unknown>) => ({
    error: typeof search.error === 'string' ? search.error : undefined,
  }),
  beforeLoad: async ({ search }) => {
    const status = await getAuthStatus()
    if (!status.user) throw redirect({ to: '/login' })
    if (status.mode === 'local') throw redirect({ to: '/settings' })
    throw redirect({ to: '/settings', search: { section: 'git', error: search.error } })
  },
})
