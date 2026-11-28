import { createFileRoute, redirect } from '@tanstack/react-router'
import { getAuthStatus, getConnectedAccounts } from '../lib/auth.functions'
import { ConnectedAccountsView } from '../components/auth-views'

export const Route = createFileRoute('/accounts')({
  loader: async () => {
    const status = await getAuthStatus()
    if (status.mode === 'local') throw redirect({ to: '/' })
    if (!status.user) throw redirect({ to: '/login' })
    return { providers: status.providers, accounts: await getConnectedAccounts() }
  },
  component: () => <ConnectedAccountsView {...Route.useLoaderData()} />,
})
