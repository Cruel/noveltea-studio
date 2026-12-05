import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { FileText, Network } from 'lucide-react'
import { SafeMarkdown, splitMarkdownFrontmatter } from './safe-markdown'
import { Alert } from './ui/alert'
import { Badge } from './ui/badge'
import { Button } from './ui/button'
import { PanelSkeleton } from './ui/panel-skeleton'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select'
import { getStoryScenes } from '../lib/studio.functions'
import { FULL_READING_SEQUENCE, sceneRequestLimit, type Catalog, type DurationRange, type StoryRecord, type StoryRoute, type StoryScenes } from '../lib/story-inspector'

export function formatDuration(range: DurationRange | null): string {
  if (!range || !Number.isFinite(range.min_minutes) || !Number.isFinite(range.max_minutes)) return 'Unknown'
  return range.min_minutes === range.max_minutes ? String(range.min_minutes) : `${range.min_minutes}–${range.max_minutes}`
}

const fullLabel = 'Full Chronological Sequence'
const humanize = (id: string) => id.replace(/[-_]+/g, ' ')
const active = (record: StoryRecord) => record.status !== 'superseded'

function routeOptions(catalog: Catalog) {
  const events = catalog.records.filter(record => record.type === 'event' && active(record))
  const counts = new Map<string, number>()
  for (const route of catalog.routes) for (const id of new Set(route.completedEvents))
    counts.set(id, (counts.get(id) ?? 0) + 1)
  // Native state gives Choice Point outcomes; native execution histories give
  // the optional Events (completion is not a typed state predicate).
  const optional = events.filter(event => counts.has(event.id) && counts.get(event.id) !== catalog.routes.length)
  const labels = catalog.routes.map(route => {
    const completed = new Set(route.completedEvents)
    const summary = route.choiceOutcomes.map(choice => choice.summary)
    summary.push(...optional.map(event => (completed.has(event.id) ? 'Includes ' : 'Skips ') + event.title))
    return summary.join(' · ')
  })
  const branchGroups = new Map<string, { size: number; counts: Map<string, number> }>()
  for (const [index, route] of catalog.routes.entries()) {
    const summary = labels[index]!
    const group = branchGroups.get(summary) ?? { size: 0, counts: new Map<string, number>() }
    group.size++
    for (const branch of new Set(route.chosenBranches)) group.counts.set(branch, (group.counts.get(branch) ?? 0) + 1)
    branchGroups.set(summary, group)
  }
  const eventsById = new Map(events.map(event => [event.id, event]))
  return [
    ...catalog.routes.map((route, index) => {
      const summary = labels[index]!
      const group = branchGroups.get(summary)!
      const branchSummary = !summary || group.size > 1
        ? route.chosenBranches.filter(id => group.size > 1
          ? group.counts.get(id) !== group.size
          : eventsById.get(id.split('#')[0]!)?.hasBranchAlternatives).map(id => {
          const [event, branch] = id.split('#')
          return (eventsById.get(event!)?.title ?? event) + ': ' + humanize(branch ?? '')
        }).join(' · ') : ''
      const label = [summary, branchSummary].filter(Boolean).join(' · ') || 'Unbranched execution'
      return { value: route.id, label, details: `${route.wordCount ?? 'Unknown'} words · ${formatDuration(route.totalMinutes)} min` }
    }),
    { value: FULL_READING_SEQUENCE, label: fullLabel, details: `${catalog.totalWordCount ?? 'Unknown'} words` },
  ]
}

type Scene = { kind: 'scene'; record: StoryRecord; events: StoryRecord[]; branches: string[] }
type Beat = { kind: 'beat'; record: StoryRecord }
type Chapter = { headings: StoryRecord[]; entries: (Scene | Beat)[]; unplaced?: boolean }

function manuscript(catalog: Catalog, route?: StoryRoute) {
  const records = catalog.records.filter(active)
  const byId = new Map(records.map(record => [record.id, record]))
  const byType = (type: string) => records.filter(record => record.type === type)
  const events = route ? route.completedEvents.flatMap(id => {
    const event = byId.get(id)
    return event?.type === 'event' ? [event] : []
  }) : byType('event')
  const eventOrder = new Map(events.map((event, index) => [event.id, index]))
  const contents = route ? route.authoredContentIds.flatMap(id => {
    const content = byId.get(id)
    return content?.type === 'authored-content' ? [content] : []
  }) : byType('authored-content')
  const milestones = route ? route.milestones.map(m => ({ record: byId.get(m.milestoneId), events: m.events }))
    : byType('milestone').map(record => ({ record, events: record.fulfillment?.any_of.flat() ?? [] }))
  const chosenByEvent = new Map<string, string[]>()
  for (const branch of route?.chosenBranches ?? []) {
    const [id, stepBranch] = branch.split('#')
    if (!id || !stepBranch || !byId.get(id)?.hasBranchAlternatives) continue
    const list = chosenByEvent.get(id) ?? []
    list.push(stepBranch)
    chosenByEvent.set(id, list)
  }
  const sceneStarts = new Map<string, number>()
  const scenesAt = new Map<number, Scene[]>()
  const unplaced: Scene[] = []
  const seenPaths = new Set<string>()
  for (const record of contents) {
    const linked = [...new Set(record.events ?? [])].flatMap(id => {
      const event = byId.get(id)
      return event && eventOrder.has(id) ? [event] : []
    }).sort((a, b) => eventOrder.get(a.id)! - eventOrder.get(b.id)!)
    if (seenPaths.has(record.path)) continue
    seenPaths.add(record.path)
    const scene: Scene = { kind: 'scene', record, events: linked, branches: linked.flatMap(event =>
      (chosenByEvent.get(event.id) ?? []).map(branch => linked.length > 1 ? event.title + ': ' + branch : branch)) }
    const first = linked[0] && eventOrder.get(linked[0].id)
    if (first === undefined) unplaced.push(scene)
    else {
      for (const event of linked) sceneStarts.set(event.id, Math.min(first, sceneStarts.get(event.id) ?? first))
      const list = scenesAt.get(first) ?? []
      list.push(scene)
      scenesAt.set(first, list)
    }
  }
  // A chapter starts where its first linked prose actually appears, not at
  // the later Event which fulfills the Milestone. Overlapping chapters share
  // a heading group rather than moving or repeating prose out of native order.
  const appearance = new Map(events.map((event, index) => [event.id, sceneStarts.get(event.id) ?? index]))
  const anchors = milestones.flatMap(({ record, events: ids }) => {
    const first = earliest(ids, appearance)
    return record && first !== undefined ? [{ record, first }] : []
  })
  for (let i = anchors.length - 2; i >= 0; i--) anchors[i]!.first = Math.min(anchors[i]!.first, anchors[i + 1]!.first)
  const headings = new Map<number, StoryRecord[]>()
  for (const { record, first } of anchors) {
    const list = headings.get(first) ?? []
    list.push(record)
    headings.set(first, list)
  }
  const chapters: Chapter[] = []
  let current: Chapter = { headings: [], entries: [] }
  const flush = () => { if (current.headings.length || current.entries.length) chapters.push(current) }
  for (const [index, event] of events.entries()) {
    const milestoneHeadings = headings.get(index)
    if (milestoneHeadings) {
      flush()
      current = { headings: milestoneHeadings, entries: [] }
    }
    current.entries.push(...(scenesAt.get(index) ?? []))
    if (!sceneStarts.has(event.id)) current.entries.push({ kind: 'beat', record: event })
  }
  flush()
  if (unplaced.length) chapters.push({ headings: [], entries: unplaced, unplaced: true })
  const paths = chapters.flatMap(chapter => chapter.entries.flatMap(entry => entry.kind === 'scene' ? [entry.record.path] : []))
  return { chapters, paths, chronologyUnavailable: !route && events.some(event => typeof event.chronologyLayer !== 'number'), titles: new Map(records.map(record => [record.id, record.title])) }
}

function earliest(ids: readonly string[], order: ReadonlyMap<string, number>) {
  let first: number | undefined
  for (const id of ids) {
    const position = order.get(id)
    if (position !== undefined && (first === undefined || position < first)) first = position
  }
  return first
}

type SceneRequest = { threadId: string; revision: string; paths: string[] }
type ReaderProps = {
  threadId: string; catalog?: Catalog; routeId?: string
  onRouteChange: (id: string) => void
  onOpenFile: (record: StoryRecord) => void
  onFocusGraph: (record: StoryRecord) => void
  loadScenes?: (request: SceneRequest) => Promise<StoryScenes>
}
const requestScenes = (data: SceneRequest) => getStoryScenes({ data })

export function StoryReader({ threadId, catalog, routeId, onRouteChange, onOpenFile, onFocusGraph, loadScenes = requestScenes }: ReaderProps) {
  const route = routeId === FULL_READING_SEQUENCE ? undefined : catalog?.routes.find(candidate => candidate.id === routeId) ?? catalog?.routes[0]
  const stale = routeId && routeId !== FULL_READING_SEQUENCE && !catalog?.routes.some(candidate => candidate.id === routeId)
  const plan = useMemo(() => catalog && manuscript(catalog, route), [catalog, route])
  const options = useMemo(() => catalog ? routeOptions(catalog) : [], [catalog])
  const limit = plan && sceneRequestLimit(plan.paths)
  const scenes = useQuery({
    queryKey: ['story-scenes', threadId, catalog?.revision, plan?.paths],
    queryFn: async () => {
      const result = await loadScenes({ threadId, revision: catalog!.revision, paths: plan!.paths })
      if (result.revision !== catalog!.revision || result.scenes.length !== plan!.paths.length ||
          result.scenes.some((scene, index) => scene.path !== plan!.paths[index]))
        throw new Error('Story scene response does not match the requested revision and files.')
      return result
    },
    enabled: Boolean(plan?.paths.length && !limit),
    staleTime: Infinity, retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false,
  })
  const markdown = useMemo(() => new Map(scenes.data?.scenes.map(scene => [scene.path, splitMarkdownFrontmatter(scene.markdown).body])), [scenes.data])
  if (!catalog || !plan) return <PanelSkeleton label="Loading Story routes…" />
  const actions = (record: StoryRecord, event?: StoryRecord) => <span className="flex shrink-0">
    <Button size="icon-sm" variant="ghost" title="Open in Files" aria-label={'Open in Files: ' + record.title} onClick={() => onOpenFile(record)}><FileText /></Button>
    <Button size="icon-sm" variant="ghost" title="Focus in Graph" aria-label={'Focus in Graph: ' + (event ?? record).title} onClick={() => onFocusGraph(event ?? record)}><Network /></Button>
  </span>
  return <div className="min-w-0">
    <div className="sticky top-0 z-10 bg-background border-b border-border p-2 grid gap-[5px] text-xs">
      <Select items={options} value={route?.id ?? FULL_READING_SEQUENCE} onValueChange={value => { if (value) onRouteChange(value) }}>
        <SelectTrigger aria-label="Reading route" className="w-full min-w-0"><SelectValue /></SelectTrigger>
        <SelectContent alignItemWithTrigger={false}>{options.map(option => <SelectItem key={option.value} value={option.value} className="[&>span:first-child]:min-w-0 [&>span:first-child]:shrink [&>span:first-child]:whitespace-normal">
          <span className="min-w-0 whitespace-normal wrap-anywhere">{option.label}<small className="block text-muted-foreground text-[12px]">{option.details}</small></span>
        </SelectItem>)}</SelectContent>
      </Select>
      <p className="text-muted-foreground text-[12px]">{route ? `${route.wordCount ?? 'Unknown'} authored words · ${formatDuration(route.totalMinutes)} min` : `${catalog.totalWordCount ?? 'Unknown'} authored words · Whole Story overview`}</p>
      {stale && <Alert>This reading route is no longer available. Showing {route ? 'the first witnessed route' : fullLabel}.</Alert>}
      {!catalog.routes.length && <p className="p-1.5 text-muted-foreground text-[12px]">No witnessed Story routes yet. Reading the full sequence.</p>}
      {plan.chronologyUnavailable && <p className="p-1.5 text-muted-foreground text-[12px]">Native chronology is incomplete; some Events have no confirmed position.</p>}
    </div>
    <div className="max-w-[76ch] mx-auto px-[clamp(12px,3vw,32px)] pt-4 pb-8 grid gap-[22px]">
      {limit && <Alert variant="destructive">{limit}</Alert>}
      {scenes.error && <Alert variant="destructive">Unable to load scenes for this revision. <Button size="xs" variant="outline" disabled={scenes.isFetching} onClick={() => void scenes.refetch()}>Retry</Button></Alert>}
      {plan.paths.length > 0 && !limit && scenes.isPending && <PanelSkeleton label="Loading Story manuscript…" />}
      {!plan.chapters.length && <p className="p-1.5 text-muted-foreground text-[12px]">No Events or authored scenes yet.</p>}
      {plan.chapters.map((chapter, index) => <section className="grid gap-4 min-w-0" key={index}>
        {chapter.headings.length ? chapter.headings.map(heading => <h2 className="text-[19px] font-[650] wrap-anywhere border-b border-border pb-1.5" key={heading.id}>{heading.title}</h2>)
          : <h2 className="text-[19px] font-[650] wrap-anywhere border-b border-border pb-1.5">{chapter.unplaced ? 'Chronology unavailable' : 'Other Events'}</h2>}
        {chapter.entries.map(entry => entry.kind === 'scene' ? <article className="reader-scene" key={entry.record.path}>
          <header className="flex items-center gap-1 justify-between"><h3 className="min-w-0 text-[13px] text-muted-foreground font-semibold wrap-anywhere">{entry.record.title}</h3>{actions(entry.record, entry.events[0])}</header>
          {!!entry.branches.length && <div className="reader-branches flex flex-wrap items-center gap-[5px] text-[12px] my-1 [&_[data-slot=badge]]:max-w-full [&_[data-slot=badge]]:whitespace-normal [&_[data-slot=badge]]:h-auto [&_[data-slot=badge]]:wrap-anywhere" aria-label="Active branches"><span className="text-muted-foreground text-[12px]">Active branches</span>{entry.branches.map(branch => <Badge key={branch} variant="secondary">{branch}</Badge>)}</div>}
          {markdown.has(entry.record.path) && <SafeMarkdown>{markdown.get(entry.record.path)!}</SafeMarkdown>}
        </article> : <article className="grid gap-1.5 px-[11px] py-[9px] bg-muted rounded-md wrap-anywhere text-[13px]" key={entry.record.id}>
          <header className="flex items-center gap-1 justify-between"><h3 className="min-w-0 text-[13px] text-muted-foreground font-semibold wrap-anywhere">{entry.record.title}</h3>{actions(entry.record)}</header>
          <div className="flex flex-wrap gap-1"><Badge variant="outline">Unwritten Event</Badge><Badge variant="secondary">{entry.record.status}</Badge></div>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2.5 gap-y-1"><dt className="text-muted-foreground">Participants</dt><dd>{entry.record.participants?.map(id => plan.titles.get(id) ?? id).join(', ') || 'None specified'}</dd>
            <dt className="text-muted-foreground">Consequences</dt><dd>{entry.record.consequences?.length ? <ul className="list-disc pl-4">{entry.record.consequences.map((text, i) => <li key={i}>{text}</li>)}</ul> : 'None specified'}</dd></dl>
        </article>)}
      </section>)}
    </div>
  </div>
}
