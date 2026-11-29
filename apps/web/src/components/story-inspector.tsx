import { PanelSkeleton } from './ui/panel-skeleton'
import { useEffect, useRef, useState } from 'react'
import Markdown from 'react-markdown'
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query'
import { BookOpen, FileText, GitCompare, History } from 'lucide-react'
import { CheckpointTimeline } from './checkpoint-timeline'
import { Tabs, TabsContent, TabsList, TabsTrigger } from './ui/tabs'
import type { ThreadView } from '../lib/turn-service'
import { getStagedDiff, getThreadView, postFork, postResume } from '../lib/turn-client'
import { getStoryCatalog, getStoryDiff, getStoryFile, getStoryCheckpoints, getStoryHistory } from '../lib/studio.functions'
import { subscribeThreadEvents, threadEventRefreshesView } from '../lib/thread-events'
import { applyInspectorEvent, inspectorEventRefreshesCatalog, recordHighlights, snapshotActivity, type Activity, type Catalog, type InspectorRevision, type Highlight, type StoryDiff, type StoryFile } from '../lib/story-inspector'

const groups: Record<string, string> = {
  'creative-direction': 'Creative Direction', arc: 'Arcs', milestone: 'Milestones', character: 'Characters',
  'world-entity': 'World Entities', event: 'Events', 'choice-point': 'Choice Points', puzzle: 'Puzzles', 'authored-content': 'Authored Content',
  fact: 'Facts', relationship: 'Relationships', revelation: 'Revelations', 'narrative-position': 'Narrative Positions',
}
export function Outline({ catalog, highlights, open }: { catalog: Catalog; highlights: Record<string, Highlight>; open: (path: string) => void }) {
  const types = [...new Set([...Object.keys(groups), ...catalog.records.map(r => r.type)])]
  return <div className="story-inspector-body">
    <section className="story-summary">
      <strong>{catalog.valid ? 'Native validation passed' : 'Native validation reported issues'}</strong>
      <div>{catalog.totalWordCount ?? 'Unknown'} authored words · {catalog.routes.length} routes</div>
      {catalog.routes.map((route, i) => <div className="muted" key={route.id}>Route {i + 1}: {route.wordCount ?? 'Unknown'} words · {route.totalMinutes ?? 'Unknown'} min</div>)}
      {Object.entries(catalog.readiness).map(([stage, status]) => <div key={stage} className="muted">{stage}: {status} (design) · {catalog.approvedReadiness[stage] ?? 'unknown'} (approved)</div>)}
      {catalog.diagnostics.length > 0 && <details><summary>{catalog.diagnostics.length} diagnostics</summary>
        {catalog.diagnostics.map((d, i) => <p key={i}>{d.path ? d.path + ': ' : ''}{d.code} — {d.message}</p>)}</details>}
    </section>
    {types.map(type => {
      const records = catalog.records.filter(r => r.type === type)
      return records.length > 0 && <section key={type}><h3>{groups[type] ?? type} <small className="muted">{records.length}</small></h3>
        {records.map(r => <button key={r.path} className="story-record navigation" onClick={() => open(r.path)}>
          <span>{r.title}</span><small className="muted">{r.status}{r.wordCount === undefined ? '' : ' · ' + r.wordCount + ' words'}</small>
          {highlights[r.id] && <small className={'highlight ' + highlights[r.id]}>{highlights[r.id]}</small>}
        </button>)}</section>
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
    {[...tree.directories].map(([name, child]) => <li key={name}><details open><summary>{name}</summary><FileTree tree={child} selected={selected} select={select} /></details></li>)}
    {tree.files.map(file => <li key={file.path}><button className="navigation" aria-current={file.path === selected ? 'true' : undefined} onClick={() => select(file.path)}><span>{file.name}</span>{file.wordCount !== undefined && <small className="muted">{file.wordCount} words</small>}</button></li>)}
  </ul>
}
export function Explorer({ files, selected, select, markdown }: { files: StoryFile[]; selected?: string; select: (path: string) => void; markdown?: string }) {
  const match = markdown?.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  return <div className="story-inspector-body">
    <FileTree tree={fileTree(files)} selected={selected} select={select} />
    {selected && <article className="story-reader"><h3>{selected}</h3>
      {markdown === undefined ? <PanelSkeleton label="Loading file…" /> : <>
        {match && <details open><summary>YAML frontmatter</summary><pre>{match[1]}</pre></details>}
        <div className="markdown-source"><Markdown skipHtml components={{ img: ({ alt }) => <span>{alt}</span>, a: ({ children }) => <span>{children}</span> }}>{match ? markdown.slice(match[0].length) : markdown}</Markdown></div>
      </>}
    </article>}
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
      <label>Layout <select aria-label="Diff layout" value={layout} onChange={e => setLayout(e.target.value === 'split' ? 'split' : 'unified')}><option value="unified">Unified</option><option value="split">Split</option></select></label></div>
    {diff.files.map(file => <details key={file.path} open><summary>{file.path}</summary>{layout === 'split' ? <SplitPatch patch={file.patch} /> : <pre className="story-patch">{file.patch.split('\n').map((line, i) =>
      <span key={i} className={line.startsWith('+') ? 'diff-added' : line.startsWith('-') ? 'diff-removed' : line.startsWith('@@') ? 'diff-hunk' : undefined}>{line}{'\n'}</span>)}</pre>}</details>)}
    {!diff.files.length && <p className="hint">No Story changes in this revision.</p>}
  </div>
}

const tabs = [{ id: 'outline', name: 'Outline', Icon: BookOpen }, { id: 'explorer', name: 'Explorer', Icon: FileText }, { id: 'diff', name: 'Diff', Icon: GitCompare }, { id: 'timeline', name: 'Timeline', Icon: History }] as const
type InspectorTab = typeof tabs[number]['id']
export type InspectorSelection = { tab: InspectorTab; revision?: InspectorRevision }
export function Inspector({ threadId, selection, onForked }: { threadId?: string; selection?: InspectorSelection; onForked?: (id: string) => Promise<void> } = {}) {
  return threadId ? <ConnectedInspector threadId={threadId} selection={selection} onForked={onForked} /> :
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
function ConnectedInspector({ threadId, selection, onForked }: { threadId: string; selection?: InspectorSelection; onForked?: (id: string) => Promise<void> }) {
  const client = useQueryClient()
  const [tab, setTab] = useState<InspectorTab>('outline')
  const [selected, select] = useState<string>()
  const [selectionRevision, setRevision] = useState<InspectorRevision>()
  const approval = typeof selectionRevision === 'object' ? selectionRevision : undefined
  const revision = typeof selectionRevision === 'string' ? selectionRevision : approval?.draftSha
  const [activity, setActivity] = useState<Activity>()
  const query = useQuery({ queryKey: ['story-catalog', threadId], queryFn: () => getStoryCatalog({ data: threadId }),
    refetchOnWindowFocus: false, refetchOnReconnect: false })
  const catalog = query.data
  const file = useQuery({ queryKey: ['story-file', threadId, catalog?.revision, selected],
    queryFn: () => getStoryFile({ data: { threadId, path: selected!, revision: catalog!.revision } }),
    enabled: tab === 'explorer' && Boolean(catalog && selected && catalog.files.some(f => f.path === selected)) })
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
    }, enabled: tab === 'diff' && Boolean(diffRevision) })
  useEffect(() => {
    if (selection) { setTab(selection.tab); setRevision(selection.revision) }
  }, [selection])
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
        const revision = inspection && revisionKey(inspection)
        if (revision && (!current || revisionKey(current) !== revision) && requestedRevision.current !== revision) {
          requestedRevision.current = revision
          refreshCatalog()
        }
        else if (previous && previous.inspection?.checkpointId !== inspection?.checkpointId) refreshHistory()
      },
      onProgress: data => {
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
  const error = tab === 'timeline' ? timeline.error : query.error ?? (tab === 'explorer' ? file.error : tab === 'diff' ? diff.error : null)
  return <InspectorTabs tab={tab} setTab={setTab}>
    {error && <p className="error" role="alert">{error.message}</p>}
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
      }} /> : <PanelSkeleton label="Loading checkpoints…" /> : !catalog ? <PanelSkeleton label="Loading Story…" /> : <>
      <div className="story-revision muted">{catalog.draftSha ? 'Staged draft' : 'Committed revision'} · {catalog.revision.slice(0, 8)}</div>
      {tab === 'outline' && <Outline catalog={catalog} highlights={recordHighlights(catalog, activity)} open={path => { select(path); setTab('explorer') }} />}
      {tab === 'explorer' && <Explorer files={catalog.files} selected={catalog.files.some(f => f.path === selected) ? selected : undefined} select={select} markdown={file.data?.markdown} />}
      {tab === 'diff' && <div className="story-inspector-body"><label>Revision <select aria-label="Diff revision" value={revision ?? ''} onChange={e => setRevision(e.target.value || undefined)}>
        {revision && !commits.some(c => c.sha === revision) && !historical.has(revision) && <option value={revision}>{revision.slice(0, 8)} · Selected checkpoint</option>}
        <option value="">{catalog.draftSha ? 'Active staged draft' : 'Current commit'}</option>
        {commits.map(c => <option key={c.sha} value={c.sha}>{c.sha.slice(0, 8)} · {c.subject}</option>)}
        {[...historical].filter(([sha]) => !commits.some(c => c.sha === sha)).map(([sha, label]) =>
          <option key={sha} value={sha}>{sha.slice(0, 8)} · {label}</option>)}
      </select></label>
        {commitsQuery.hasNextPage && <button type="button" className="navigation" disabled={commitsQuery.isFetchingNextPage} onClick={() => void commitsQuery.fetchNextPage()}>{commitsQuery.isFetchingNextPage ? 'Loading older commits…' : 'Load older commits'}</button>}
        {commitsQuery.error && <div><p className="error" role="alert">{commitsQuery.error.message}</p>
          <button type="button" className="navigation" onClick={() => { void query.refetch(); void commitsQuery.refetch() }}>Refresh history</button></div>}{history.error && <p className="error" role="alert">{history.error.message}</p>}{diff.data ? <Diff diff={diff.data} /> : <PanelSkeleton label="Loading diff…" />}</div>}
    </>}
  </InspectorTabs>
}
