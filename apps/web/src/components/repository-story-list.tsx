import type { ReactNode } from 'react'
import type { StoryDiscovery, StoryImportSelection } from '../lib/story-discovery'
import { Button } from './ui/button'

type RegisteredStory = { id: string; title: string; storySubdir: string; archivedAt: string | null }

const messages = {
  incomplete: 'Discovery is incomplete. More Story candidates may exist.',
  denied: 'Remote discovery denied. Check or reauthorize the bound Git connection.',
  'rate-limited': 'Git host rate limit reached. Retry later.',
  unavailable: 'Remote discovery unavailable. Check the default branch and Git connection.',
  stale: 'The default-branch revision or Repository binding changed. Refresh discovery.',
}

export function RepositoryStoryList({ stories, discovery, busy, onContinue, onRefresh, renderOpen, onImport }: {
  stories: RegisteredStory[]
  discovery: StoryDiscovery | null
  busy: boolean
  onContinue: (commit: string) => void
  onRefresh: () => void
  onImport?: (selection: StoryImportSelection) => void
  renderOpen: (story: RegisteredStory) => ReactNode
}) {
  const registered = new Set(stories.map(s => s.storySubdir))
  const candidates = (discovery?.candidates ?? []).filter(c => !registered.has(c.path))
  const rows = [
    ...stories.map(story => ({ path: story.storySubdir, story, candidate: null })),
    ...candidates.map(candidate => ({ path: candidate.path, story: null, candidate })),
  ].sort((a, b) => a.path.localeCompare(b.path))
  return <section className="grid gap-2">
    <h2 className="font-semibold">Stories</h2>
    {discovery?.commit && <p className="text-xs text-muted-foreground break-all">Default branch: {discovery.branch} · revision {discovery.commit}</p>}
    {discovery && discovery.status !== 'complete' && <div className="grid gap-2">
      <p role="alert" className="text-sm text-muted-foreground">{messages[discovery.status]}</p>
      <div><Button variant="outline" size="sm" disabled={busy}
        onClick={() => discovery.canContinue && discovery.commit ? onContinue(discovery.commit) : onRefresh()}>
        {discovery.canContinue ? 'Continue discovery' : 'Retry discovery'}
      </Button></div>
    </div>}
    {rows.length === 0 && (!discovery || discovery.status === 'complete') && <p className="text-muted-foreground">
      {discovery ? 'No registered Stories or detected Story candidates.' : 'No Stories registered in this repository yet.'}
    </p>}
    {rows.map(row => <div key={row.story?.id ?? 'candidate:' + row.path} className="flex items-center justify-between gap-3 py-2 border-b last:border-0">
      <div className="min-w-0">
        {row.story && <p>{row.story.title}{row.story.archivedAt ? ' (Archived)' : ''}</p>}
        <p className="break-all text-sm text-muted-foreground">{row.path || '/'}</p>
        {row.candidate && <p className="text-xs text-muted-foreground">Detected from record paths only · not validated</p>}
      </div>
      {row.story ? renderOpen(row.story) : row.candidate?.selection
        ? <Button size="sm" variant="outline" disabled={busy || !onImport} onClick={() => onImport?.(row.candidate!.selection!)}>Import</Button>
        : <span className="text-xs text-muted-foreground text-right">{row.path ? 'Unsupported Story directory' : 'Root-level import unsupported'}</span>}
    </div>)}
  </section>
}
