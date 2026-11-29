import { createFileRoute, redirect } from '@tanstack/react-router'
import { getAuthStatus } from '../lib/auth.functions'
import { LoginView } from '../components/auth-views'

export const Route = createFileRoute('/login')({
  validateSearch: (search: Record<string, unknown>): { error?: string } =>
    typeof search.error === 'string' ? { error: search.error } : {},
  loader: async () => {
    const status = await getAuthStatus()
    if (status.user || status.mode === 'local') throw redirect({ to: '/' })
    return status
  },
  component: () => <LoginView providers={Route.useLoaderData().providers} callbackError={Route.useSearch().error} />,
})
