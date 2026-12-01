import { useState } from 'react'
import { createFileRoute, Link, redirect } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { BookOpen } from 'lucide-react'
import { getAuthStatus } from '../lib/auth.functions'
import { listStoryCatalog } from '../lib/studio.functions'
import { StudioShell } from '../components/studio-shell'
import { sourceLabels } from '../components/remote-repository-browser'
import { Button } from '../components/ui/button'
import { Input } from '../components/ui/input'
import { PanelSkeleton } from '../components/ui/panel-skeleton'

export const Route = createFileRoute('/stories/')({
  beforeLoad: async ({ location }) => {
    const status = await getAuthStatus()
    if (!status.user) throw redirect({ to: '/login', search: { returnTo: location.pathname } })
    return { user: status.user, authMode: status.mode }
  },
  component: Stories,
})

function Stories() {
  const { user, authMode } = Route.useRouteContext()
  const query = useQuery({ queryKey: ['registered-stories'], queryFn: () => listStoryCatalog(), staleTime: 0 })
  const [showArchives, setShowArchives] = useState(false)
  const [search, setSearch] = useState('')
  const visible = query.data?.filter(story => (showArchives || !story.effectivelyArchived) &&
    (story.title + ' ' + story.storySubdir).toLowerCase().includes(search.trim().toLowerCase())) ?? []
  return <StudioShell user={user} authMode={authMode}><main className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6">
    <div className="mx-auto grid max-w-3xl gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2"><h1 className="text-xl font-semibold">Stories</h1><Link to="/" className="text-primary">Dashboard</Link></div>
      <div className="flex flex-wrap items-center gap-2">
        <Input aria-label="Search Stories" placeholder="Search Stories" value={search} onChange={event => setSearch(event.target.value)} className="min-w-0 flex-1" />
        <Button size="sm" variant="ghost" aria-pressed={showArchives} onClick={() => setShowArchives(value => !value)}>{showArchives ? 'Hide archives' : 'Show archives'}</Button>
      </div>
      {query.isPending ? <PanelSkeleton label="Loading Stories…" /> : query.isError ? <p role="alert">Unable to load Stories. <button onClick={() => void query.refetch()}>Retry</button></p> :
        <div className="divide-y divide-border">
          {!visible.length && <p className="py-4 text-muted-foreground">{search.trim() ? 'No matching Stories.' : 'No Stories to display. Create or import a Story from the Dashboard or a Repository.'}</p>}
          {visible.map(story => <Link key={story.id} to="/stories/$storyId" params={{ storyId: story.id }} preload={false} className="flex items-center gap-3 py-3 text-foreground no-underline hover:bg-muted/50">
            <BookOpen className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="min-w-0 flex-1"><span className="block break-words font-medium">{story.title}</span><span className="block break-all text-xs text-muted-foreground">{story.storySubdir || 'Repository root'}</span></span>
            <span className="text-right text-xs text-muted-foreground">{story.effectivelyArchived ? 'Archived' : sourceLabels[story.sourceKind]}</span>
          </Link>)}
        </div>}
    </div>
  </main></StudioShell>
}
