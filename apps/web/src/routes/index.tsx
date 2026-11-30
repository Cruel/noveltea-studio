import { createFileRoute, redirect } from '@tanstack/react-router'
import { queryOptions } from '@tanstack/react-query'
import { getWorkspace } from '../lib/studio.functions'
import { getAuthStatus } from '../lib/auth.functions'
import { StudioShell } from '../components/studio-shell'
import { StudioWorkspace } from '../components/studio-workspace'

export const workspaceQuery = queryOptions({ queryKey: ['workspace'], queryFn: () => getWorkspace() })

export const Route = createFileRoute('/')({
  beforeLoad: async () => {
    const status = await getAuthStatus()
    if (!status.user) throw redirect({ to: '/login' })
    return { identity: status.user, authMode: status.mode }
  },
  loader: ({ context }) => context.queryClient.ensureQueryData(workspaceQuery),
  component: () => {
    const { identity, authMode } = Route.useRouteContext()
    return <StudioShell user={identity} authMode={authMode}><StudioWorkspace /></StudioShell>
  },
})
