import { useEffect, useMemo, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  Background,
  Controls,
  MarkerType,
  ReactFlow,
  useNodesInitialized,
  useReactFlow,
  type Edge,
  type Node,
  type Viewport,
} from '@xyflow/react'
import { ChevronRight, Compass, ExternalLink, RefreshCw, SlidersHorizontal } from 'lucide-react'
import { Collapsible } from '@base-ui/react/collapsible'
import { Alert } from './ui/alert'
import { Badge } from './ui/badge'
import { Button } from './ui/button'
import { Card, CardContent } from './ui/card'
import { Checkbox } from './ui/checkbox'
import { PanelSkeleton } from './ui/panel-skeleton'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select'
import { getStoryGraph } from '../lib/studio.functions'
import type { Catalog, GraphScope, Highlight, StoryGraph, StoryRecord, TraceHighlight } from '../lib/story-inspector'
import {
  defaultStoryGraphPreferences,
  projectStoryGraphView,
  readStoryGraphPreferences,
  resolveGraphCameraAction,
  saveStoryGraphPreferences,
  selectDefaultGraphFocus,
  type GraphFocusRequest,
  type StoryGraphLimit,
  type StoryGraphPreferences,
  type StoryGraphViewport,
} from '../lib/story-graph-preferences'

export class GraphRequestError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message)
  }
}

export type FetchStoryGraph = (
  params: { threadId: string; id: string; scope: GraphScope; revision?: string },
  signal?: AbortSignal,
) => Promise<StoryGraph>

async function defaultFetchStoryGraph(
  params: { threadId: string; id: string; scope: GraphScope; revision?: string },
  signal?: AbortSignal,
): Promise<StoryGraph> {
  try {
    return await getStoryGraph({ data: params, signal })
  } catch (error) {
    if (error instanceof Response) {
      let message = 'Unable to load Story Graph.'
      try {
        const parsed = await error.clone().json() as { error?: unknown }
        if (typeof parsed.error === 'string' && parsed.error.trim()) message = parsed.error
      } catch {
        const text = await error.clone().text().catch(() => '')
        if (text.trim()) message = text
      }
      throw new GraphRequestError(message, error.status)
    }
    throw error
  }
}

function useElementVisible(el: HTMLDivElement | null) {
  const [visible, setVisible] = useState(true)
  useEffect(() => {
    if (!el || typeof document === 'undefined') return
    const check = () => setVisible(!el.closest('[hidden]'))
    check()
    const observer = new MutationObserver(check)
    let ancestor: HTMLElement | null = el.parentElement
    while (ancestor) {
      observer.observe(ancestor, { attributes: true, attributeFilter: ['hidden'] })
      ancestor = ancestor.parentElement
    }
    return () => observer.disconnect()
  }, [el])
  return el ? visible && !el.closest('[hidden]') : false
}

const highlightBadgeClass: Record<Highlight, string> = {
  working: 'bg-working-bg text-working',
  staged: 'bg-staged-bg text-staged',
  verified: 'bg-verified-bg text-verified',
}

const limitOptions: { value: string; label: string }[] = [
  { value: '16', label: '16 nodes' },
  { value: '40', label: '40 nodes' },
  { value: '80', label: '80 nodes' },
]

function GraphCameraController({
  visible,
  visibleNodeIds,
  focusRequest,
  followActivity,
  activeHighlightIds,
  hasSavedViewport,
  cameraState,
  onFocusHandled,
  onProgrammaticMoveStart,
  onProgrammaticMoveEnd,
}: {
  visible: boolean
  visibleNodeIds: ReadonlySet<string>
  focusRequest: GraphFocusRequest | null
  followActivity: boolean
  activeHighlightIds: readonly string[]
  hasSavedViewport: boolean
  cameraState: { current: { handledFocusToken: number | null; initialCameraSettled: boolean; lastFollowedKey: string } }
  onFocusHandled?: (token: number) => void
  onProgrammaticMoveStart: () => void
  onProgrammaticMoveEnd: () => void
}) {
  const flow = useReactFlow()
  const nodesInitialized = useNodesInitialized()

  const visibleKey = useMemo(() => [...visibleNodeIds].sort().join('|'), [visibleNodeIds])
  const highlightKey = useMemo(() => [...activeHighlightIds].sort().join('|'), [activeHighlightIds])

  useEffect(() => {
    if (!visible || !visibleNodeIds.size) return
    const readyToMove = nodesInitialized || flow.getNodes().length > 0
    if (!readyToMove) return

    const action = resolveGraphCameraAction({
      visibleNodeIds,
      focusRequest,
      handledFocusToken: cameraState.current.handledFocusToken,
      followActivity,
      activeHighlightIds,
      lastFollowedKey: cameraState.current.lastFollowedKey,
      hasSavedViewport,
      initialCameraSettled: cameraState.current.initialCameraSettled,
    })

    if (action.kind === 'none') return
    onProgrammaticMoveStart()
    if (action.kind === 'focus-node') {
      cameraState.current.handledFocusToken = action.token
      cameraState.current.initialCameraSettled = true
      onFocusHandled?.(action.token)
      void Promise.resolve(flow.fitView({ nodes: [{ id: action.nodeId }], padding: 0.45, duration: 0 }))
        .finally(onProgrammaticMoveEnd)
    } else if (action.kind === 'follow-activity') {
      cameraState.current.lastFollowedKey = action.key
      cameraState.current.initialCameraSettled = true
      void Promise.resolve(flow.fitView({ nodes: action.nodeIds.map(id => ({ id })), padding: 0.3, duration: 0 }))
        .finally(onProgrammaticMoveEnd)
    } else if (action.kind === 'initial-fit') {
      cameraState.current.initialCameraSettled = true
      void Promise.resolve(flow.fitView({ padding: 0.25, duration: 0 }))
        .finally(onProgrammaticMoveEnd)
    }
  }, [
    visible,
    nodesInitialized,
    flow,
    visibleKey,
    highlightKey,
    focusRequest,
    followActivity,
    hasSavedViewport,
    cameraState,
    visibleNodeIds,
    activeHighlightIds,
    onFocusHandled,
    onProgrammaticMoveStart,
    onProgrammaticMoveEnd,
  ])

  return null
}

export type StoryRelationshipGraphProps = {
  storyId: string
  threadId: string
  catalog: Catalog
  highlights: Record<string, Highlight>
  traceHighlight?: TraceHighlight
  selectedRecordId?: string
  focusRequest?: GraphFocusRequest | null
  onFocusHandled?: (token: number) => void
  onFocusChange?: (recordId: string) => void
  onOpenInExplorer: (record: StoryRecord) => void
  navigation?: { recordId?: string; scope: GraphScope; onScopeChange: (scope: GraphScope) => void }
  fetchGraph?: FetchStoryGraph
}

export function StoryRelationshipGraph(props: StoryRelationshipGraphProps) {
  return <ConnectedStoryRelationshipGraph key={props.storyId + ':' + props.threadId} {...props} />
}

function ConnectedStoryRelationshipGraph({
  storyId,
  threadId,
  catalog,
  highlights,
  traceHighlight,
  selectedRecordId,
  focusRequest = null,
  onFocusHandled,
  onFocusChange,
  onOpenInExplorer,
  navigation,
  fetchGraph = defaultFetchStoryGraph,
}: StoryRelationshipGraphProps) {
  const [canvasEl, setCanvasEl] = useState<HTMLDivElement | null>(null)
  const visible = useElementVisible(canvasEl)
  const programmaticMovesRef = useRef(0)
  // A revision fetch can unmount the canvas, but must not replay a handled URL focus.
  const cameraState = useRef({ handledFocusToken: null as number | null, initialCameraSettled: false, lastFollowedKey: '' })

  const [ready, setReady] = useState(false)
  const [prefs, setPrefs] = useState<StoryGraphPreferences>(defaultStoryGraphPreferences)
  const scope = navigation?.scope ?? prefs.scope
  const setScope = (next: GraphScope) => {
    if (navigation) navigation.onScopeChange(next)
    else setPrefs(p => ({ ...p, scope: next }))
  }
  const [savedViewport, setSavedViewport] = useState<StoryGraphViewport | null>(null)
  const [focusedId, setFocusedId] = useState<string | null>(() => {
    if (focusRequest) return focusRequest.recordId
    const initial = selectedRecordId ?? null
    if (initial && catalog.records.some(r => r.id === initial)) return initial
    const initialWorking = Object.entries(highlights).filter(([, s]) => s === 'working').map(([id]) => id)
    return selectDefaultGraphFocus(catalog.records, [...catalog.milestoneIds, ...initialWorking])
  })
  const [inspectedNodeId, setInspectedNodeId] = useState<string | null>(focusRequest?.recordId ?? null)
  const lastFocusTokenRef = useRef<number | null>(focusRequest?.token ?? null)

  // Hydrate validated per-(storyId, threadId) preferences before mounting React Flow.
  useEffect(() => {
    const loaded = readStoryGraphPreferences(storyId, threadId)
    setPrefs(loaded)
    setSavedViewport(loaded.viewport)
    setReady(true)
  }, [storyId, threadId])

  // Persist non-viewport filter/follow preferences once hydrated.
  useEffect(() => {
    if (!ready) return
    saveStoryGraphPreferences(storyId, threadId, {
      ...(!navigation ? { scope: prefs.scope } : {}),
      type: prefs.type,
      limit: prefs.limit,
      connectedOnly: prefs.connectedOnly,
      collapseOuter: prefs.collapseOuter,
      followActivity: prefs.followActivity,
    })
  }, [ready, storyId, threadId, Boolean(navigation), prefs.scope, prefs.type, prefs.limit, prefs.connectedOnly, prefs.collapseOuter, prefs.followActivity])

  // Apply explicit external focus requests (Outline "Focus in Graph" or Trace navigation).
  useEffect(() => {
    if (!focusRequest || focusRequest.token === lastFocusTokenRef.current) return
    lastFocusTokenRef.current = focusRequest.token
    setFocusedId(focusRequest.recordId)
    setInspectedNodeId(focusRequest.recordId)
  }, [focusRequest])

  const catalogById = useMemo(() => new Map(catalog.records.map(r => [r.id, r])), [catalog.records])

  // Latch auto-focus only when no valid focused record is held (never re-focusing on live SSE highlight updates).
  useEffect(() => {
    if (focusRequest || (focusedId && catalogById.has(focusedId))) return
    const workingNow = Object.entries(highlights).filter(([, s]) => s === 'working').map(([id]) => id)
    const next = selectDefaultGraphFocus(catalog.records, [...catalog.milestoneIds, ...workingNow])
    if (next !== focusedId) setFocusedId(next)
  }, [focusedId, focusRequest, catalogById, catalog.records, catalog.milestoneIds, highlights])

  // URL focus is authoritative, including Back to an entry without a record.
  const [defaultFocusId, setDefaultFocusId] = useState(() => selectDefaultGraphFocus(catalog.records, [...catalog.milestoneIds, ...Object.entries(highlights).filter(([, state]) => state === 'working').map(([id]) => id)]))
  useEffect(() => {
    if (defaultFocusId && catalogById.has(defaultFocusId)) return
    setDefaultFocusId(selectDefaultGraphFocus(catalog.records, [...catalog.milestoneIds, ...Object.entries(highlights).filter(([, state]) => state === 'working').map(([id]) => id)]))
  }, [defaultFocusId, catalogById, catalog.records, catalog.milestoneIds, highlights])
  useEffect(() => {
    if (navigation && !navigation.recordId) setInspectedNodeId(null)
  }, [Boolean(navigation), navigation?.recordId])
  const intendedFocusId = navigation ? navigation.recordId ?? defaultFocusId :
    focusRequest && focusRequest.token !== lastFocusTokenRef.current ? focusRequest.recordId : focusedId
  const missingRequestedId = focusRequest && intendedFocusId === focusRequest.recordId && !catalogById.has(focusRequest.recordId)
    ? focusRequest.recordId : null
  const activeFocusId = intendedFocusId && catalogById.has(intendedFocusId) ? intendedFocusId : null

  const graphQuery = useQuery({
    queryKey: ['story-graph', threadId, catalog.revision, activeFocusId, scope] as const,
    queryFn: async ({ signal }) => {
      const requestedId = activeFocusId!
      const requestedScope = scope
      const requestedRevision = catalog.revision
      const graph = await fetchGraph({
        threadId,
        id: requestedId,
        scope: requestedScope,
        revision: requestedRevision,
      }, signal)
      return { threadId, revision: requestedRevision, id: requestedId, scope: requestedScope, graph }
    },
    enabled: ready && Boolean(activeFocusId),
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  })

  // Discard stale responses strictly keyed by (threadId, revision, id, scope).
  const currentGraph = useMemo(() => {
    const data = graphQuery.data
    if (!data || !activeFocusId) return null
    if (
      data.threadId !== threadId ||
      data.revision !== catalog.revision ||
      data.id !== activeFocusId ||
      data.scope !== scope ||
      data.graph.revision !== catalog.revision ||
      data.graph.selectedId !== activeFocusId ||
      data.graph.scope !== scope
    ) {
      return null
    }
    return data.graph
  }, [graphQuery.data, threadId, catalog.revision, activeFocusId, scope])

  // Pure native topology projection (kept strictly separate from live SSE/Trace overlays).
  const projected = useMemo(() => {
    if (!currentGraph) return null
    return projectStoryGraphView(currentGraph, {
      type: prefs.type,
      connectedOnly: prefs.connectedOnly,
      collapseOuter: prefs.collapseOuter,
      limit: prefs.limit,
    })
  }, [currentGraph, prefs.type, prefs.connectedOnly, prefs.collapseOuter, prefs.limit])

  const visibleNodeIds = useMemo(
    () => new Set(projected?.records.map(item => item.record.id) ?? []),
    [projected],
  )

  const activeInspectedId = inspectedNodeId && visibleNodeIds.has(inspectedNodeId) ? inspectedNodeId : null
  const inspectedRecord = activeInspectedId ? currentGraph?.records.find(r => r.id === activeInspectedId) ?? null : null

  const nodes: Node[] = useMemo(() => {
    if (!projected || !currentGraph) return []
    return projected.records.map(({ record, position }) => {
      const activityState = highlights[record.id]
      const traced = Boolean(
        traceHighlight && (traceHighlight.paths.includes(record.path) || traceHighlight.milestoneId === record.id),
      )
      const isFocused = record.id === currentGraph.selectedId
      const isSelected = record.id === activeInspectedId
      const classNames = ['story-graph-node']
      if (isFocused) classNames.push('story-graph-node-focused')
      if (isSelected) classNames.push('story-graph-node-selected')
      if (activityState) classNames.push('story-graph-node-' + activityState)
      if (traced) classNames.push(traceHighlight?.pinned ? 'story-graph-node-trace-pinned' : 'story-graph-node-trace')
      return {
        id: record.id,
        position,
        selected: isSelected,
        className: classNames.join(' '),
        data: {
          label: (
            <div className="grid gap-1 text-left">
              <div className="font-medium leading-tight wrap-anywhere">{record.title}</div>
              <div className="flex flex-wrap items-center gap-1 text-[11px] text-muted-foreground">
                <span>{record.type}</span>
                {isFocused && <Badge variant="secondary" className="px-1 py-0 text-[10px]">Focus</Badge>}
                {activityState && <Badge className={`px-1 py-0 text-[10px] ${highlightBadgeClass[activityState]}`}>{activityState}</Badge>}
                {traced && <Badge variant={traceHighlight?.pinned ? 'default' : 'secondary'} className="px-1 py-0 text-[10px]">{traceHighlight?.pinned ? 'Pinned trace' : 'Trace'}</Badge>}
              </div>
            </div>
          ),
        },
      }
    })
  }, [projected, currentGraph, highlights, traceHighlight, activeInspectedId])

  const edges: Edge[] = useMemo(() => {
    if (!projected) return []
    const showAllLabels = projected.records.length <= 16
    return projected.edges.map(edge => {
      const incident = Boolean(activeInspectedId && (edge.source === activeInspectedId || edge.target === activeInspectedId))
      const dimmed = Boolean(activeInspectedId && !incident)
      return {
        id: `${edge.source}->${edge.target}:${edge.code}`,
        source: edge.source,
        target: edge.target,
        label: showAllLabels || incident ? edge.code.replaceAll('-', ' ') : undefined,
        markerEnd: { type: MarkerType.ArrowClosed },
        className: incident ? 'story-graph-edge-incident' : dimmed ? 'story-graph-edge-dimmed' : 'story-graph-edge',
        zIndex: incident ? 10 : 0,
        data: { code: edge.code, incident },
      }
    })
  }, [projected, activeInspectedId])

  const incidentEdges = useMemo(() => {
    if (!projected || !activeInspectedId) return []
    return projected.edges.filter(edge => edge.source === activeInspectedId || edge.target === activeInspectedId)
  }, [projected, activeInspectedId])

  const activeHighlightIds = useMemo(() => Object.keys(highlights), [highlights])

  const typeOptions = useMemo(() => {
    const types = projected?.availableTypes ?? [...new Set(catalog.records.map(r => r.type))].sort()
    const list = [{ value: 'all', label: 'All types' }, ...types.map(t => ({ value: t, label: t }))]
    if (prefs.type !== 'all' && !types.includes(prefs.type)) {
      list.push({ value: prefs.type, label: prefs.type })
    }
    return list
  }, [projected?.availableTypes, catalog.records, prefs.type])

  const recordOptions = useMemo(
    () => [...catalog.records]
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map(r => ({ value: r.id, label: `${r.title} (${r.type})` })),
    [catalog.records],
  )

  const rememberViewport = (event: MouseEvent | TouchEvent | null, viewport: Viewport) => {
    if (!ready || !visible) return
    const next: StoryGraphViewport = { x: viewport.x, y: viewport.y, zoom: viewport.zoom }
    setSavedViewport(next)
    if (programmaticMovesRef.current === 0 || event !== null) saveStoryGraphPreferences(storyId, threadId, { viewport: next })
  }

  const focusNode = (id: string) => {
    setFocusedId(id)
    setInspectedNodeId(id)
    onFocusChange?.(id)
    if (focusRequest && focusRequest.recordId !== id) onFocusHandled?.(focusRequest.token)
  }

  if (!catalog.records.length && missingRequestedId) {
    return <div className="story-inspector-body p-2 flex flex-col gap-1.5 min-w-0 [&>*]:shrink-0 [&_details_summary]:cursor-pointer [&_h3]:font-semibold [&_h3]:mb-1" aria-label="Story Graph">
      <Alert variant="destructive">Requested record {missingRequestedId} is not available in this revision.</Alert>
      <p className="text-muted-foreground text-[12px]">No canonical Story records are available at this revision.</p>
    </div>
  }

  if (!catalog.records.length) {
    return (
      <div className="story-inspector-body p-2 flex flex-col gap-1.5 min-w-0 [&>*]:shrink-0 [&_details_summary]:cursor-pointer [&_h3]:font-semibold [&_h3]:mb-1" aria-label="Story Graph">
        <div className="grid justify-items-center content-center gap-2 m-auto text-center text-muted-foreground p-5 [&_strong]:text-foreground">
          <strong>No canonical Story records yet</strong>
          <p>Once canonical Story records exist in this Thread, their native relationships will appear here.</p>
        </div>
      </div>
    )
  }

  if (!ready) {
    return (
      <div className="story-inspector-body p-2 flex flex-col gap-1.5 min-w-0 [&>*]:shrink-0 [&_details_summary]:cursor-pointer [&_h3]:font-semibold [&_h3]:mb-1" aria-label="Story Graph">
        <PanelSkeleton label="Restoring Graph preferences…" />
      </div>
    )
  }

  const graphError = graphQuery.error as (Error & { status?: number }) | null

  return (
    <div className="story-inspector-body p-2 flex flex-col gap-1.5 min-w-0 [&>*]:shrink-0 [&_details_summary]:cursor-pointer [&_h3]:font-semibold [&_h3]:mb-1 story-graph-panel flex-[1_1_0] min-h-0 overflow-auto" aria-label="Story Graph">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="text-xs text-muted-foreground">
            Focused record: <strong className="text-foreground">{activeFocusId ? catalogById.get(activeFocusId)?.title ?? activeFocusId : 'None'}</strong>
          </div>
        </div>
        <Button type="button" size="sm" variant="ghost" disabled={!activeFocusId || graphQuery.isFetching} onClick={() => void graphQuery.refetch()}>
          <RefreshCw className="size-3.5" />Refresh
        </Button>
      </div>

      <Collapsible.Root className="max-h-[35%] overflow-auto shrink-0 px-1 py-1 border-b border-border">
        <Collapsible.Trigger className="group flex w-full items-center gap-1.5 text-left text-xs font-medium">
          <ChevronRight className="size-3.5 shrink-0 group-data-[panel-open]:rotate-90" />
          <SlidersHorizontal className="size-3.5 shrink-0" />
          <span>Graph controls</span>
          <Badge variant="outline" className="ml-auto">{scope === 'related' ? 'Related' : 'Focused'}</Badge>
          {prefs.followActivity && <Badge variant="secondary">Following activity</Badge>}
        </Collapsible.Trigger>
        <Collapsible.Panel className="mt-2 grid gap-2 pt-1">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <div className="grid gap-1">
              <span className="text-xs text-muted-foreground">Scope</span>
              <Select
                items={[{ value: 'focused', label: 'Focused' }, { value: 'related', label: 'Related' }]}
                value={scope}
                onValueChange={value => {
                  if (value === 'focused' || value === 'related') setScope(value)
                }}
              >
                <SelectTrigger aria-label="Graph scope" className="w-full"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="focused">Focused</SelectItem>
                  <SelectItem value="related">Related</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="grid gap-1">
              <span className="text-xs text-muted-foreground">Record type</span>
              <Select
                items={typeOptions}
                value={prefs.type}
                onValueChange={value => { if (value) setPrefs(p => ({ ...p, type: value })) }}
              >
                <SelectTrigger aria-label="Graph record type" className="w-full"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {typeOptions.map(option => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div className="grid gap-1">
              <span className="text-xs text-muted-foreground">Node cap</span>
              <Select
                items={limitOptions}
                value={String(prefs.limit)}
                onValueChange={value => {
                  const parsed = Number(value)
                  if (parsed === 16 || parsed === 40 || parsed === 80) setPrefs(p => ({ ...p, limit: parsed as StoryGraphLimit }))
                }}
              >
                <SelectTrigger aria-label="Graph node cap" className="w-full"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {limitOptions.map(option => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
          </div>
          <div className="flex flex-wrap gap-x-4 gap-y-2 pt-1 text-xs">
            <label className="flex cursor-pointer items-center gap-1.5">
              <Checkbox checked={prefs.connectedOnly} onCheckedChange={checked => setPrefs(p => ({ ...p, connectedOnly: Boolean(checked) }))} />
              <span>Connected only</span>
            </label>
            <label className="flex cursor-pointer items-center gap-1.5">
              <Checkbox checked={prefs.collapseOuter} onCheckedChange={checked => setPrefs(p => ({ ...p, collapseOuter: Boolean(checked) }))} />
              <span>Collapse outer ring</span>
            </label>
            <label className="flex cursor-pointer items-center gap-1.5">
              <Checkbox checked={prefs.followActivity} onCheckedChange={checked => setPrefs(p => ({ ...p, followActivity: Boolean(checked) }))} />
              <span>Follow activity</span>
            </label>
          </div>
        </Collapsible.Panel>
      </Collapsible.Root>

      {missingRequestedId || graphError ? (
        <Card size="sm">
          <CardContent className="grid gap-3 pt-3">
            <Alert variant="destructive">{missingRequestedId ? 'Requested record ' + missingRequestedId + ' is not available in this revision.' : graphError?.message}</Alert>
            {!missingRequestedId && <div className="flex flex-wrap items-center gap-2">
              {scope === 'related' && (
                <Button type="button" size="sm" onClick={() => setScope('focused')}>
                  Switch to Focused scope
                </Button>
              )}
              <Button type="button" size="sm" variant="outline" onClick={() => void graphQuery.refetch()}>
                Retry
              </Button>
            </div>}
            <div className="grid gap-1">
              <span className="text-xs text-muted-foreground">Select another record</span>
              <Select
                items={recordOptions}
                value={activeFocusId ?? ''}
                onValueChange={value => { if (value) focusNode(value) }}
              >
                <SelectTrigger aria-label="Select another record" className="w-full"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {recordOptions.map(option => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
          </CardContent>
        </Card>
      ) : !currentGraph || !projected ? (
        <PanelSkeleton label="Loading native Story Graph…" />
      ) : (
        <>
          <p className="text-muted-foreground text-[12px]" role="status">
            {projected.records.length} visible records · {projected.edges.length} native links
            {projected.collapsedCount > 0 ? ` · ${projected.collapsedCount} outer ring collapsed` : ''}
            {projected.hiddenCount > 0 ? ` · ${projected.hiddenCount} hidden by cap` : ''}
            {` · ${currentGraph.records.length}/${currentGraph.maxFiles} manifest files`}
          </p>

          {inspectedRecord && (
            <div aria-label="Selected Graph record" className="flex flex-wrap items-center gap-1 border-b border-border py-1">
                <div className="min-w-0 flex-1">
                  <div className="font-medium wrap-anywhere">{inspectedRecord.title}</div>
                  <div className="text-xs text-muted-foreground">
                    {inspectedRecord.type} · {inspectedRecord.status} · {incidentEdges.length} incident {incidentEdges.length === 1 ? 'link' : 'links'}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button type="button" size="sm" variant="outline" onClick={() => onOpenInExplorer(inspectedRecord)}>
                    <ExternalLink className="size-3.5" />Open in Files
                  </Button>
                  <Button type="button" size="sm" onClick={() => focusNode(inspectedRecord.id)}>
                    <Compass className="size-3.5" />Focus neighborhood
                  </Button>
                </div>
            </div>
          )}

          <div ref={setCanvasEl} className="story-graph-canvas flex-[1_1_0] min-h-[min(120px,40%)] w-full border border-border rounded-lg overflow-hidden bg-background" aria-label="Interactive Story relationship graph">
            <ReactFlow
              nodes={nodes}
              edges={edges}
              defaultViewport={savedViewport ?? undefined}
              fitView={false}
              onMoveEnd={rememberViewport}
              onNodeClick={(_, node) => setInspectedNodeId(node.id)}
              onNodeDoubleClick={(_, node) => focusNode(node.id)}
              onPaneClick={() => setInspectedNodeId(null)}
              zoomOnDoubleClick={false}
              nodesDraggable={false}
              nodesConnectable={false}
              edgesReconnectable={false}
              deleteKeyCode={null}
              proOptions={{ hideAttribution: true }}
            >
              <Background gap={20} />
              <Controls showInteractive={false} />
              <GraphCameraController
                visible={visible}
                visibleNodeIds={visibleNodeIds}
                focusRequest={focusRequest}
                followActivity={prefs.followActivity}
                activeHighlightIds={activeHighlightIds}
                hasSavedViewport={savedViewport !== null}
                cameraState={cameraState}
                onFocusHandled={onFocusHandled}
                onProgrammaticMoveStart={() => { programmaticMovesRef.current++ }}
                onProgrammaticMoveEnd={() => {
                  queueMicrotask(() => {
                    programmaticMovesRef.current = Math.max(0, programmaticMovesRef.current - 1)
                  })
                }}
              />
            </ReactFlow>
          </div>

          {!projected.edges.length && (
            <p className="p-1.5 text-muted-foreground text-[12px]">No native relationship links between the currently visible records.</p>
          )}

          {projected.edges.length > 0 && (
            <Collapsible.Root className="max-h-[35%] overflow-auto shrink-0 px-1 py-1 border-b border-border">
              <Collapsible.Trigger className="group flex w-full items-center gap-1 text-left text-xs font-medium">
                <ChevronRight className="size-3.5 shrink-0 group-data-[panel-open]:rotate-90" />
                <span>Native links ({projected.edges.length})</span>
              </Collapsible.Trigger>
              <Collapsible.Panel className="mt-2 grid gap-1 text-xs">
                {projected.edges.map(edge => (
                  <div key={`${edge.source}->${edge.target}:${edge.code}`} className="flex flex-wrap items-center gap-1">
                    <Button type="button" variant="ghost" size="xs" onClick={() => setInspectedNodeId(edge.source)}>
                      {catalogById.get(edge.source)?.title ?? edge.source}
                    </Button>
                    <span className="text-muted-foreground">— {edge.code.replaceAll('-', ' ')} →</span>
                    <Button type="button" variant="ghost" size="xs" onClick={() => setInspectedNodeId(edge.target)}>
                      {catalogById.get(edge.target)?.title ?? edge.target}
                    </Button>
                  </div>
                ))}
              </Collapsible.Panel>
            </Collapsible.Root>
          )}
        </>
      )}
    </div>
  )
}
