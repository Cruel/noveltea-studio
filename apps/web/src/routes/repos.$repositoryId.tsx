import { createFileRoute, redirect, Link, useNavigate } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { z } from 'zod'
import { getAuthStatus } from '../lib/auth.functions'
import { getRepositoryDetails, importStory, createStory, rebindRepository, changeCatalogLifecycle } from '../lib/studio.functions'
import { StudioShell } from '../components/studio-shell'
import { repositoryName } from '../components/repository-catalog'
import { RepositoryDirectoryBrowser } from '../components/repository-directory-browser'
import { RepositoryStoryList } from '../components/repository-story-list'
import { NewStoryForm, type CreateStoryRequest } from '../components/remote-repository-browser'
import { Dialog, DialogContent, DialogTitle } from '../components/ui/dialog'
import { PanelSkeleton } from '../components/ui/panel-skeleton'
import { DeleteThreadDialog } from '../components/delete-thread-dialog'
import { Button } from '../components/ui/button'
import type { StoryImportSelection } from '../lib/story-discovery'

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
  const navigate = useNavigate()
  const [newSubdir, setNewSubdir] = useState<string | null>(null)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [connectionId, setConnectionId] = useState('')
  const query = useQuery({ queryKey: ['repository-detail', repositoryId, user.id], queryFn: () => getRepositoryDetails({ data: { repositoryId: z.string().uuid().parse(repositoryId) } }), retry: false, refetchOnWindowFocus: false })
  const mutation = useMutation({
    mutationFn: () => rebindRepository({ data: { repositoryId, connectionId } }),
    onSuccess: async () => { await Promise.all([query.refetch(), client.invalidateQueries({ queryKey: ['repository-catalog'] }), client.invalidateQueries({ queryKey: ['workspace'] }), client.invalidateQueries({ queryKey: ['registered-stories'] }), client.invalidateQueries({ queryKey: ['dashboard'], refetchType: 'none' })]); setConnectionId('') },
  })
  const lifecycle = useMutation({
    mutationFn: (action: 'archive' | 'restore' | 'delete') => changeCatalogLifecycle({ data: action === 'delete'
      ? { kind: 'repository', id: repositoryId, action, confirmed: true }
      : { kind: 'repository', id: repositoryId, action } }),
    onSuccess: async (_, action) => {
      await Promise.all([client.invalidateQueries({ queryKey: ['repository-catalog'] }), client.invalidateQueries({ queryKey: ['workspace'] }), client.invalidateQueries({ queryKey: ['registered-stories'] }), client.invalidateQueries({ queryKey: ['dashboard'], refetchType: 'none' })])
      if (action === 'delete') await navigate({ to: '/repos' })
      else await query.refetch()
      setDeleteOpen(false)
    },
  })
  const data = query.data
  const continuation = useMutation({
    mutationFn: (expectedCommit: string) => getRepositoryDetails({ data: { repositoryId, expectedCommit } }),
    onSuccess: result => client.setQueryData(['repository-detail', repositoryId, user.id], result),
  })
  const importing = useMutation({
    mutationFn: async (selection: StoryImportSelection) => {
      const result = await importStory({ data: selection })
      if (!result.ok) throw new Error(result.error)
      return result
    },
    onSuccess: async result => {
      await Promise.all([client.invalidateQueries({ queryKey: ['repository-detail', repositoryId] }),
        client.invalidateQueries({ queryKey: ['workspace'] }), client.invalidateQueries({ queryKey: ['registered-stories'] }), client.invalidateQueries({ queryKey: ['dashboard'], refetchType: 'none' })])
      if (!result.diagnostics.length) await navigate({ to: '/stories/$storyId', params: { storyId: result.id } })
    },
  })
  const creating = useMutation({
    mutationFn: async (request: CreateStoryRequest) => {
      const result = await createStory({ data: request })
      if (!result.ok) throw new Error(result.error)
      return result
    },
    onSuccess: async result => {
      setNewSubdir(null)
      await Promise.all([client.invalidateQueries({ queryKey: ['repository-detail', repositoryId] }),
        client.invalidateQueries({ queryKey: ['repository-catalog'] }), client.invalidateQueries({ queryKey: ['workspace'] }), client.invalidateQueries({ queryKey: ['registered-stories'] }),
        client.invalidateQueries({ queryKey: ['dashboard'], refetchType: 'none' })])
      await navigate({ to: '/stories/$storyId', params: { storyId: result.id } })
    },
  })
  const openCreate = (path: string) => { creating.reset(); setNewSubdir(path) }
  const canCreate = !!data && !data.repository.archivedAt && (data.repository.sourceKind !== 'remote' ||
    data.connections.some(c => c.id === data.repository.connectionId))
  const busy = creating.isPending || query.isFetching || continuation.isPending || mutation.isPending || lifecycle.isPending || importing.isPending
  return <StudioShell user={user} authMode={authMode}><main className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6"><div className="mx-auto grid max-w-3xl gap-4">
    <Link to="/repos" className="text-sm text-primary">Back to repositories</Link>
    {query.isPending ? <PanelSkeleton label="Loading repository…" /> : !data || query.isError ? <p role="alert">Repository not found or inaccessible.</p> : <>
      <h1 className="text-xl font-semibold break-all">{repositoryName(data.repository)}</h1>
      <p className="text-sm text-muted-foreground">{data.repository.sourceKind === 'remote' ? data.repository.provider + ' · ' + (data.repository.defaultBranch ?? 'No default branch') : data.repository.sourceKind}{data.repository.archivedAt ? ' · Archived' : ''}</p>
      {data.warning && <p role="alert" className="text-destructive">{data.warning}</p>}
      <div className="flex gap-2">
        {canCreate && <Button disabled={busy} onClick={() => openCreate('story')}>New Story</Button>}
        <Button variant="outline" disabled={busy} onClick={() => lifecycle.mutate(data.repository.archivedAt ? 'restore' : 'archive')}>{data.repository.archivedAt ? 'Restore Repository' : 'Archive Repository'}</Button>
        <Button variant="destructive" disabled={busy} onClick={() => { lifecycle.reset(); setDeleteOpen(true) }}>Delete Repository</Button>
      </div>
      {lifecycle.error && !deleteOpen && <p role="alert">{lifecycle.error.message}</p>}
      <DeleteThreadDialog kind="repository" title={deleteOpen ? repositoryName(data.repository) : undefined} busy={lifecycle.isPending} error={lifecycle.error?.message ?? ''} onClose={() => setDeleteOpen(false)} onConfirm={() => lifecycle.mutate('delete')} />
      {data.repository.sourceKind === 'remote' && !data.repository.archivedAt && <div className="grid gap-2">
        <div className="flex items-center gap-2"><Button variant="outline" size="sm" disabled={busy} onClick={() => void query.refetch()}>Refresh metadata</Button><Link to="/settings" search={{ section: 'git', returnTo: '/repos/' + repositoryId }}>Git connections</Link></div>
        <label htmlFor="rebind-connection">Git identity</label>
        <div className="flex gap-2"><select id="rebind-connection" className="min-w-0 flex-1 rounded-md border bg-background p-1" value={connectionId || data.repository.connectionId || ''} onChange={e => setConnectionId(e.target.value)}>
          <option value="">Choose a connection</option>
          {data.repository.connectionId && !data.connections.some(c => c.id === data.repository.connectionId) && <option value={data.repository.connectionId}>Unavailable bound connection</option>}
          {data.connections.map(c => <option key={c.id} value={c.id}>{c.displayIdentity ?? c.providerAccountId}</option>)}
        </select><Button disabled={busy || !connectionId || connectionId === data.repository.connectionId} onClick={() => mutation.mutate()}>Rebind</Button></div>
        {mutation.error && <p role="alert">Rebind failed. Verify that the selected identity has repository access.</p>}
      </div>}
      <RepositoryStoryList stories={data.stories} discovery={data.discovery} busy={busy}
        onContinue={commit => continuation.mutate(commit)}
        onRefresh={() => void query.refetch()}
        onImport={selection => importing.mutate(selection)}
        renderOpen={story => <Link to="/stories/$storyId" preload={false} params={{ storyId: story.id }} className="text-primary text-sm">Open</Link>} />
      {importing.error && <p role="alert" className="text-destructive">{importing.error.message}</p>}
      {importing.data && importing.data.diagnostics.length > 0 && <div className="grid gap-2" role="status">
        <p>Story imported. Review native validation diagnostics and repair the Story in its Main Thread.</p>
        <ul className="text-sm text-muted-foreground">{importing.data.diagnostics.map((d, i) =>
          <li key={i} className="break-all">{d.path ? d.path + ': ' : ''}{d.message}</li>)}</ul>
        <Link to="/stories/$storyId" params={{ storyId: importing.data.id }} className="text-primary">Open imported Story</Link>
      </div>}
      {data.discovery?.commit && <RepositoryDirectoryBrowser key={data.discovery.commit + ':' + data.repository.connectionId + ':' + data.repository.updatedAt} repositoryId={repositoryId} ownerId={user.id} commit={data.discovery.commit} onInitialize={canCreate ? openCreate : undefined} />}
      <Dialog open={newSubdir !== null} onOpenChange={open => { if (!open && !creating.isPending) setNewSubdir(null) }}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg" showCloseButton={!creating.isPending}>
          <DialogTitle>New Story</DialogTitle>
          {creating.error && <p role="alert" className="text-destructive">{creating.error.message}</p>}
          {newSubdir !== null && <NewStoryForm repositories={[{ ...data.repository, connectionState: canCreate ? 'connected' : null }]}
            initialRepositoryId={repositoryId} initialSubdir={newSubdir} busy={creating.isPending}
            onCancel={() => setNewSubdir(null)} onCreate={request => creating.mutate(request)} />}
        </DialogContent>
      </Dialog>
      {continuation.error && <p role="alert">Unable to continue discovery. Refresh and retry.</p>}
    </>}
  </div></main></StudioShell>
}
