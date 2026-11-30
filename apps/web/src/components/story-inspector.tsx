import { PanelSkeleton } from './ui/panel-skeleton'
import { useEffect, useRef, useState } from 'react'
import Markdown from 'react-markdown'
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query'
import { BookOpen, FileText, GitCompare, History, ChevronRight, Network } from 'lucide-react'
import { Collapsible } from '@base-ui/react/collapsible'
import { Card, CardContent, CardHeader, CardTitle } from './ui/card'
import { Badge } from './ui/badge'
import { Alert } from './ui/alert'
import { Button } from './ui/button'
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from './ui/select'
import { CheckpointTimeline } from './checkpoint-timeline'
import { StoryRelationshipGraph } from './story-relationship-graph'
import { Tabs, TabsContent, TabsList, TabsTrigger } from './ui/tabs'
import type { ThreadView } from '../lib/turn-service'
import { getStagedDiff, getThreadView, postFork, postResume } from '../lib/turn-client'
import { getStoryCatalog, getStoryDiff, getStoryFile, getStoryCheckpoints, getStoryHistory } from '../lib/studio.functions'
import { subscribeThreadEvents, threadEventRefreshesView } from '../lib/thread-events'
import { applyInspectorEvent, inspectorEventRefreshesCatalog, recordHighlights, snapshotActivity, type Activity, type Catalog, type DurationRange, type InspectorRevision, type InspectorSelection, type InspectorTab, type TraceHighlight, type Highlight, type StoryDiff, type StoryFile } from '../lib/story-inspector'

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

function formatDuration(range: DurationRange | null): string {
  if (!range || !Number.isFinite(range.min_minutes) || !Number.isFinite(range.max_minutes)) return 'Unknown'
  return range.min_minutes === range.max_minutes ? String(range.min_minutes) : `${range.min_minutes}–${range.max_minutes}`
}

export function Outline({ catalog, highlights, open, traceHighlight, onFocusGraph }: {
  catalog: Catalog; highlights: Record<string, Highlight>; open: (path: string) => void
  traceHighlight?: TraceHighlight; onFocusGraph?: (recordId: string) => void
}) {
  const types = [...new Set([...Object.keys(groups), ...catalog.records.map(r => r.type)])]
  return <div className="story-inspector-body">
    <Card size="sm">
      <CardHeader><CardTitle>Native validation</CardTitle><Badge variant={catalog.valid ? 'secondary' : 'destructive'}>{catalog.valid ? 'Native validation passed' : 'Native validation reported issues'}</Badge></CardHeader>
      <CardContent className="grid gap-2">
        <div>{catalog.totalWordCount ?? 'Unknown'} authored words · {catalog.routes.length} routes</div>
        {catalog.routes.map((route, i) => <div className="muted" key={route.id}>Route {i + 1}: {route.wordCount ?? 'Unknown'} words · {formatDuration(route.totalMinutes)} min</div>)}
        {Object.entries(catalog.readiness).map(([stage, status]) => <div key={stage} className="flex flex-wrap items-center gap-1"><span>{stage}</span><Badge variant="outline">{status} (design)</Badge><Badge variant="outline">{catalog.approvedReadiness[stage] ?? 'unknown'} (approved)</Badge></div>)}
        {catalog.diagnostics.length > 0 && <Disclosure title={catalog.diagnostics.length + ' diagnostics'}>
          {catalog.diagnostics.map((d, i) => <p className="wrap-anywhere" key={i}>{d.path ? d.path + ': ' : ''}{d.code} — {d.message}</p>)}</Disclosure>}
      </CardContent>
    </Card>
    {types.map(type => {
      const records = catalog.records.filter(r => r.type === type)
      return records.length > 0 && <Card size="sm" key={type}><CardContent>
        <Disclosure defaultOpen title={<>{groups[type] ?? type} <Badge variant="secondary">{records.length}</Badge></>}>
          {records.map(r => {
            const highlight = highlights[r.id]
            const traced = traceHighlight && (traceHighlight.paths.includes(r.path) || traceHighlight.milestoneId === r.id)
            return <div key={r.path} className="flex items-center gap-1">
              <Button variant="ghost" className="h-auto min-w-0 flex-1 flex-wrap justify-start whitespace-normal text-left" onClick={() => open(r.path)}>
                <span className="min-w-0 flex-1 wrap-anywhere">{r.title}</span><Badge variant="outline">{r.status}{r.wordCount === undefined ? '' : ' · ' + r.wordCount + ' words'}</Badge>
                {highlight && <Badge className={highlightClasses[highlight]}>{highlight}</Badge>}
                {traced && <Badge variant={traceHighlight.pinned ? 'default' : 'secondary'}>{traceHighlight.pinned ? 'Pinned trace' : 'Trace'}</Badge>}
              </Button>
              {onFocusGraph && <Button size="icon-sm" variant="ghost" aria-label={'Focus in Graph: ' + r.title} title="Focus in Graph" onClick={() => onFocusGraph(r.id)}><Network /></Button>}
            </div>
          })}
        </Disclosure>
      </CardContent></Card>
    })}
    {!catalog.records.length && <p className="hint">No canonical Story records yet.</p>}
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
  return <ul className="story-file-tree">
    {[...tree.directories].map(([name, child]) => <li key={name}><Disclosure title={name} defaultOpen><FileTree tree={child} selected={selected} select={select} /></Disclosure></li>)}
    {tree.files.map(file => <li key={file.path}><Button variant={file.path === selected ? "secondary" : "ghost"} className="h-auto w-full justify-start whitespace-normal wrap-anywhere" aria-current={file.path === selected ? 'true' : undefined} onClick={() => select(file.path)}><span>{file.name}</span>{file.wordCount !== undefined && <small className="muted">{file.wordCount} words</small>}</Button></li>)}
  </ul>
}
export function Explorer({ files, selected, select, markdown }: { files: StoryFile[]; selected?: string; select: (path: string) => void; markdown?: string }) {
  const match = markdown?.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  return <div className="story-inspector-body">
    <FileTree tree={fileTree(files)} selected={selected} select={select} />
    {selected && <Card size="sm" role="article" className="story-reader px-3"><h3>{selected}</h3>
      {markdown === undefined ? <PanelSkeleton label="Loading file…" /> : <>
        {match && <Disclosure title="YAML frontmatter" defaultOpen><pre>{match[1]}</pre></Disclosure>}
        <div className="markdown-source"><Markdown skipHtml components={{ img: ({ alt }) => <span>{alt}</span>, a: ({ children }) => <span>{children}</span> }}>{match ? markdown.slice(match[0].length) : markdown}</Markdown></div>
      </>}
    </Card>}
    {!files.length && <p className="hint">No Story Markdown files.</p>}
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
  return <div className="story-split-patch">{rows.map((row, i) => row.header !== undefined ?
    <div className="split-header diff-hunk" key={i}>{row.header}</div> :
    <div className="split-row" key={i}><span className={row.before?.startsWith('-') ? 'diff-removed' : undefined}>{row.before}</span>
      <span className={row.after?.startsWith('+') ? 'diff-added' : undefined}>{row.after}</span></div>)}</div>
}
export function Diff({ diff }: { diff: StoryDiff }) {
  const [layout, setLayout] = useState<'unified' | 'split'>('unified')
  return <div className="story-inspector-body">
    <div className="actions"><p className="muted">{diff.base?.slice(0, 8) ?? 'Initial tree'} → {diff.revision.slice(0, 8)}</p>
      <Select items={[{ value: 'unified', label: 'Unified' }, { value: 'split', label: 'Split' }]} value={layout} onValueChange={value => setLayout(value === 'split' ? 'split' : 'unified')}>
        <SelectTrigger aria-label="Diff layout"><SelectValue /></SelectTrigger>
        <SelectContent><SelectItem value="unified">Unified</SelectItem><SelectItem value="split">Split</SelectItem></SelectContent>
      </Select></div>
    {diff.files.map(file => <Disclosure key={file.path} title={file.path} defaultOpen>{layout === 'split' ? <SplitPatch patch={file.patch} /> : <pre className="story-patch">{file.patch.split('\n').map((line, i) =>
      <span key={i} className={line.startsWith('+') ? 'diff-added' : line.startsWith('-') ? 'diff-removed' : line.startsWith('@@') ? 'diff-hunk' : undefined}>{line}{'\n'}</span>)}</pre>}</Disclosure>)}
    {!diff.files.length && <p className="hint">No Story changes in this revision.</p>}
  </div>
}

const tabs = [
  { id: 'outline', name: 'Outline', Icon: BookOpen },
  { id: 'explorer', name: 'Explorer', Icon: FileText },
  { id: 'graph', name: 'Graph', Icon: Network },
  { id: 'diff', name: 'Diff', Icon: GitCompare },
  { id: 'timeline', name: 'Timeline', Icon: History },
] as const
type InspectorProps = { storyId?: string; threadId?: string; selection?: InspectorSelection; traceHighlight?: TraceHighlight; onFocusGraph?: (recordId: string) => void; onForked?: (id: string) => Promise<void> }
export function Inspector({ storyId, threadId, selection, traceHighlight, onFocusGraph, onForked }: InspectorProps = {}) {
  return threadId ? <ConnectedInspector key={threadId} storyId={storyId} threadId={threadId} selection={selection?.threadId === threadId ? selection : undefined} traceHighlight={traceHighlight?.threadId === threadId ? traceHighlight : undefined} onFocusGraph={onFocusGraph} onForked={onForked} /> :
    <InspectorTabs tab="outline" setTab={() => {}}><div className="empty">Select a Thread to inspect its Story.</div></InspectorTabs>
}
function InspectorTabs({ tab, setTab, children }: { tab: InspectorTab; setTab: (tab: InspectorTab) => void; children: React.ReactNode }) {
  return <Tabs value={tab} onValueChange={value => { if (tabs.some(t => t.id === value)) setTab(value as InspectorTab) }} className="inspector-tabs">
    <TabsList variant="line" className="inspector-bar">{tabs.map(({ id, name, Icon }) =>
      <TabsTrigger key={id} value={id}><Icon />{name}</TabsTrigger>)}</TabsList>
    {tabs.map(({ id }) => <TabsContent key={id} value={id} className="inspector-content">{tab === id ? children : null}</TabsContent>)}
  </Tabs>
}

/** One catalog query and transient activity overlay, independent of tab presentation. */
function ConnectedInspector({ storyId, threadId, selection, traceHighlight, onFocusGraph, onForked }: InspectorProps & { threadId: string }) {
  const client = useQueryClient()
  const [tab, setTab] = useState<InspectorTab>('outline')
  const [selected, select] = useState<string>()
  const [fileRecordId, setFileRecordId] = useState<string>()
  const [selectedRecord, setSelectedRecord] = useState<string>()
  const [graphFocusRequest, setGraphFocusRequest] = useState<{ recordId: string; token: number } | null>(null)
  const localFocusToken = useRef(0)
  const [fileRevision, setFileRevision] = useState<string>()
  const [graphRevision, setGraphRevision] = useState<string>()
  const [selectionRevision, setRevision] = useState<InspectorRevision>()
  const approval = typeof selectionRevision === 'object' ? selectionRevision : undefined
  const revision = typeof selectionRevision === 'string' ? selectionRevision : approval?.draftSha
  const [activity, setActivity] = useState<Activity>()
  const query = useQuery({ queryKey: ['story-catalog', threadId], queryFn: () => getStoryCatalog({ data: threadId }),
    refetchOnWindowFocus: false, refetchOnReconnect: false })
  const catalog = query.data
  // A revision pin is an explicit navigation intent, not a comparison with
  // the live HEAD. Both tabs share the same authorized revision-catalog cache.
  const historicalGraph = Boolean(graphRevision)
  const pinnedFile = Boolean(fileRevision)
  const pinnedRevision = tab === 'graph' ? graphRevision : tab === 'explorer' ? fileRevision : undefined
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
  const diff = useQuery({ queryKey: ['story-diff', threadId, diffRevision, approval?.checkpointId, approval?.commitSha],
    queryFn: async () => {
      if (!approval) return getStoryDiff({ data: { threadId, revision: diffRevision } })
      const result = await getStagedDiff(threadId, approval.checkpointId)
      if (result.revision !== approval.draftSha || result.base !== approval.commitSha) throw new Error('Staged revision changed; reload before inspecting')
      return result
    }, enabled: tab === 'diff' && Boolean(diffRevision), retry: false, staleTime: approval ? Infinity : undefined,
    refetchOnWindowFocus: false, refetchOnReconnect: false })
  useEffect(() => {
    if (selection) {
      setTab(selection.tab)
      if (selection.tab === 'diff') setRevision(selection.revision)
      if (selection.tab === 'graph') {
        setGraphRevision(typeof selection.revision === 'string' ? selection.revision : selection.revision?.draftSha)
        if (!selection.recordId) setGraphFocusRequest(null)
      }
      if (selection.tab === 'graph' && selection.recordId) {
        setGraphFocusRequest({ recordId: selection.recordId, token: selection.focusToken ?? ++localFocusToken.current })
      }
      setSelectedRecord(selection.recordId)
      if (selection.tab === 'explorer') {
        select(selection.path)
        setFileRecordId(selection.recordId)
        setFileRevision(typeof selection.revision === 'string' ? selection.revision : selection.revision?.draftSha)
      }
      if (typeof selection.revision === 'object') void client.invalidateQueries({ queryKey: ['story-diff', threadId] })
    }
  }, [selection, client, threadId])
  const lastSnapshot = useRef<ThreadView | undefined>(undefined)
  const requestedRevision = useRef<string | undefined>(undefined)
  const revisionKey = (value: { commitSha: string; draftSha: string | null }) => JSON.stringify([value.commitSha, value.draftSha])
  // Chat owns the same durable query; observing it here also catches a rewind
  // or draft discard that changes revision without a new Git snapshot event.
  const threadView = useQuery({ queryKey: ['thread', threadId], queryFn: ({ signal }) => getThreadView(threadId, false, signal),
    enabled: false }).data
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
        const previous = lastSnapshot.current
        lastSnapshot.current = view
        const current = client.getQueryData<Catalog>(['story-catalog', threadId])
        const inspection = view.inspection
        setRevision(previous => typeof previous === 'object' &&
          (view.busy || inspection?.checkpointId !== previous.checkpointId ||
            inspection?.draftSha !== previous.draftSha || !inspection.pendingAuthorPrompt)
          ? undefined : previous)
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
        if (data.type === 'turn_started') setRevision(previous => typeof previous === 'object' ? undefined : previous)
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
  const error = tab === 'timeline' ? timeline.error : (tab === 'graph' && historicalGraph) || (tab === 'explorer' && pinnedFile) ? null : query.error ?? (tab === 'diff' ? diff.error : null)
  return <InspectorTabs tab={tab} setTab={setTab}>
    {error && <p className="error" role="alert">{error instanceof Error ? error.message : 'Unable to load Story information.'}</p>}
    {tab === 'timeline' ? timeline.data ? <CheckpointTimeline view={timeline.data}
      openDiff={sha => { setRevision(sha); setTab('diff') }}
      fork={async (checkpointId, title) => {
        const result = await postFork(threadId, checkpointId, title)
        if (onForked) await onForked(result.threadId)
      }}
      rewind={async (checkpointId, response) => {
        await postResume(threadId, { checkpointId, response, rewind: true })
        await Promise.all([client.invalidateQueries({ queryKey: ['thread', threadId] }),
          client.invalidateQueries({ queryKey: ['checkpoint-timeline', threadId] })])
      }} /> : <PanelSkeleton label="Loading checkpoints…" /> : tab === 'graph' ? <>
      {graphCatalog || historicalGraph ? <div className="story-revision muted">{historicalGraph ? 'Selected revision · ' + graphRevision?.slice(0, 8) : (graphCatalog!.draftSha ? 'Staged draft' : 'Committed revision') + ' · ' + graphCatalog!.revision.slice(0, 8)}</div> : null}
      {historicalGraph && <div className="actions"><Button variant="outline" size="sm" onClick={() => { setGraphRevision(undefined); setGraphFocusRequest(null); setSelectedRecord(undefined) }}>Return to current revision</Button></div>}
      {historicalGraph && pinnedCatalogQuery.error && <Alert variant="destructive">This Story revision is unavailable.</Alert>}
      {!graphCatalog && !(historicalGraph ? pinnedCatalogQuery.error : query.error) && <PanelSkeleton label="Loading Story revision…" />}
      {graphCatalog && !(historicalGraph && pinnedCatalogQuery.error) && <StoryRelationshipGraph
        storyId={storyId ?? threadId}
        threadId={threadId}
        catalog={graphCatalog}
        highlights={historicalGraph ? {} : recordHighlights(graphCatalog, activity)}
        traceHighlight={traceHighlight}
        selectedRecordId={selectedRecord}
        focusRequest={graphFocusRequest}
        onFocusHandled={token => setGraphFocusRequest(current => current?.token === token ? null : current)}
        onFocusChange={setSelectedRecord}
        onOpenInExplorer={record => {
          select(record.path)
          setFileRecordId(record.id)
          setSelectedRecord(record.id)
          setFileRevision(graphRevision)
          setTab('explorer')
        }}
      />}
    </> : tab === 'explorer' ? <>
      {explorerCatalog || pinnedFile ? <div className="story-revision muted">{pinnedFile ? 'Selected revision · ' + fileRevision?.slice(0, 8) : (explorerCatalog!.draftSha ? 'Staged draft' : 'Committed revision') + ' · ' + explorerCatalog!.revision.slice(0, 8)}</div> : null}
      {pinnedFile && <div className="actions"><Button variant="outline" size="sm" onClick={() => setFileRevision(undefined)}>Return to current revision</Button></div>}
      {pinnedFile && pinnedCatalogQuery.error ? <Alert variant="destructive">This Story file or revision is unavailable.</Alert> :
        !explorerCatalog ? (!query.error || pinnedFile) && <PanelSkeleton label="Loading Story revision…" /> : <>
          {(selected || fileRecordId) && !explorerPath && (pinnedFile ?
            <Alert variant="destructive">This Story file or revision is unavailable.</Alert> :
            <p className="hint">This record or file is no longer available in the current revision.</p>)}
          {file.error && <Alert variant="destructive" className="space-y-2">
            <p>This Story file or revision is unavailable.</p>
            {!pinnedFile && <Button variant="outline" size="sm" onClick={() => void file.refetch()}>Retry</Button>}
          </Alert>}
          <Explorer files={explorerCatalog.files} selected={file.error ? undefined : explorerPath} select={path => {
            const recordId = explorerCatalog.records.find(r => r.path === path)?.id
            select(path); setFileRecordId(recordId); setSelectedRecord(recordId)
          }} markdown={file.data?.markdown} />
        </>}
    </> : !catalog ? <PanelSkeleton label="Loading Story…" /> : <>
      <div className="story-revision muted">{(catalog.draftSha ? 'Staged draft' : 'Committed revision') + ' · ' + catalog.revision.slice(0, 8)}</div>
      {tab === 'outline' && <Outline catalog={catalog} highlights={recordHighlights(catalog, activity)} traceHighlight={traceHighlight} onFocusGraph={recordId => {
        if (onFocusGraph) { onFocusGraph(recordId); return }
        setGraphRevision(undefined)
        setSelectedRecord(recordId)
        setGraphFocusRequest({ recordId, token: ++localFocusToken.current })
        setTab('graph')
      }} open={path => { const recordId = catalog.records.find(r => r.path === path)?.id; select(path); setFileRecordId(recordId); setSelectedRecord(recordId); setFileRevision(undefined); setTab('explorer') }} />}
      {tab === 'diff' && <div className="story-inspector-body"><Select items={revisionOptions} value={revision ?? ''} onValueChange={value => setRevision(value || undefined)}>
        <SelectTrigger className="w-full min-w-0" aria-label="Diff revision"><SelectValue /></SelectTrigger>
        <SelectContent>{revisionOptions.map(option => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}</SelectContent>
      </Select>
        {commitsQuery.hasNextPage && <Button type="button" variant="outline" disabled={commitsQuery.isFetchingNextPage} onClick={() => void commitsQuery.fetchNextPage()}>{commitsQuery.isFetchingNextPage ? 'Loading older commits…' : 'Load older commits'}</Button>}
        {commitsQuery.error && <div><p className="error" role="alert">{commitsQuery.error.message}</p>
          <Button type="button" variant="outline" onClick={() => { void query.refetch(); void commitsQuery.refetch() }}>Refresh history</Button></div>}{history.error && <p className="error" role="alert">{history.error.message}</p>}{diff.error ? <Button variant="outline" onClick={() => { setRevision(undefined); void query.refetch() }}>Return to current revision</Button> : diff.data && !(approval && diff.isFetching) ? <Diff diff={diff.data} /> : <PanelSkeleton label="Loading diff…" />}</div>}
    </>}
  </InspectorTabs>
}
