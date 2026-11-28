import { createFileRoute } from '@tanstack/react-router'
import { queryOptions } from '@tanstack/react-query'
import { getWorkspace } from '../lib/studio.functions'
import { StudioWorkspace } from '../components/studio-workspace'

export const workspaceQuery = queryOptions({ queryKey: ['workspace'], queryFn: () => getWorkspace() })

export const Route = createFileRoute('/')({
  loader: ({ context }) => context.queryClient.ensureQueryData(workspaceQuery),
  component: StudioWorkspace,
})
