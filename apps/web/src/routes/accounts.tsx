import { createFileRoute, redirect } from '@tanstack/react-router'
import { getAuthStatus, getConnectedAccounts } from '../lib/auth.functions'
import { StudioShell } from '../components/studio-shell'
import { ConnectedAccountsView } from '../components/auth-views'

export const Route = createFileRoute('/accounts')({
  validateSearch: (search: Record<string, unknown>): { error?: string } =>
    typeof search.error === 'string' ? { error: search.error } : {},
  loader: async () => {
    const status = await getAuthStatus()
    if (status.mode === 'local') throw redirect({ to: '/' })
    if (!status.user) throw redirect({ to: '/login' })
    return { user: status.user, providers: status.providers, accounts: await getConnectedAccounts() }
  },
  component: () => {
    const { user, providers, accounts } = Route.useLoaderData()
    return <StudioShell user={user} authMode="oauth"><ConnectedAccountsView providers={providers} accounts={accounts} callbackError={Route.useSearch().error} /></StudioShell>
  },
})
