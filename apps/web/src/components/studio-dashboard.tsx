import { useEffect, useState, type ReactNode } from 'react'
import { Link, useNavigate } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowRight, BookOpen, Clock, GitBranch, Plus } from 'lucide-react'
import { createStory, getDashboard, getRepositoryCatalog } from '../lib/studio.functions'
import { Button } from './ui/button'
import { Dialog, DialogContent, DialogTitle } from './ui/dialog'
import { PanelSkeleton } from './ui/panel-skeleton'
import { NewStoryForm, sourceLabels, type StorySource } from './remote-repository-browser'
import { repositoryName } from './repository-catalog'
import { GitProviderIcon } from './git-provider-icon'

type Dashboard = Awaited<ReturnType<typeof getDashboard>>
type Thread = Dashboard['recent'][number]
type Attention = Dashboard['attention'][number]
const dashboardKey = ['dashboard'] as const
const rowClass = 'flex min-w-0 items-center gap-3 rounded-sm px-2 py-2 text-foreground no-underline hover:bg-muted/50 focus-visible:outline-2 focus-visible:outline-ring'

function DateTime({ value }: { value: string }) {
  // Deterministic across SSR and hydration; browser-local display can differ
  // across devices, so show the durable instant with an explicit UTC label.
  return <time dateTime={value} title={value}>{value.slice(0, 10)} {value.slice(11, 16)} UTC</time>
}

function Section({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return <section aria-label={title} className="min-w-0">
    <div className="mb-1 flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2">
      <h2 className="font-semibold">{title}</h2>{action}
    </div>
    {children}
  </section>
}

function Empty({ children }: { children: ReactNode }) {
  return <p className="px-2 py-3 text-sm text-muted-foreground">{children}</p>
}

function ThreadLink({ thread, children }: { thread: Thread; children: ReactNode }) {
  return <Link to="/stories/$storyId/$threadId" params={{ storyId: thread.storyId, threadId: thread.id }}
    preload={false} className={rowClass}>
    <GitBranch className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
    <span className="min-w-0 flex-1">
      <span className="block break-words font-medium">{thread.title}</span>
      <span className="block break-words text-xs text-muted-foreground">{thread.storyTitle}</span>
    </span>
    <span className="max-w-[50%] shrink-0 break-words text-right text-xs text-muted-foreground">{children}</span>
    <ArrowRight className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
  </Link>
}

function attentionLabel(thread: Attention) {
  if (thread.status === 'active') return 'Turn running'
  if (thread.status === 'interrupted') return 'Interrupted · resume Turn'
  if (thread.status === 'unavailable') return 'Status unavailable · inspect Thread'
  switch (thread.promptKind) {
    case 'question_set': return 'Answer Author questions'
    case 'foundation_approval': return 'Review Foundation'
    case 'protected_canon_approval': return 'Review Protected canon'
    case 'validation_escalation': return 'Resolve validation'
    case 'editorial_escalation': return 'Review editorial escalation'
    default: return 'Paused · resume Turn'
  }
}

function activityLabel(thread: Thread) {
  if (thread.publicationAt && thread.publicationAt === thread.lastActivityAt) return 'Publication ' + (thread.publicationPhase ?? 'updated')
  if (thread.messageAt && thread.messageAt === thread.lastActivityAt) {
    switch (thread.messageKind) {
      case 'author_prompt': return 'Author request'
      case 'author_response': return 'Author response'
      case 'turn_summary': return 'Turn settled'
      case 'system_notice': return 'Turn notice'
      default: return 'Thread message'
    }
  }
  return thread.updatedAt === thread.createdAt ? 'Thread created' : 'Thread updated'
}

function DashboardContent({ data }: { data: Dashboard }) {
  const attention = data.attention.filter(t => t.status !== 'active')
  const active = data.attention.filter(t => t.status === 'active')
  return <>
    <Section title="Needs attention">
      {attention.length ? <div className="divide-y divide-border">{attention.map(t => <ThreadLink key={t.id} thread={t}>
        <span className="font-medium text-foreground">{attentionLabel(t)}</span>
      </ThreadLink>)}</div> : <Empty>{data.moreCandidates ? 'No action found in the current summary.' : 'No Author questions or interrupted Turns requiring attention.'}</Empty>}
      {data.moreCandidates && <p role="status" className="px-2 py-2 text-xs text-muted-foreground">Showing status for the 40 most recently active candidate Threads. Open a Story to inspect its other Threads.</p>}
    </Section>
    <Section title="Active Threads">
      {active.length ? <div className="divide-y divide-border">{active.map(t => <ThreadLink key={t.id} thread={t}><span className="font-medium text-foreground">{attentionLabel(t)}</span></ThreadLink>)}</div>
        : <Empty>{data.moreCandidates ? 'No running Turns found in the current summary.' : 'No Turns running.'}</Empty>}
    </Section>
    <div className="grid min-w-0 gap-6 lg:grid-cols-2">
      <Section title="Recent Threads">
        {data.recent.length ? <div className="divide-y divide-border">{data.recent.map(t => <ThreadLink key={t.id} thread={t}>
          {t.lastAccessedAt ? <>Last opened <DateTime value={t.lastAccessedAt} /></> : 'No recorded access'}
        </ThreadLink>)}</div> : <Empty>No Threads yet.</Empty>}
        {data.recent.length > 0 && <p className="px-2 pt-2 text-xs text-muted-foreground">Up to 12 Threads, ordered by last access. Threads with no recorded access are listed last.</p>}
      </Section>
      <Section title="Recent activity">
        {data.activity.length ? <div className="divide-y divide-border">{data.activity.map(t => <ThreadLink key={t.id} thread={t}>
          <span className="block">{activityLabel(t)}</span>{t.lastActivityAt && <DateTime value={t.lastActivityAt} />}
        </ThreadLink>)}</div> : <Empty>No recorded Thread activity yet.</Empty>}
        {data.activity.length > 0 && <p className="px-2 pt-2 text-xs text-muted-foreground">Latest persisted activity per Thread, not workspace access.</p>}
      </Section>
      <Section title="Stories" action={<Link to="/stories" className="text-sm text-primary">View all</Link>}>
        {data.stories.length ? <div className="divide-y divide-border">{data.stories.map(s => <Link key={s.id} to="/stories/$storyId"
          params={{ storyId: s.id }} preload={false} className={rowClass}
          aria-description={sourceLabels[(s.sourceKind === 'remote' ? s.provider : s.sourceKind) as StorySource]}>
          <BookOpen className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="min-w-0 flex-1 break-words font-medium">{s.title}</span>
          <span className="max-w-[45%] text-right text-xs text-muted-foreground">{s.effectivelyArchived ? 'Archived' : sourceLabels[(s.sourceKind === 'remote' ? s.provider : s.sourceKind) as StorySource]}</span>
        </Link>)}</div> : <Empty>Create or connect a Story to begin.</Empty>}
        {data.moreStories && <p className="px-2 pt-2 text-xs text-muted-foreground">Showing 12 Stories. View all to browse your Story catalog.</p>}
      </Section>
      <Section title="Registered repositories" action={<Link to="/repos" className="text-sm text-primary">View all</Link>}>
        {data.repositories.length ? <div className="divide-y divide-border">{data.repositories.map(r => <Link key={r.id}
          to="/repos/$repositoryId" params={{ repositoryId: r.id }} preload={false} className={rowClass}>
          {r.provider && <GitProviderIcon provider={r.provider as 'github' | 'gitlab'} />}
          <span className="min-w-0 flex-1 break-all font-medium">{repositoryName(r)}</span>
          <span className="max-w-[45%] text-right text-xs text-muted-foreground">{r.archivedAt ? 'Archived' : r.sourceKind === 'remote'
            ? r.connectionState === 'connected' ? 'Git connected' : 'Git authorization needed'
            : r.sourceKind === 'local' ? 'Local' : 'Managed'}</span>
        </Link>)}</div> : <Empty>No registered repositories. <Link to="/repos/add" className="text-primary">Add a repository</Link> or create a managed Story.</Empty>}
        {data.repositories.some(r => r.sourceKind === 'remote') && <p className="px-2 pt-2 text-xs text-muted-foreground">Remote status is last known. Retained Stories remain available offline.</p>}
      </Section>
    </div>
  </>
}

export function StudioDashboard() {
  const client = useQueryClient()
  const navigate = useNavigate()
  const query = useQuery({ queryKey: dashboardKey, queryFn: ({ signal }) => getDashboard({ signal }), staleTime: 0 })
  const [creating, setCreating] = useState(false)
  const [connected, setConnected] = useState(false)
  const repositories = useQuery({ queryKey: ['repository-catalog'], queryFn: () => getRepositoryCatalog(), enabled: creating, staleTime: 0 })
  const create = useMutation({
    mutationFn: async (data: Parameters<typeof createStory>[0]['data']) => {
      const result = await createStory({ data })
      if (!result.ok) throw new Error(result.error)
      return result
    },
    onSuccess: async story => {
      setCreating(false)
      await Promise.all([client.invalidateQueries({ queryKey: ['workspace'] }), client.invalidateQueries({ queryKey: ['registered-stories'] }), client.invalidateQueries({ queryKey: ['repository-catalog'] }),
        client.invalidateQueries({ queryKey: ['repository-detail'] }), client.invalidateQueries({ queryKey: dashboardKey, refetchType: 'none' })])
      await navigate({ to: '/stories/$storyId', params: { storyId: story.id } })
    },
  })
  // Subscribe after the first successful read; ready/reconnect closes the
  // snapshot-to-subscription gap. Only invalidations are streamed, not content.
  const hasData = !!query.data
  useEffect(() => {
    if (!hasData) return
    const source = new EventSource('/api/dashboard/stream')
    const refresh = () => void client.invalidateQueries({ queryKey: dashboardKey })
    const ready = () => { setConnected(true); refresh() }
    source.addEventListener('ready', ready)
    source.addEventListener('changed', refresh)
    source.onerror = () => setConnected(false)
    return () => source.close()
  }, [client, hasData])
  return <main aria-label="Dashboard" className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6">
    <div className="mx-auto grid w-full max-w-5xl content-start gap-6">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0"><h1 className="text-xl font-semibold">Dashboard</h1><p className="text-sm text-muted-foreground">Continue your Stories and review work that needs your attention.</p></div>
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="outline" disabled={query.isFetching} onClick={() => void query.refetch()}><Clock /> Refresh</Button>
          <Button size="sm" onClick={() => { create.reset(); setCreating(true) }}><Plus />New Story</Button>
        </div>
      </header>
      {query.isPending ? <PanelSkeleton label="Loading Dashboard…" /> : <>
        {query.isError && <p role="alert" className="text-sm text-destructive">Unable to {query.data ? 'refresh' : 'load'} Dashboard. Check Studio connectivity and retry.</p>}
        {query.data && <>
          {!connected && <p role="status" className="text-xs text-muted-foreground">Live updates unavailable or connecting. Refresh to check current status.</p>}
          <DashboardContent data={query.data} />
        </>}
      </>}
    </div>
    <Dialog open={creating} onOpenChange={open => { if (!open && !create.isPending) setCreating(false) }}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg" showCloseButton={!create.isPending}>
        <DialogTitle>New Story</DialogTitle>
        {create.isError && <p role="alert" className="text-destructive">{create.error instanceof Error ? create.error.message : 'Unable to create Story. Check the selected Repository and retry.'}</p>}
        {repositories.isPending ? <PanelSkeleton label="Loading repositories…" /> : repositories.isError
          ? <p role="alert">Unable to load repositories. <button onClick={() => void repositories.refetch()}>Retry</button></p>
          : <NewStoryForm repositories={repositories.data} busy={create.isPending} onCancel={() => setCreating(false)} onCreate={data => create.mutate(data)} />}
      </DialogContent>
    </Dialog>
  </main>
}
