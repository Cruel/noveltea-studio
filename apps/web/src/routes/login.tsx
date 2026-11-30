import { createFileRoute, redirect } from '@tanstack/react-router'
import { getAuthStatus } from '../lib/auth.functions'
import { workspaceReturnPath } from '../lib/workspace-path'
import { LoginView } from '../components/auth-views'

export const Route = createFileRoute('/login')({
  validateSearch: (search: Record<string, unknown>): { error?: string; returnTo?: string } => ({
    ...(typeof search.error === 'string' ? { error: search.error } : {}),
    ...(workspaceReturnPath(search.returnTo) !== '/' ? { returnTo: workspaceReturnPath(search.returnTo) } : {}),
  }),
  loaderDeps: ({ search }) => ({ returnTo: search.returnTo }),
  loader: async ({ deps }) => {
    const status = await getAuthStatus()
    if (status.user || status.mode === 'local') throw redirect({ href: workspaceReturnPath(deps.returnTo) })
    return status
  },
  component: () => <LoginView providers={Route.useLoaderData().providers} callbackError={Route.useSearch().error} returnTo={Route.useSearch().returnTo} />,
})
