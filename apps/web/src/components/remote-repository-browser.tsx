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
    {loading ? <p role="status">Loading repositories…</p> : error ? <Alert variant="destructive"><AlertDescription>{error} <a href="/accounts">Connected Git Accounts</a></AlertDescription></Alert>
      : repositories.length ? <div role="group" aria-label="Repositories" className="grid max-h-48 gap-1 overflow-y-auto">
        {repositories.map(repo => <Button type="button" key={repo.id} variant={repositoryId === repo.id ? 'default' : 'outline'}
          aria-pressed={repositoryId === repo.id} className="justify-start" onClick={() => onRepository(repo.id)}>{repo.fullName}</Button>)}
      </div> : <p>No writable repositories available. Check your connected account and app permissions.</p>}
    <Label htmlFor="remote-story-subdir">Story subdirectory</Label>
    <Input id="remote-story-subdir" required value={subdir} onChange={e => onSubdir(e.target.value)} placeholder="story" />
  </div>
}
