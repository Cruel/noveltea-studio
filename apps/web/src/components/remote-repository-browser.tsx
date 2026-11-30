import { GitProviderIcon } from './git-provider-icon'
import { PanelSkeleton } from './ui/panel-skeleton'
import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { GitProvider } from '../lib/auth-config'
import type { RemoteRepository } from '../lib/git-hosting.server'
import { Button } from './ui/button'
import { Input } from './ui/input'
import { Field, FieldLabel, FieldTitle } from './ui/field'
import { RadioGroup, RadioGroupItem } from './ui/radio-group'
import { Card, CardContent } from './ui/card'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select'
import { Alert, AlertDescription } from './ui/alert'

export type StorySource = 'managed' | 'local' | GitProvider
export const sourceLabels = { managed: 'Studio-managed repository', local: 'Connect local Git repository', github: 'GitHub', gitlab: 'GitLab' }

export function StorySourcePicker({ value, local, hosts, onChange }: {
  value: StorySource; local: boolean; hosts: GitProvider[]; onChange: (source: StorySource) => void
}) {
  const sources: StorySource[] = ['managed', ...(local ? ['local' as const] : []), ...hosts]
  return <Field><FieldTitle id="story-source-label">Source</FieldTitle><RadioGroup aria-labelledby="story-source-label" value={value}
    onValueChange={source => { if (sources.includes(source as StorySource)) onChange(source as StorySource) }}>
    {sources.map(source => <Field key={source} orientation="horizontal">
      <RadioGroupItem id={'story-source-' + source} value={source} /><FieldLabel htmlFor={'story-source-' + source}>{(source === 'github' || source === 'gitlab') && <GitProviderIcon provider={source} />}{sourceLabels[source]}</FieldLabel>
    </Field>)}
  </RadioGroup></Field>
}

export function RemoteRepositoryBrowser({ repositories, repositoryId, onRepository, subdir, onSubdir, loading, error }: {
  repositories: RemoteRepository[]; repositoryId: string; onRepository: (id: string) => void
  subdir: string; onSubdir: (path: string) => void; loading: boolean; error?: string
}) {
  return <div className="grid gap-2">
    <FieldTitle id="repository-label">Repository</FieldTitle>
    {loading ? <PanelSkeleton label="Loading repositories…" /> : error ? <Alert variant="destructive"><AlertDescription>{error} <a href="/accounts">Connected Git Accounts</a></AlertDescription></Alert>
      : repositories.length ? <Select items={repositories.map(repo => ({ value: repo.id, label: repo.fullName }))}
        value={repositoryId || null} onValueChange={id => { if (id !== null) onRepository(id) }}>
        <SelectTrigger className="w-full min-w-0" aria-labelledby="repository-label"><SelectValue placeholder="Choose a repository" /></SelectTrigger>
        <SelectContent alignItemWithTrigger={false}>
          {repositories.map(repo => <SelectItem key={repo.id} value={repo.id}>{repo.fullName}</SelectItem>)}
        </SelectContent>
      </Select> : <p>No writable repositories available. Check your connected account and app permissions.</p>}
    <Field><FieldLabel htmlFor="remote-story-subdir">Story subdirectory</FieldLabel>
      <Input id="remote-story-subdir" required value={subdir} onChange={e => onSubdir(e.target.value)} placeholder="story" /></Field>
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
  return <Card size="sm"><CardContent><form className="grid gap-3" onSubmit={event => {
    event.preventDefault()
    if (!ready || busy) return
    onCreate(sourceKind === 'managed' ? { title, sourceKind }
      : sourceKind === 'local' ? { title, sourceKind, repoPath, storySubdir } : { title, sourceKind, remoteRepoId, storySubdir })
  }}>
    <StorySourcePicker value={sourceKind} local={local} hosts={hosts} onChange={changeSource} />
    <Field><FieldLabel htmlFor="new-story-title">Title</FieldLabel>
    <Input id="new-story-title" autoFocus required maxLength={200} value={title} onChange={e => setTitle(e.target.value)} /></Field>
    {remoteHost && <RemoteRepositoryBrowser repositories={repositories.data ?? []} repositoryId={remoteRepoId}
      onRepository={setRemoteRepoId} subdir={storySubdir} onSubdir={setStorySubdir} loading={repositories.isPending}
      error={repositories.error ? 'Unable to load repositories. Reconnect your Git account if needed.' : undefined} />}
    {sourceKind === 'local' && <>
      <Field><FieldLabel htmlFor="local-repo-path">Absolute repository path</FieldLabel>
      <Input id="local-repo-path" required value={repoPath} onChange={e => setRepoPath(e.target.value)} placeholder="/home/author/my-story" /></Field>
      <Field><FieldLabel htmlFor="local-story-subdir">Story subdirectory (optional)</FieldLabel>
      <Input id="local-story-subdir" value={storySubdir} onChange={e => setStorySubdir(e.target.value)} placeholder="story" /></Field>
    </>}
    <div className="actions"><Button type="submit" disabled={busy || !ready}>{busy ? 'Saving…' : 'Create'}</Button>
      <Button type="button" variant="ghost" disabled={busy} onClick={onCancel}>Cancel</Button></div>
  </form></CardContent></Card>
}
