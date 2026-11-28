import { createFileRoute, redirect } from '@tanstack/react-router'
import { queryOptions } from '@tanstack/react-query'
import { getWorkspace } from '../lib/studio.functions'
import { getAuthStatus } from '../lib/auth.functions'
import { StudioWorkspace } from '../components/studio-workspace'

export const workspaceQuery = queryOptions({ queryKey: ['workspace'], queryFn: () => getWorkspace() })

export const Route = createFileRoute('/')({
  beforeLoad: async () => { if (!(await getAuthStatus()).user) throw redirect({ to: '/login' }) },
  loader: ({ context }) => context.queryClient.ensureQueryData(workspaceQuery),
  component: StudioWorkspace,
})
