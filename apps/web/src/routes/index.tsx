import { createFileRoute, redirect } from '@tanstack/react-router'
import { getAuthStatus } from '../lib/auth.functions'
import { StudioShell } from '../components/studio-shell'
import { StudioDashboard } from '../components/studio-dashboard'

export const Route = createFileRoute('/')({
  beforeLoad: async () => {
    const status = await getAuthStatus()
    if (!status.user) throw redirect({ to: '/login' })
    return { identity: status.user, authMode: status.mode }
  },
  component: () => {
    const { identity, authMode } = Route.useRouteContext()
    return <StudioShell user={identity} authMode={authMode}><StudioDashboard /></StudioShell>
  },
})
