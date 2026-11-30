import { createFileRoute, redirect, Link, useNavigate } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { getAuthStatus } from '../lib/auth.functions'
import { discoverRepositories, registerRepository } from '../lib/studio.functions'
import { StudioShell } from '../components/studio-shell'
import { RepositoryCandidates } from '../components/repository-catalog'
import { PanelSkeleton } from '../components/ui/panel-skeleton'
import { Button } from '../components/ui/button'
import { Input } from '../components/ui/input'

export const Route = createFileRoute('/repos/add')({
  validateSearch: (search: Record<string, unknown>): { githubReturn?: true } => ({ githubReturn: search.githubReturn === true || search.githubReturn === 'true' ? true : undefined }),
  beforeLoad: async ({ location }) => {
    const status = await getAuthStatus()
    if (!status.user) throw redirect({ to: '/login', search: { returnTo: location.pathname } })
    return { user: status.user, authMode: status.mode }
  },
  component: AddRepository,
})
function AddRepository() {
  const { user, authMode } = Route.useRouteContext()
  const { githubReturn } = Route.useSearch()
  const navigate = useNavigate()
  const client = useQueryClient()
  const [path, setPath] = useState('')
  const query = useQuery({ queryKey: ['repository-discovery'], queryFn: () => discoverRepositories(), enabled: authMode === 'oauth', staleTime: 0, retry: false, refetchOnWindowFocus: false })
  const mutation = useMutation({
    mutationFn: (data: Parameters<typeof registerRepository>[0]['data']) => registerRepository({ data }),
    onSuccess: async repository => {
      await Promise.all([client.invalidateQueries({ queryKey: ['repository-catalog'] }), client.invalidateQueries({ queryKey: ['repository-discovery'] }), client.invalidateQueries({ queryKey: ['workspace'] })])
      await navigate({ to: '/repos/$repositoryId', params: { repositoryId: repository.id } })
    },
  })
  return <StudioShell user={user} authMode={authMode}><main className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6">
    <div className="mx-auto grid max-w-3xl gap-4">
      <div className="flex items-center justify-between"><h1 className="text-xl font-semibold">Add repository</h1><Link to="/repos" className="text-sm text-primary">Back to repositories</Link></div>
      {mutation.error && <p role="alert" className="text-destructive">Unable to register repository. Check authorization or the selected path and retry.</p>}
      {authMode === 'local' ? <form className="grid gap-2" onSubmit={e => { e.preventDefault(); mutation.mutate({ sourceKind: 'local', path }) }}>
        <label htmlFor="repository-path">Absolute Git repository path</label><Input id="repository-path" value={path} onChange={e => setPath(e.target.value)} required />
        <Button type="submit" disabled={!path.trim() || mutation.isPending}>Register local repository</Button>
      </form> : <>
        <div className="flex flex-wrap gap-3 items-center"><Link to="/settings" search={{ section: 'git', returnTo: '/repos/add' }} className="text-sm text-primary">Manage Git connections</Link>
          {query.data?.githubApps.map(app => <a key={app.connectionId} href={app.url} className="text-sm text-primary">Configure GitHub App access ({app.label})</a>)}
          <Button size="sm" variant="outline" disabled={query.isFetching} onClick={() => void query.refetch()}>Refresh access</Button></div>
        {githubReturn && <p role="status">Rechecking GitHub App access using your existing Git connections.</p>}
        {query.isPending ? <PanelSkeleton label="Loading accessible repositories…" /> : query.isError ? <p role="alert">Unable to discover repositories. Check connections and retry.</p> :
          <RepositoryCandidates discovery={query.data} busy={mutation.isPending} register={(provider, remoteId, connectionId) => mutation.mutate({ sourceKind: 'remote', provider, remoteId, connectionId })} />}
      </>}
    </div>
  </main></StudioShell>
}
