import { createFileRoute, redirect, Link } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { z } from 'zod'
import { getAuthStatus } from '../lib/auth.functions'
import { getRepositoryDetails, rebindRepository } from '../lib/studio.functions'
import { StudioShell } from '../components/studio-shell'
import { repositoryName } from '../components/repository-catalog'
import { PanelSkeleton } from '../components/ui/panel-skeleton'
import { Button } from '../components/ui/button'

export const Route = createFileRoute('/repos/$repositoryId')({
  beforeLoad: async ({ location }) => {
    const status = await getAuthStatus()
    if (!status.user) throw redirect({ to: '/login', search: { returnTo: location.pathname } })
    return { user: status.user, authMode: status.mode }
  },
  component: RepositoryDetails,
})
function RepositoryDetails() {
  const { user, authMode } = Route.useRouteContext()
  const { repositoryId } = Route.useParams()
  const client = useQueryClient()
  const [connectionId, setConnectionId] = useState('')
  const query = useQuery({ queryKey: ['repository-detail', repositoryId], queryFn: () => getRepositoryDetails({ data: z.string().uuid().parse(repositoryId) }), retry: false, refetchOnWindowFocus: false })
  const mutation = useMutation({
    mutationFn: () => rebindRepository({ data: { repositoryId, connectionId } }),
    onSuccess: async () => { await Promise.all([query.refetch(), client.invalidateQueries({ queryKey: ['repository-catalog'] }), client.invalidateQueries({ queryKey: ['workspace'] })]); setConnectionId('') },
  })
  const data = query.data
  return <StudioShell user={user} authMode={authMode}><main className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6"><div className="mx-auto grid max-w-3xl gap-4">
    <Link to="/repos" className="text-sm text-primary">Back to repositories</Link>
    {query.isPending ? <PanelSkeleton label="Loading repository…" /> : !data ? <p role="alert">Repository not found or inaccessible.</p> : <>
      <h1 className="text-xl font-semibold break-all">{repositoryName(data.repository)}</h1>
      <p className="text-sm text-muted-foreground">{data.repository.sourceKind === 'remote' ? data.repository.provider + ' · ' + (data.repository.defaultBranch ?? 'No default branch') : data.repository.sourceKind}{data.repository.archivedAt ? ' · Archived' : ''}</p>
      {data.warning && <p role="alert" className="text-destructive">{data.warning}</p>}
      {data.repository.sourceKind === 'remote' && <div className="grid gap-2">
        <div className="flex items-center gap-2"><Button variant="outline" size="sm" disabled={query.isFetching} onClick={() => void query.refetch()}>Refresh metadata</Button><Link to="/settings" search={{ section: 'git', returnTo: '/repos/' + repositoryId }}>Git connections</Link></div>
        <label htmlFor="rebind-connection">Git identity</label>
        <div className="flex gap-2"><select id="rebind-connection" className="min-w-0 flex-1 rounded-md border bg-background p-1" value={connectionId || data.repository.connectionId || ''} onChange={e => setConnectionId(e.target.value)}>
          <option value="">Choose a connection</option>
          {data.repository.connectionId && !data.connections.some(c => c.id === data.repository.connectionId) && <option value={data.repository.connectionId}>Unavailable bound connection</option>}
          {data.connections.map(c => <option key={c.id} value={c.id}>{c.displayIdentity ?? c.providerAccountId}</option>)}
        </select><Button disabled={mutation.isPending || !connectionId || connectionId === data.repository.connectionId} onClick={() => mutation.mutate()}>Rebind</Button></div>
        {mutation.error && <p role="alert">Rebind failed. Verify that the selected identity has repository access.</p>}
      </div>}
      <h2 className="font-semibold">Stories</h2>
      {!data.stories.length && <p className="text-muted-foreground">No Stories registered in this repository yet.</p>}
      {data.stories.map(s => <Link key={s.id} to="/stories/$storyId" preload={false} params={{ storyId: s.id }} className="flex items-center justify-between gap-2 py-1"><span>{s.title}{s.archivedAt ? ' (Archived)' : ''}</span><span className="text-sm text-muted-foreground">{s.storySubdir || '/'}</span></Link>)}
    </>}
  </div></main></StudioShell>
}
