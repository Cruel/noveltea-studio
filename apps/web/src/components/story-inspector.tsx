import { PanelSkeleton } from './ui/panel-skeleton'
import { useEffect, useMemo, useRef, useState } from 'react'
import { SafeMarkdown, splitMarkdownFrontmatter } from './safe-markdown'
import { StoryReader, formatDuration } from './story-reader'
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query'
import { ChevronRight, Network, FolderTree, RotateCcw } from 'lucide-react'
import { Collapsible } from '@base-ui/react/collapsible'
import { Badge } from './ui/badge'
import { Alert } from './ui/alert'
import { Button } from './ui/button'
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from './ui/select'
import { CheckpointTimeline } from './checkpoint-timeline'
import { StoryRelationshipGraph } from './story-relationship-graph'
import { Tabs, TabsContent, TabsList, TabsTrigger } from './ui/tabs'
import { inspectorTab, searchTab, type InspectorNavigation } from '../lib/inspector-navigation'
import type { ThreadView } from '../lib/turn-service'
import { getStagedDiff, getThreadView, postFork, postResume } from '../lib/turn-client'
import { getStoryCatalog, getStoryDiff, getStoryFile, getStoryCheckpoints, getStoryHistory } from '../lib/studio.functions'
import { subscribeThreadEvents, threadEventRefreshesView } from '../lib/thread-events'
import { applyInspectorEvent, inspectorEventRefreshesCatalog, recordHighlights, snapshotActivity, type Activity, type Catalog, type InspectorTab, type TraceHighlight, type Highlight, type StoryDiff, type StoryFile, type StoryRecord } from '../lib/story-inspector'

const groups: Record<string, string> = {
  'creative-direction': 'Creative Direction', arc: 'Arcs', milestone: 'Milestones', character: 'Characters',
  'world-entity': 'World Entities', event: 'Events', 'choice-point': 'Choice Points', puzzle: 'Puzzles', 'authored-content': 'Authored Content',
  fact: 'Facts', relationship: 'Relationships', revelation: 'Revelations', 'narrative-position': 'Narrative Positions',
}
export type { InspectorSelection, TraceHighlight } from '../lib/story-inspector'

function Disclosure({ title, children, defaultOpen = false }: { title: React.ReactNode; children: React.ReactNode; defaultOpen?: boolean }) {
  return <Collapsible.Root defaultOpen={defaultOpen} className="min-w-0">
    <Collapsible.Trigger className="group flex w-full items-center gap-1 rounded-md py-1 text-left font-medium wrap-anywhere hover:bg-muted">
      <ChevronRight className="size-4 shrink-0 group-data-[panel-open]:rotate-90" />{title}
    </Collapsible.Trigger>
    <Collapsible.Panel className="min-w-0">{children}</Collapsible.Panel>
  </Collapsible.Root>
}
const highlightClasses = { working: 'bg-working-bg text-working', staged: 'bg-staged-bg text-staged', verified: 'bg-verified-bg text-verified' }

export function Outline({ catalog, highlights, open, traceHighlight, onFocusGraph }: {
  catalog: Catalog; highlights: Record<string, Highlight>; open: (path: string) => void
  traceHighlight?: TraceHighlight; onFocusGraph?: (recordId: string) => void
}) {
  const records = catalog.records
  const arcs = records.filter(r => r.type === 'arc')
  const milestones = records.filter(r => r.type === 'milestone')
  const events = records.filter(r => r.type === 'event')
  const content = records.filter(r => r.type === 'authored-content')
  const bound = milestones.filter(r => typeof r.chronologyLayer === 'number')
  const planned = milestones.filter(r => r.chronologyLayer === null)
  const unavailable = milestones.filter(r => r.chronologyLayer === undefined)
  const byLink = (members: StoryRecord[], links: (record: StoryRecord) => string[] | undefined) => {
    const index = new Map<string, StoryRecord[]>()
    for (const record of members) for (const id of new Set(links(record))) {
      const list = index.get(id)
      if (list) list.push(record)
      else index.set(id, [record])
    }
    return index
  }
  const milestonesByArc = byLink(bound, r => r.arcs)
  const eventsByArc = byLink(events, r => r.arcs)
  const contentByEvent = byLink(content, r => r.events)
  const shown = new Set<string>()
  // Iterate native catalog order, never metadata link order or title order.
  const row = (r: StoryRecord, children?: React.ReactNode, milestoneLinks?: StoryRecord[]) => {
    shown.add(r.id)
    const highlight = highlights[r.id]
    const traced = traceHighlight && (traceHighlight.paths.includes(r.path) || traceHighlight.milestoneId === r.id)
    return <li key={r.id}>
      <div className="flex items-center min-w-0 gap-[3px] [&_[data-slot=badge]]:max-w-full [&_[data-slot=badge]]:text-ellipsis [&>button:first-child]:min-h-[26px] [&>button:first-child]:wrap-anywhere [&>button:first-child]:px-[5px] [&>button:first-child]:py-[3px] [&>button:first-child]:text-[13px]">
        <Button variant="ghost" className="h-auto min-w-0 flex-1 flex-wrap justify-start whitespace-normal text-left" onClick={() => open(r.path)}>
          <span className="min-w-0 flex-1 wrap-anywhere">{r.title}</span>
          <Badge variant="outline">{r.status}{r.wordCount === undefined ? '' : ' · ' + r.wordCount + ' words'}</Badge>
          {highlight && <Badge className={highlightClasses[highlight]}>{highlight}</Badge>}
          {traced && <Badge variant={traceHighlight.pinned ? 'default' : 'secondary'}>{traceHighlight.pinned ? 'Pinned trace' : 'Trace'}</Badge>}
        </Button>
        {typeof r.chronologyLayer === 'number' && <span className="text-muted-foreground text-[12px] shrink-0" title={'Chronology layer ' + r.chronologyLayer}>L{r.chronologyLayer}</span>}
        {onFocusGraph && <Button size="icon-sm" variant="ghost" aria-label={'Focus in Graph: ' + r.title} title="Focus in Graph" onClick={() => onFocusGraph(r.id)}><Network /></Button>}
      </div>
      {!!milestoneLinks?.length && <p className="pl-[5px] text-muted-foreground text-[12px] wrap-anywhere">Milestones: {milestoneLinks.map(m => m.title).join(' · ')}</p>}
      {children && <ul className="ml-2.5 pl-1.5 border-l border-border empty:hidden">{children}</ul>}
    </li>
  }
  const eventRow = (event: StoryRecord, milestoneLinks?: StoryRecord[]) =>
    row(event, (contentByEvent.get(event.id) ?? []).map(c => row(c)), milestoneLinks)
  // The native Event sequence is the spine. Nest a Milestone's Events only
  // when they form an exclusive contiguous run; otherwise keep them in
  // sequence and show their explicit Milestone links. No causal inference.
  const progressionRows = (members: StoryRecord[], ownEvents: StoryRecord[]) => {
    const links = byLink(members, m => m.fulfillment?.any_of.flat())
    const ownIds = new Set(ownEvents.map(e => e.id))
    const sequence = events.filter(e => ownIds.has(e.id) || links.has(e.id))
    const positions = new Map(sequence.map((e, i) => [e.id, i]))
    const anchors = members.map(m => {
      const indices = [...new Set(m.fulfillment?.any_of.flat() ?? [])]
        .flatMap(id => positions.has(id) ? [positions.get(id)!] : []).sort((a, b) => a - b)
      return { milestone: m, indices, start: indices[0] ?? sequence.length }
    })
    // Concurrent/overlapping Milestones can have different native tie-breaks
    // from Events. Keep their headers in native Milestone order as well.
    for (let i = anchors.length - 2; i >= 0; i--)
      anchors[i]!.start = Math.min(anchors[i]!.start, anchors[i + 1]!.start)
    const at = new Map<number, typeof anchors>()
    for (const anchor of anchors) {
      const list = at.get(anchor.start) ?? []
      list.push(anchor)
      at.set(anchor.start, list)
    }
    const rows: React.ReactNode[] = []
    for (let i = 0; i <= sequence.length; i++) {
      const headings = at.get(i) ?? []
      const single = headings.length === 1 ? headings[0] : undefined
      const run = single?.indices ?? []
      if (single && run.length && run.every((index, offset) =>
        index === i + offset && links.get(sequence[index]!.id)?.length === 1 && (!offset || !at.has(index)))) {
        rows.push(row(single.milestone, run.map(index => eventRow(sequence[index]!))))
        i += run.length - 1
        continue
      }
      rows.push(...headings.map(({ milestone }) => row(milestone)))
      const event = sequence[i]
      if (event) rows.push(eventRow(event, links.get(event.id)))
    }
    return rows
  }
  const arcRows = arcs.map(arc => row(arc, progressionRows(milestonesByArc.get(arc.id) ?? [], eventsByArc.get(arc.id) ?? [])))
  const otherProgression = progressionRows(bound.filter(m => !shown.has(m.id)), events.filter(e => !shown.has(e.id)))
  const otherContent = content.filter(c => !shown.has(c.id)).map(c => row(c))
  const referenceTypes = [...new Set([...Object.keys(groups), ...records.map(r => r.type)])]
    .filter(type => !['arc', 'milestone', 'event', 'authored-content'].includes(type))
  return <div className="story-inspector-body p-2 flex flex-col gap-1.5 min-w-0 [&>*]:shrink-0 [&_details_summary]:cursor-pointer [&_h3]:font-semibold [&_h3]:mb-1 story-outline text-[13px] [&_h3]:text-[12px] [&_h3]:text-muted-foreground [&_h3]:mt-1.5 [&_h3]:mb-0.5!">
    <details className="border-b border-border pb-1.5 [&_summary]:cursor-pointer [&_summary]:text-[12px] [&_summary]:leading-[1.8] [&_summary>*]:mr-1.5">
      <summary><Badge variant={catalog.valid ? 'secondary' : 'destructive'}>{catalog.valid ? 'Native validation passed' : 'Native validation reported issues'}</Badge>
        <span>{catalog.totalWordCount ?? 'Unknown'} authored words · {catalog.routes.length} routes · {catalog.diagnostics.length} diagnostics</span></summary>
      <div className="grid gap-1 px-2 py-1">
        {catalog.routes.map((route, i) => <div className="text-muted-foreground text-[12px]" key={route.id}>Route {i + 1}: {route.wordCount ?? 'Unknown'} words · {formatDuration(route.totalMinutes)} min</div>)}
        {Object.entries(catalog.readiness).map(([stage, status]) => <div key={stage} className="flex flex-wrap items-center gap-1"><span>{stage}</span><Badge variant="outline">{status} (design)</Badge><Badge variant="outline">{catalog.approvedReadiness[stage] ?? 'unknown'} (approved)</Badge></div>)}
        {catalog.diagnostics.map((d, i) => <p className="wrap-anywhere" key={i}>{d.path ? d.path + ': ' : ''}{d.code} — {d.message}</p>)}
      </div>
    </details>
    <section aria-label="Chronological Progression">
      <h3>Chronological Progression</h3>
      <ul>{arcRows}{otherProgression}</ul>
      {!arcs.length && !bound.length && !events.length && <p className="p-1.5 text-muted-foreground text-[12px]">No native chronological progression yet.</p>}
    </section>
    {planned.length > 0 && <section aria-label="Unbound / Planned"><h3>Unbound / Planned</h3><ul>{planned.map(r => row(r))}</ul></section>}
    {(unavailable.length > 0 || otherContent.length > 0) && <section aria-label="Chronology unavailable"><h3>Chronology unavailable</h3><ul>{unavailable.map(r => row(r))}{otherContent}</ul></section>}
    <Disclosure title="Cast & World" defaultOpen>
      {referenceTypes.map(type => {
        const members = records.filter(r => r.type === type)
        return members.length > 0 && <div key={type} className="pl-2"><Disclosure title={<>{groups[type] ?? type} <span className="text-muted-foreground text-[12px]">{members.length}</span></>} defaultOpen>
          <ul className="ml-2.5 pl-1.5 border-l border-border empty:hidden">{members.map(r => row(r))}</ul>
        </Disclosure></div>
      })}
    </Disclosure>
    {!records.length && <p className="p-1.5 text-muted-foreground text-[12px]">No canonical Story records yet.</p>}
  </div>
}

type Tree = { directories: Map<string, Tree>; files: { name: string; path: string; wordCount?: number }[] }
function fileTree(files: StoryFile[]): Tree {
  const root: Tree = { directories: new Map(), files: [] }
  for (const file of files) {
    const parts = file.path.split('/')
    const name = parts.pop()!
    let node = root
    for (const part of parts) {
      if (!node.directories.has(part)) node.directories.set(part, { directories: new Map(), files: [] })
      node = node.directories.get(part)!
    }
    node.files.push({ name, path: file.path, wordCount: file.wordCount })
  }
  return root
}
function FileTree({ tree, selected, select }: { tree: Tree; selected?: string; select: (path: string) => void }) {
  return <ul className="list-none pl-3">
    {[...tree.directories].map(([name, child]) => <li key={name}><Disclosure title={name} defaultOpen><FileTree tree={child} selected={selected} select={select} /></Disclosure></li>)}
    {tree.files.map(file => <li key={file.path}><Button variant={file.path === selected ? "secondary" : "ghost"} className="h-auto w-full justify-start whitespace-normal wrap-anywhere" aria-current={file.path === selected ? 'true' : undefined} onClick={() => select(file.path)}><span>{file.name}</span>{file.wordCount !== undefined && <small className="text-muted-foreground text-[12px]">{file.wordCount} words</small>}</Button></li>)}
  </ul>
}
export function Explorer({ files, selected, select, markdown }: { files: StoryFile[]; selected?: string; select: (path: string) => void; markdown?: string }) {
  const document = markdown === undefined ? undefined : splitMarkdownFrontmatter(markdown)
  const [treeOpen, setTreeOpen] = useState(true)
  const tree = useMemo(() => fileTree(files), [files])
  return <div className="story-files flex flex-col min-w-0 overflow-hidden flex-[1_1_0] min-h-0">
    <div className="shrink-0 flex items-center gap-1.5 px-1.5 py-0.5 text-xs border-b border-border">
      <Button variant="ghost" size="icon-sm" aria-label={treeOpen ? 'Hide file tree' : 'Show file tree'} aria-expanded={treeOpen} onClick={() => setTreeOpen(v => !v)}><FolderTree /></Button>
      <nav aria-label="File breadcrumb" className="min-w-0 flex-1 truncate" title={selected}>{selected ? selected.split('/').join(' / ') : 'Story files'}</nav>
    </div>
    <div className="flex flex-1 min-h-0 min-w-0">
      {treeOpen && <aside className="story-files-tree flex-[0_0_34%] min-w-[100px] max-w-[220px] min-h-0 overflow-auto p-1 border-r border-border [&_button]:text-[12px] [&_button]:px-1 [&_button]:py-[3px] [&_button]:flex-wrap [&_button]:text-left [&_button>span]:min-w-0 [&_button>span]:wrap-anywhere" aria-label="Story file tree"><FileTree tree={tree} selected={selected} select={select} />
        {!files.length && <p className="p-1.5 text-muted-foreground text-[12px]">No Story Markdown files.</p>}</aside>}
      <article key={selected} className="story-reader flex-1 min-w-0 min-h-0 overflow-auto px-3.5 py-2.5 text-[14px] leading-[1.65]">
        {!selected ? <p className="p-1.5 text-muted-foreground text-[12px]">Select a Story file to read.</p> : markdown === undefined ? <PanelSkeleton label="Loading file…" /> : <>
          {document?.frontmatter !== undefined && <Disclosure title="YAML frontmatter"><pre>{document.frontmatter}</pre></Disclosure>}
          <SafeMarkdown>{document!.body}</SafeMarkdown>
        </>}
      </article>
    </div>
  </div>
}

/** Present the Git patch without attempting to infer a second diff. */
function SplitPatch({ patch }: { patch: string }) {
  const rows: { before?: string; after?: string; header?: string }[] = []
  let removed: string[] = [], added: string[] = []
  const flush = () => {
    for (let i = 0; i < Math.max(removed.length, added.length); i++) rows.push({ before: removed[i], after: added[i] })
    removed = []; added = []
  }
  let inHunk = false
  for (const line of patch.split('\n')) {
    if (line.startsWith('@@')) { flush(); inHunk = true; rows.push({ header: line }) }
    else if (inHunk && line.startsWith('-')) removed.push(line)
    else if (inHunk && line.startsWith('+')) added.push(line)
    else { flush(); if (inHunk && line.startsWith(' ')) rows.push({ before: line, after: line }); else if (line) rows.push({ header: line }) }
  }
  flush()
  return <div className="story-split-patch bg-muted font-mono text-[12px] leading-normal wrap-anywhere">{rows.map((row, i) => row.header !== undefined ?
    <div className="split-header whitespace-pre-wrap px-1 diff-hunk" key={i}>{row.header}</div> :
    <div className="split-row grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] [&>span]:whitespace-pre-wrap [&>span]:px-1" key={i}><span className={row.before?.startsWith('-') ? 'diff-removed' : undefined}>{row.before}</span>
      <span className={row.after?.startsWith('+') ? 'diff-added' : undefined}>{row.after}</span></div>)}</div>
}
export function Diff({ diff }: { diff: StoryDiff }) {
  const [layout, setLayout] = useState<'unified' | 'split'>('unified')
  const [layoutReady, setLayoutReady] = useState(false)
  useEffect(() => {
    try { if (localStorage.getItem('studio.diffLayout') === 'split') setLayout('split') } catch {}
    setLayoutReady(true)
  }, [])
  useEffect(() => {
    if (layoutReady) try { localStorage.setItem('studio.diffLayout', layout) } catch {}
  }, [layoutReady, layout])
  return <div className="story-inspector-body p-2 flex flex-col gap-1.5 min-w-0 [&>*]:shrink-0 [&_details_summary]:cursor-pointer [&_h3]:font-semibold [&_h3]:mb-1">
    <div className="flex items-center gap-1 flex-wrap"><details className="min-w-0 flex-1 text-muted-foreground text-[12px]"><summary>{diff.base?.slice(0, 8) ?? 'Initial tree'} → {diff.revision.slice(0, 8)}</summary><div className="wrap-anywhere">Base: <code>{diff.base ?? 'Initial tree'}</code><br />Revision: <code>{diff.revision}</code></div></details>
      <Select items={[{ value: 'unified', label: 'Unified' }, { value: 'split', label: 'Split' }]} value={layout} onValueChange={value => setLayout(value === 'split' ? 'split' : 'unified')}>
        <SelectTrigger aria-label="Diff layout"><SelectValue /></SelectTrigger>
        <SelectContent><SelectItem value="unified">Unified</SelectItem><SelectItem value="split">Split</SelectItem></SelectContent>
      </Select></div>
    {diff.files.map(file => <Disclosure key={file.path} title={file.path} defaultOpen>{layout === 'split' ? <SplitPatch patch={file.patch} /> : <pre className="story-patch">{file.patch.split('\n').map((line, i) =>
      <span key={i} className={line.startsWith('+') ? 'diff-added' : line.startsWith('-') ? 'diff-removed' : line.startsWith('@@') ? 'diff-hunk' : undefined}>{line}{'\n'}</span>)}</pre>}</Disclosure>)}
    {!diff.files.length && <p className="p-1.5 text-muted-foreground text-[12px]">No Story changes in this revision.</p>}
  </div>
}

const tabs = [
  { id: 'read', name: 'Read' },
  { id: 'outline', name: 'Outline' },
  { id: 'explorer', name: 'Files' },
  { id: 'graph', name: 'Graph' },
  { id: 'diff', name: 'Diff' },
  { id: 'timeline', name: 'History' },
] as const
type InspectorProps = { controls?: React.ReactNode; navigation?: InspectorNavigation; readOnly?: boolean; storyId?: string; threadId?: string; traceHighlight?: TraceHighlight; onForked?: (id: string) => Promise<void> }
export function Inspector({ storyId, threadId, traceHighlight, onForked, readOnly, navigation, controls }: InspectorProps = {}) {
  return threadId && navigation ? <ConnectedInspector key={threadId} controls={controls} navigation={navigation} storyId={storyId} threadId={threadId} traceHighlight={traceHighlight?.threadId === threadId ? traceHighlight : undefined} onForked={onForked} readOnly={readOnly} /> :
    <InspectorTabs tab="outline" setTab={() => {}} controls={controls}><div className="grid justify-items-center content-center gap-2 m-auto text-center text-muted-foreground p-5 [&_strong]:text-foreground">Select a Thread to inspect its Story.</div></InspectorTabs>
}
function InspectorTabs({ tab, setTab, children, revision, controls }: { tab: InspectorTab; setTab: (tab: InspectorTab) => void; children: React.ReactNode; revision?: React.ReactNode; controls?: React.ReactNode }) {
  const tabList = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const list = tabList.current
    if (!list) return
    const reveal = () => {
      const active = list.querySelector<HTMLElement>('[aria-selected="true"]')
      if (!active || !list.clientWidth) return
      const bounds = list.getBoundingClientRect()
      const selected = active.getBoundingClientRect()
      if (selected.left < bounds.left) list.scrollLeft += selected.left - bounds.left
      else if (selected.right > bounds.right) list.scrollLeft += selected.right - bounds.right
    }
    reveal()
    const observer = new ResizeObserver(reveal)
    observer.observe(list)
    return () => observer.disconnect()
  }, [tab])
  return <Tabs value={tab} onValueChange={value => { if (tabs.some(t => t.id === value)) setTab(value as InspectorTab) }} className="inspector-tabs min-h-0 flex-1 flex-col min-w-0 gap-0">
    <div className="pane-header flex flex-none items-center gap-1.5 min-w-0 h-[var(--pane-header-height)] border-b border-border text-[length:var(--chrome-size)] inspector-header px-1 justify-end gap-1!">
      <div className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden h-full">
        <TabsList ref={tabList} variant="line" className="inspector-bar flex-auto w-max min-w-0 overflow-x-auto [scrollbar-width:none] justify-start px-px pt-0.5 pb-[5px] gap-px [&::-webkit-scrollbar]:hidden [&_[role=tab]]:flex-none [&_[role=tab]]:px-[5px] [&_[role=tab]]:py-0.5 [&_[role=tab]]:text-[12px]">{tabs.map(({ id, name }) =>
          <TabsTrigger key={id} value={id}>{name}</TabsTrigger>)}</TabsList>
        {revision}
      </div>
      {controls}
    </div>
    {tabs.map(({ id }) => <TabsContent key={id} value={id} className="inspector-content [&:not([hidden])]:flex flex-col min-h-0 min-w-0 overflow-auto [&>*]:shrink-0">{tab === id ? children : null}</TabsContent>)}
  </Tabs>
}

/** One catalog query and transient activity overlay, independent of tab presentation. */
function ConnectedInspector({ storyId, threadId, traceHighlight, onForked, readOnly, navigation, controls }: InspectorProps & { threadId: string; navigation: InspectorNavigation }) {
  const client = useQueryClient()
  const { search, approval: binding, push } = navigation
  const tab = inspectorTab(search)
  const selected = search.file
  const fileRecordId = search.record
  const fileRevision = tab === 'explorer' ? search.rev : undefined
  const graphRevision = tab === 'graph' ? search.rev : undefined
  const selectionRevision = tab === 'diff' && binding?.threadId === threadId && binding.draftSha === search.rev
    ? binding : search.rev
  const requestedGraphRecord = tab === 'graph' ? search.record : undefined
  const focusToken = useRef(0)
  const graphFocusRequest = useMemo(() => requestedGraphRecord
    ? { recordId: requestedGraphRecord, token: ++focusToken.current } : null, [requestedGraphRecord])
  const [approvalStatus, setApprovalStatus] = useState<ThreadView | null>()
  const openTab = (next: InspectorTab) => {
    if (next === tab) return
    // Preserve immutable revision pins when moving between revision-aware
    // views, but never carry a checkpoint approval binding into another tab.
    const carryRecord = (tab === 'graph' || tab === 'explorer') && (next === 'graph' || next === 'explorer')
    const revisionTabs: InspectorTab[] = ['read', 'diff', 'graph', 'explorer']
    const carryRevision = revisionTabs.includes(tab) && revisionTabs.includes(next)
    push({ tab: searchTab(next), ...(carryRecord ? { record: search.record } : {}), ...(carryRevision ? { rev: search.rev } : {}) })
  }
  const openFile = (path: string, recordId?: string, rev?: string) => push({ tab: 'files', file: path, record: recordId, rev })
  const openGraph = (recordId: string) => push({ tab: 'graph', record: recordId })
  const openDiff = (rev?: string) => push({ tab: 'diff', rev })
  const approval = typeof selectionRevision === 'object' ? selectionRevision : undefined
  const revision = typeof selectionRevision === 'string' ? selectionRevision : approval?.draftSha
  const [activity, setActivity] = useState<Activity>()
  const query = useQuery({ queryKey: ['story-catalog', threadId], queryFn: () => getStoryCatalog({ data: threadId }),
    refetchOnWindowFocus: false, refetchOnReconnect: false })
  const catalog = query.data
  // A revision pin is an explicit navigation intent, not a comparison with
  // the live HEAD. Both tabs share the same authorized revision-catalog cache.
  const historicalGraph = Boolean(graphRevision)
  const readerRevision = tab === 'read' ? search?.rev : undefined
  const pinnedFile = Boolean(fileRevision)
  const pinnedRevision = tab === 'graph' ? graphRevision : tab === 'explorer' ? fileRevision : readerRevision
  const pinnedCatalogQuery = useQuery({
    queryKey: ['story-catalog-revision', threadId, pinnedRevision],
    queryFn: () => getStoryCatalog({ data: { threadId, revision: pinnedRevision! } }),
    enabled: Boolean(pinnedRevision),
    retry: false, staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false,
  })
  const graphCatalog = historicalGraph ? pinnedCatalogQuery.data : catalog
  const explorerCatalog = pinnedFile ? pinnedCatalogQuery.data : catalog
  // An unpinned record follows renames; a pinned path stays in its immutable
  // revision. The file tree, visible selection and query share one catalog.
  const recordPath = explorerCatalog?.records.find(r => r.id === fileRecordId)?.path
  const selectedPath = pinnedFile ? selected ?? recordPath : fileRecordId ? recordPath : selected
  const explorerPath = explorerCatalog?.files.some(f => f.path === selectedPath) ? selectedPath : undefined
  const explorerRevision = fileRevision ?? explorerCatalog?.revision
  const file = useQuery({ queryKey: ['story-file', threadId, explorerRevision, explorerPath],
    queryFn: () => getStoryFile({ data: { threadId, path: explorerPath!, revision: explorerRevision! } }),
    enabled: tab === 'explorer' && Boolean(explorerRevision && explorerPath) && !(pinnedFile && pinnedCatalogQuery.error), retry: false })
  const history = useQuery({ queryKey: ['story-checkpoints', threadId], queryFn: () => getStoryCheckpoints({ data: threadId }), enabled: tab === 'diff' })
  const timeline = useQuery({ queryKey: ['checkpoint-timeline', threadId], queryFn: () => getThreadView(threadId, true), enabled: tab === 'timeline', refetchOnWindowFocus: false, refetchOnReconnect: false })
  const commitsQuery = useInfiniteQuery({
    queryKey: ['story-history', threadId, catalog?.commitSha],
    queryFn: ({ pageParam }) => getStoryHistory({ data: { threadId, commitSha: catalog!.commitSha, offset: pageParam } }),
    initialPageParam: 0, getNextPageParam: page => page.nextOffset ?? undefined,
    enabled: tab === 'diff' && Boolean(catalog),
    staleTime: Infinity,
  })
  const commits = commitsQuery.data?.pages.flatMap(page => page.commits) ?? []
  const historical = new Map<string, string>()
  for (const checkpoint of history.data ?? []) {
    if (checkpoint.draftSha) historical.set(checkpoint.draftSha, 'Checkpoint draft')
    if (!commits.some(c => c.sha === checkpoint.commitSha) && !historical.has(checkpoint.commitSha))
      historical.set(checkpoint.commitSha, 'Checkpoint commit')
  }
  const diffRevision = revision ?? catalog?.revision
  // Chat owns the same durable query; observing it here also catches a rewind
  // or draft discard that changes revision without a new Git snapshot event.
  const threadView = useQuery({ queryKey: ['thread', threadId], queryFn: ({ signal }) => getThreadView(threadId, false, signal),
    enabled: false }).data
  // A durable author-prompt event refreshes Chat's shared Thread view, not
  // the initial SSE snapshot. Do not reject a newly paused checkpoint using
  // the previous Turn's snapshot (or its turn_started invalidation).
  const currentApprovalStatus = threadView ?? approvalStatus
  const approvalUnavailable = Boolean(tab === 'diff' && binding && !approval) || Boolean(approval && currentApprovalStatus !== undefined &&
    (!currentApprovalStatus || currentApprovalStatus.busy || currentApprovalStatus.inspection?.checkpointId !== approval.checkpointId ||
      currentApprovalStatus.inspection?.commitSha !== approval.commitSha || currentApprovalStatus.inspection?.draftSha !== approval.draftSha ||
      !currentApprovalStatus.inspection?.pendingAuthorPrompt))
  const diff = useQuery({ queryKey: ['story-diff', threadId, diffRevision, approval?.checkpointId, approval?.commitSha],
    queryFn: async () => {
      if (!approval) return getStoryDiff({ data: { threadId, revision: diffRevision } })
      const result = await getStagedDiff(threadId, approval.checkpointId)
      if (result.revision !== approval.draftSha || result.base !== approval.commitSha) throw new Error('Staged revision changed; reload before inspecting')
      return result
    }, enabled: tab === 'diff' && Boolean(diffRevision) && !approvalUnavailable, retry: false, staleTime: approval ? 0 : undefined,
    refetchOnWindowFocus: false, refetchOnReconnect: false })
  const lastSnapshot = useRef<ThreadView | undefined>(undefined)
  const requestedRevision = useRef<string | undefined>(undefined)
  const revisionKey = (value: { commitSha: string; draftSha: string | null }) => JSON.stringify([value.commitSha, value.draftSha])
  useEffect(() => {
    const refreshHistory = () => {
      void client.invalidateQueries({ queryKey: ['story-checkpoints', threadId] })
      void client.invalidateQueries({ queryKey: ['checkpoint-timeline', threadId] })
    }
    const refreshCatalog = () => {
      const queryKey = ['story-catalog', threadId]
      // Cancel even an initial fetch: its response may describe the previous revision.
      void client.cancelQueries({ queryKey }).then(() => client.invalidateQueries({ queryKey }))
      refreshHistory()
    }
    return subscribeThreadEvents(threadId, {
      onSnapshot: view => {
        setActivity(snapshotActivity(view))
        setApprovalStatus(view)
        const previous = lastSnapshot.current
        lastSnapshot.current = view
        const current = client.getQueryData<Catalog>(['story-catalog', threadId])
        const inspection = view.inspection
        const revision = inspection && revisionKey(inspection)
        if (revision && (!current || revisionKey(current) !== revision) && requestedRevision.current !== revision) {
          requestedRevision.current = revision
          refreshCatalog()
        }
        else if (previous && previous.inspection?.checkpointId !== inspection?.checkpointId) refreshHistory()
      },
      onProgress: data => {
        // An approval diff is scoped to a paused checkpoint. Once execution
        // resumes, do not refetch that now-invalid endpoint on durable events.
        if (data.type === 'turn_started') {
          setApprovalStatus(null)
          void client.invalidateQueries({ queryKey: ['story-diff', threadId], refetchType: 'none' })
        }
        setActivity(previous => applyInspectorEvent(previous ?? { milestoneIds: [] }, data))
        if (inspectorEventRefreshesCatalog(data)) {
          if (data.type === 'draft_snapshotted') {
            const base = client.getQueryData<Catalog>(['story-catalog', threadId])?.commitSha
            requestedRevision.current = base ? revisionKey({ commitSha: base, draftSha: data.draftSha }) : undefined
          }
          if (data.type === 'checkpoint_committed') requestedRevision.current = revisionKey({ commitSha: data.commitSha, draftSha: null })
          refreshCatalog()
        }
        else if (threadEventRefreshesView(data) && data.type !== 'steering_changed') refreshHistory()
      },
    })
  }, [client, threadId])
  useEffect(() => {
    if (!threadView?.inspection) return
    const { commitSha, draftSha } = threadView.inspection
    // Only compare on durable view changes, not on every catalog response.
    const current = client.getQueryData<Catalog>(['story-catalog', threadId])
    const revision = revisionKey({ commitSha, draftSha })
    if ((!current || revisionKey(current) !== revision) && requestedRevision.current !== revision) {
      requestedRevision.current = revision
      const queryKey = ['story-catalog', threadId]
      void client.cancelQueries({ queryKey }).then(() => client.invalidateQueries({ queryKey }))
    }
  }, [client, threadId, threadView?.inspection?.commitSha, threadView?.inspection?.draftSha])
  const revisionOptions = [
    { value: '', label: catalog?.draftSha ? 'Active staged draft' : 'Current commit' },
    ...commits.map(c => ({ value: c.sha, label: c.sha.slice(0, 8) + ' · ' + c.subject })),
    ...[...historical].filter(([sha]) => !commits.some(c => c.sha === sha)).map(([sha, label]) => ({ value: sha, label: sha.slice(0, 8) + ' · ' + label })),
  ]
  if (revision && !revisionOptions.some(option => option.value === revision)) revisionOptions.push({ value: revision, label: revision.slice(0, 8) + ' · Selected checkpoint' })
  const error = tab === 'timeline' ? timeline.error : (tab === 'graph' && historicalGraph) || (tab === 'explorer' && pinnedFile) || readerRevision ? null : tab === 'diff' && revision ? diff.error : query.error ?? (tab === 'diff' ? diff.error : null)
  const pin = pinnedRevision ?? (tab === 'diff' ? revision : undefined)
  const displayedCatalog = pinnedRevision ? pinnedCatalogQuery.data : catalog
  const sha = pin ?? displayedCatalog?.revision
  const draft = pin ? approval?.draftSha === pin || displayedCatalog?.draftSha === pin || history.data?.some(c => c.draftSha === pin) : Boolean(displayedCatalog?.draftSha)
  const knownCommit = !pin || displayedCatalog?.commitSha === pin || commits.some(c => c.sha === pin) || history.data?.some(c => c.commitSha === pin)
  const label = draft ? 'Staged draft' : knownCommit ? 'Committed revision' : 'Selected revision'
  const returnCurrent = () => {
    if (tab === 'diff') { openDiff(); void query.refetch() }
    else if (tab === 'graph') push({ tab: 'graph', scope: search.scope })
    else push({ ...search, rev: undefined })
  }
  const revisionChrome = sha && <div className="inspector-revision flex items-center gap-1 flex-none ml-auto whitespace-nowrap">
    <Badge variant="outline" title={label + ' · ' + sha} aria-label={label + ' · ' + sha.slice(0, 8)}><span className="revision-long">{label} · {sha.slice(0, 8)}</span><span className="revision-short" aria-hidden="true">{draft ? 'Draft' : label === 'Committed revision' ? 'Commit' : 'Revision'} · {sha.slice(0, 8)}</span></Badge>
    {pin && <Button variant="outline" size="xs" className="rounded-full" aria-label="Return to current revision" title="Return to current revision" onClick={returnCurrent}><RotateCcw className="size-3" /><span className="return-revision-label">Return to current revision</span></Button>}
  </div>
  return <InspectorTabs tab={tab} setTab={openTab} controls={controls} revision={revisionChrome}>
    {!!navigation.invalid.length && <Alert variant="destructive">Invalid Inspector parameters: {navigation.invalid.join(', ')}. Showing the available Story view.</Alert>}
    {error && <p className="text-destructive p-3 wrap-anywhere" role="alert">{tab === 'diff' && diff.error && revision && !approval ? 'This Story diff or revision is unavailable.' : error instanceof Error ? error.message : 'Unable to load Story information.'}</p>}
    {tab === 'timeline' ? timeline.data ? <CheckpointTimeline view={timeline.data} readOnly={readOnly}
      openDiff={openDiff} openRead={rev => push({ tab: 'read', rev })}
      fork={async (checkpointId, title) => {
        const result = await postFork(threadId, checkpointId, title)
        if (onForked) await onForked(result.threadId)
      }}
      rewind={async (checkpointId, response) => {
        await postResume(threadId, { checkpointId, response, rewind: true })
        await Promise.all([client.invalidateQueries({ queryKey: ['thread', threadId] }),
          client.invalidateQueries({ queryKey: ['checkpoint-timeline', threadId] })])
      }} /> : <PanelSkeleton label="Loading checkpoints…" /> : tab === 'graph' ? <>
      {historicalGraph && pinnedCatalogQuery.error && <Alert variant="destructive">This Story revision is unavailable.</Alert>}
      {!graphCatalog && !(historicalGraph ? pinnedCatalogQuery.error : query.error) && <PanelSkeleton label="Loading Story revision…" />}
      {graphCatalog && !(historicalGraph && pinnedCatalogQuery.error) && <StoryRelationshipGraph
        storyId={storyId ?? threadId}
        threadId={threadId}
        catalog={graphCatalog}
        highlights={historicalGraph ? {} : recordHighlights(graphCatalog, activity)}
        traceHighlight={traceHighlight}
        selectedRecordId={search.record}
        focusRequest={graphFocusRequest}
        navigation={{ recordId: search.record, scope: search.scope ?? 'focused',
          onScopeChange: scope => push({ ...search, tab: 'graph', scope }),
        }}
        onFocusChange={recordId => push({ ...search, tab: 'graph', record: recordId })}
        onOpenInExplorer={record => openFile(record.path, record.id, graphRevision)}
      />}
    </> : tab === 'explorer' ? <>
      {pinnedFile && pinnedCatalogQuery.error ? <Alert variant="destructive">This Story file or revision is unavailable.</Alert> :
        !explorerCatalog ? (!query.error || pinnedFile) && <PanelSkeleton label="Loading Story revision…" /> : <>
          {(selected || fileRecordId) && !explorerPath && (pinnedFile ?
            <Alert variant="destructive">This Story file or revision is unavailable.</Alert> :
            <p className="p-1.5 text-muted-foreground text-[12px]">This record or file is no longer available in the current revision.</p>)}
          {file.error && <Alert variant="destructive" className="space-y-2">
            <p>This Story file or revision is unavailable.</p>
            {!pinnedFile && <Button variant="outline" size="sm" onClick={() => void file.refetch()}>Retry</Button>}
          </Alert>}
          <Explorer files={explorerCatalog.files} selected={file.error ? undefined : explorerPath} select={path => {
            const recordId = explorerCatalog.records.find(r => r.path === path)?.id
            openFile(path, recordId, fileRevision)
          }} markdown={file.data?.markdown} />
        </>}
    </> : tab === 'read' ? <>
      {readerRevision && pinnedCatalogQuery.error ? <>
        <Alert variant="destructive">This Story revision is unavailable.</Alert>
      </> : !readerRevision && query.error ? null : <StoryReader threadId={threadId} catalog={readerRevision ? pinnedCatalogQuery.data : catalog}
        routeId={search.route}
        onRouteChange={route => push({ ...search, tab: 'read', route })}
        onOpenFile={record => openFile(record.path, record.id, readerRevision)}
        onFocusGraph={record => push({ tab: 'graph', record: record.id, rev: readerRevision })} />}
    </> : !catalog && !(tab === 'diff' && revision) ? <PanelSkeleton label="Loading Story…" /> : <>
      {tab === 'outline' && catalog && <Outline catalog={catalog} highlights={recordHighlights(catalog, activity)} traceHighlight={traceHighlight} onFocusGraph={openGraph} open={path => openFile(path, catalog.records.find(r => r.path === path)?.id)} />}
      {tab === 'diff' && <div className="story-inspector-body p-2 flex flex-col gap-1.5 min-w-0 [&>*]:shrink-0 [&_details_summary]:cursor-pointer [&_h3]:font-semibold [&_h3]:mb-1"><Select items={revisionOptions} value={revision ?? ''} onValueChange={value => openDiff(value || undefined)}>
        <SelectTrigger className="w-full min-w-0" aria-label="Diff revision"><SelectValue /></SelectTrigger>
        <SelectContent>{revisionOptions.map(option => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}</SelectContent>
      </Select>
        {commitsQuery.hasNextPage && <Button type="button" variant="outline" disabled={commitsQuery.isFetchingNextPage} onClick={() => void commitsQuery.fetchNextPage()}>{commitsQuery.isFetchingNextPage ? 'Loading older commits…' : 'Load older commits'}</Button>}
        {commitsQuery.error && <div><p className="text-destructive p-3 wrap-anywhere" role="alert">{commitsQuery.error.message}</p>
          <Button type="button" variant="outline" onClick={() => { void query.refetch(); void commitsQuery.refetch() }}>Refresh history</Button></div>}{history.error && <p className="text-destructive p-3 wrap-anywhere" role="alert">{history.error.message}</p>}{approvalUnavailable && <Alert variant="destructive">This approval checkpoint is no longer active. Return to the current revision.</Alert>}{diff.error || approvalUnavailable ? (!pin && <Button variant="outline" onClick={returnCurrent}>Refresh current revision</Button>) : diff.data && !(approval && diff.isFetching) ? <Diff diff={diff.data} /> : <PanelSkeleton label="Loading diff…" />}</div>}
    </>}
  </InspectorTabs>
}
