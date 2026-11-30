import { createFileRoute, redirect, Link } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { getAuthStatus } from '../lib/auth.functions'
import { getRepositoryCatalog } from '../lib/studio.functions'
import { StudioShell } from '../components/studio-shell'
import { RepositoryList } from '../components/repository-catalog'
import { PanelSkeleton } from '../components/ui/panel-skeleton'

export const Route = createFileRoute('/repos/')({
  beforeLoad: async ({ location }) => {
    const status = await getAuthStatus()
    if (!status.user) throw redirect({ to: '/login', search: { returnTo: location.pathname } })
    return { user: status.user, authMode: status.mode }
  },
  component: Repositories,
})
function Repositories() {
  const { user, authMode } = Route.useRouteContext()
  const query = useQuery({ queryKey: ['repository-catalog'], queryFn: () => getRepositoryCatalog() })
  return <StudioShell user={user} authMode={authMode}><main className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6">
    <div className="mx-auto grid max-w-3xl gap-4">
      <div className="flex items-center justify-between"><h1 className="text-xl font-semibold">Repositories</h1><Link to="/repos/add" className="text-primary">Add repository</Link></div>
      {query.isPending ? <PanelSkeleton label="Loading repositories…" /> : query.isError ? <p role="alert">Unable to load repositories. <button onClick={() => void query.refetch()}>Retry</button></p> : <RepositoryList repositories={query.data} />}
    </div>
  </main></StudioShell>
}
