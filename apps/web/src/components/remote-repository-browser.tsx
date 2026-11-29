import { PanelSkeleton } from './ui/panel-skeleton'
import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { GitProvider } from '../lib/auth-config'
import type { RemoteRepository } from '../lib/git-hosting.server'
import { Button } from './ui/button'
import { Input } from './ui/input'
import { Label } from './ui/label'
import { Alert, AlertDescription } from './ui/alert'

export type StorySource = 'managed' | 'local' | GitProvider
export const sourceLabels = { managed: 'Studio-managed repository', local: 'Connect local Git repository', github: 'GitHub', gitlab: 'GitLab' }

export function StorySourcePicker({ value, local, hosts, onChange }: {
  value: StorySource; local: boolean; hosts: GitProvider[]; onChange: (source: StorySource) => void
}) {
  const sources: StorySource[] = ['managed', ...(local ? ['local' as const] : []), ...hosts]
  return <fieldset className="grid gap-2"><legend>Source</legend><div className="flex flex-wrap gap-2">
    {sources.map(source => <Button key={source} type="button" size="sm" variant={source === value ? 'default' : 'outline'}
      aria-pressed={source === value} onClick={() => onChange(source)}>{sourceLabels[source]}</Button>)}
  </div></fieldset>
}

export function RemoteRepositoryBrowser({ repositories, repositoryId, onRepository, subdir, onSubdir, loading, error }: {
  repositories: RemoteRepository[]; repositoryId: string; onRepository: (id: string) => void
  subdir: string; onSubdir: (path: string) => void; loading: boolean; error?: string
}) {
  return <div className="grid gap-2">
    <Label>Repository</Label>
    {loading ? <PanelSkeleton label="Loading repositories…" /> : error ? <Alert variant="destructive"><AlertDescription>{error} <a href="/accounts">Connected Git Accounts</a></AlertDescription></Alert>
      : repositories.length ? <div role="group" aria-label="Repositories" className="grid max-h-48 gap-1 overflow-y-auto">
        {repositories.map(repo => <Button type="button" key={repo.id} variant={repositoryId === repo.id ? 'default' : 'outline'}
          aria-pressed={repositoryId === repo.id} className="justify-start" onClick={() => onRepository(repo.id)}>{repo.fullName}</Button>)}
      </div> : <p>No writable repositories available. Check your connected account and app permissions.</p>}
    <Label htmlFor="remote-story-subdir">Story subdirectory</Label>
    <Input id="remote-story-subdir" required value={subdir} onChange={e => onSubdir(e.target.value)} placeholder="story" />
  </div>
}

export type CreateStoryRequest = { title: string } & (
  { sourceKind: 'managed' } |
  { sourceKind: 'local'; repoPath: string; storySubdir: string } |
  { sourceKind: GitProvider; remoteRepoId: string; storySubdir: string }
)

export function NewStoryForm({ local, hosts, loadRepositories, onCreate, onCancel, busy }: {
  local: boolean; hosts: GitProvider[]; loadRepositories: (host: GitProvider) => Promise<RemoteRepository[]>
  onCreate: (request: CreateStoryRequest) => void; onCancel: () => void; busy: boolean
}) {
  const [title, setTitle] = useState('')
  const [sourceKind, setSourceKind] = useState<StorySource>('managed')
  const [remoteRepoId, setRemoteRepoId] = useState('')
  const [repoPath, setRepoPath] = useState('')
  const [storySubdir, setStorySubdir] = useState('')
  const remoteHost = sourceKind === 'github' || sourceKind === 'gitlab' ? sourceKind : undefined
  const repositories = useQuery({
    queryKey: ['remote-repositories', remoteHost],
    queryFn: () => loadRepositories(remoteHost!),
    enabled: !!remoteHost && hosts.includes(remoteHost),
    retry: false,
  })
  function changeSource(source: StorySource) {
    setSourceKind(source); setRemoteRepoId(''); setStorySubdir(source === 'github' || source === 'gitlab' ? 'story' : '')
  }
  const ready = !!title.trim() && (sourceKind === 'managed' || (sourceKind === 'local' && local && !!repoPath.trim()) ||
    (!!remoteHost && hosts.includes(remoteHost) && !!storySubdir.trim() && !!repositories.data?.some(r => r.id === remoteRepoId)))
  return <form className="editor" onSubmit={event => {
    event.preventDefault()
    if (!ready || busy) return
    onCreate(sourceKind === 'managed' ? { title, sourceKind }
      : sourceKind === 'local' ? { title, sourceKind, repoPath, storySubdir } : { title, sourceKind, remoteRepoId, storySubdir })
  }}>
    <h2>New Story</h2>
    <StorySourcePicker value={sourceKind} local={local} hosts={hosts} onChange={changeSource} />
    <Label htmlFor="new-story-title">Title</Label>
    <Input id="new-story-title" autoFocus required maxLength={200} value={title} onChange={e => setTitle(e.target.value)} />
    {remoteHost && <RemoteRepositoryBrowser repositories={repositories.data ?? []} repositoryId={remoteRepoId}
      onRepository={setRemoteRepoId} subdir={storySubdir} onSubdir={setStorySubdir} loading={repositories.isPending}
      error={repositories.error ? 'Unable to load repositories. Reconnect your Git account if needed.' : undefined} />}
    {sourceKind === 'local' && <>
      <Label htmlFor="local-repo-path">Absolute repository path</Label>
      <Input id="local-repo-path" required value={repoPath} onChange={e => setRepoPath(e.target.value)} placeholder="/home/author/my-story" />
      <Label htmlFor="local-story-subdir">Story subdirectory (optional)</Label>
      <Input id="local-story-subdir" value={storySubdir} onChange={e => setStorySubdir(e.target.value)} placeholder="story" />
    </>}
    <div className="actions"><Button type="submit" disabled={busy || !ready}>{busy ? 'Saving…' : 'Create'}</Button>
      <Button type="button" variant="ghost" disabled={busy} onClick={onCancel}>Cancel</Button></div>
  </form>
}
