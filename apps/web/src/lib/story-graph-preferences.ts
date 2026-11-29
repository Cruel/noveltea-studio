import type { GraphScope, StoryGraph, StoryGraphEdge, StoryRecord } from './story-inspector'

export type StoryGraphLimit = 16 | 40 | 80
export type StoryGraphViewport = { x: number; y: number; zoom: number }
export type StoryGraphPreferences = {
  scope: GraphScope
  type: string
  limit: StoryGraphLimit
  connectedOnly: boolean
  collapseOuter: boolean
  followActivity: boolean
  viewport: StoryGraphViewport | null
}

export const defaultStoryGraphPreferences: StoryGraphPreferences = {
  scope: 'focused',
  type: 'all',
  limit: 16,
  connectedOnly: false,
  collapseOuter: true,
  followActivity: false,
  viewport: null,
}

const VALID_LIMITS: readonly StoryGraphLimit[] = [16, 40, 80]

export function storyGraphPreferencesKey(storyId: string, threadId: string) {
  return 'noveltea.story-graph.v1:' + encodeURIComponent(storyId) + ':' + encodeURIComponent(threadId)
}

function parseViewport(raw: unknown): StoryGraphViewport | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const candidate = raw as { x?: unknown; y?: unknown; zoom?: unknown }
  if (typeof candidate.x !== 'number' || typeof candidate.y !== 'number' || typeof candidate.zoom !== 'number') return null
  if (!Number.isFinite(candidate.x) || !Number.isFinite(candidate.y) || !Number.isFinite(candidate.zoom)) return null
  if (candidate.zoom < 0.1 || candidate.zoom > 4) return null
  return { x: candidate.x, y: candidate.y, zoom: candidate.zoom }
}

export function parseStoryGraphPreferences(raw: string | null): StoryGraphPreferences {
  if (!raw) return { ...defaultStoryGraphPreferences }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ...defaultStoryGraphPreferences }
    const value = parsed as Partial<StoryGraphPreferences>
    return {
      scope: value.scope === 'related' ? 'related' : 'focused',
      type: typeof value.type === 'string' && value.type.length > 0 && value.type.length <= 80 ? value.type : 'all',
      limit: VALID_LIMITS.includes(value.limit as StoryGraphLimit) ? (value.limit as StoryGraphLimit) : 16,
      connectedOnly: value.connectedOnly === true,
      collapseOuter: value.collapseOuter !== false,
      followActivity: value.followActivity === true,
      viewport: parseViewport(value.viewport),
    }
  } catch {
    return { ...defaultStoryGraphPreferences }
  }
}

export function readStoryGraphPreferences(storyId: string, threadId: string): StoryGraphPreferences {
  if (typeof window === 'undefined') return { ...defaultStoryGraphPreferences }
  try {
    return parseStoryGraphPreferences(window.localStorage.getItem(storyGraphPreferencesKey(storyId, threadId)))
  } catch {
    return { ...defaultStoryGraphPreferences }
  }
}

export function saveStoryGraphPreferences(storyId: string, threadId: string, update: Partial<StoryGraphPreferences>): void {
  if (typeof window === 'undefined') return
  try {
    const previous = readStoryGraphPreferences(storyId, threadId)
    const merged: StoryGraphPreferences = {
      ...previous,
      ...update,
      viewport: update.viewport === undefined ? previous.viewport : parseViewport(update.viewport),
    }
    window.localStorage.setItem(storyGraphPreferencesKey(storyId, threadId), JSON.stringify(merged))
  } catch {
    /* Private browsing or disabled storage may reject writes. */
  }
}

function compareId(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0
}

function firstById(records: readonly StoryRecord[]): string | null {
  let best: string | null = null
  for (const record of records) {
    if (best === null || compareId(record.id, best) < 0) best = record.id
  }
  return best
}

/** Deterministic auto-focus priority (alphabetical id tie-breaker):
 * active working Milestone -> Creative Direction -> first Arc -> first canonical record. */
export function selectDefaultGraphFocus(records: readonly StoryRecord[], activeMilestoneIds: readonly string[] = []): string | null {
  if (!records.length) return null
  if (activeMilestoneIds.length) {
    const activeSet = new Set(activeMilestoneIds)
    const activeMilestones = records.filter(r => r.type === 'milestone' && activeSet.has(r.id))
    const pickedMilestone = firstById(activeMilestones)
    if (pickedMilestone) return pickedMilestone
  }
  const direction = firstById(records.filter(r => r.type === 'creative-direction'))
  if (direction) return direction
  const arc = firstById(records.filter(r => r.type === 'arc'))
  if (arc) return arc
  return firstById(records)
}

export type PositionedGraphRecord = {
  record: StoryRecord
  depth: number
  position: { x: number; y: number }
}

export type ProjectedStoryGraphView = {
  records: PositionedGraphRecord[]
  edges: StoryGraphEdge[]
  hiddenCount: number
  collapsedCount: number
  availableTypes: string[]
  depths: Map<string, number>
}

export type GraphFilterOptions = {
  type: string
  connectedOnly: boolean
  collapseOuter: boolean
  limit: StoryGraphLimit
}

/** Filter pipeline (always retaining selectedId):
 * record type -> connected-only (>= 1 incident edge in loaded neighborhood)
 * -> collapse outer ring (BFS distance >= 2 from selectedId) -> node cap (16 | 40 | 80). */
export function projectStoryGraphView(graph: StoryGraph, options: GraphFilterOptions): ProjectedStoryGraphView {
  const { selectedId } = graph
  const recordById = new Map(graph.records.map(r => [r.id, r]))
  const adjacency = new Map<string, Set<string>>()
  const incidentCounts = new Map<string, number>()

  for (const edge of graph.edges) {
    if (!recordById.has(edge.source) || !recordById.has(edge.target)) continue
    incidentCounts.set(edge.source, (incidentCounts.get(edge.source) ?? 0) + 1)
    incidentCounts.set(edge.target, (incidentCounts.get(edge.target) ?? 0) + 1)
    const fromNeighbors = adjacency.get(edge.source) ?? new Set<string>()
    fromNeighbors.add(edge.target)
    adjacency.set(edge.source, fromNeighbors)
    const toNeighbors = adjacency.get(edge.target) ?? new Set<string>()
    toNeighbors.add(edge.source)
    adjacency.set(edge.target, toNeighbors)
  }

  const depths = new Map<string, number>()
  if (recordById.has(selectedId)) {
    depths.set(selectedId, 0)
    const queue = [selectedId]
    for (let cursor = 0; cursor < queue.length; cursor++) {
      const current = queue[cursor]!
      const nextDepth = depths.get(current)! + 1
      for (const neighbor of adjacency.get(current) ?? []) {
        if (depths.has(neighbor)) continue
        depths.set(neighbor, nextDepth)
        queue.push(neighbor)
      }
    }
  }

  const availableTypes = [...new Set(graph.records.map(r => r.type))].sort(compareId)

  // 1. Record type filter (always retaining selectedId)
  const afterType = graph.records.filter(r => r.id === selectedId || options.type === 'all' || r.type === options.type)

  // 2. Connected-only (>= 1 incident edge in loaded neighborhood; always retaining selectedId)
  const afterConnected = options.connectedOnly
    ? afterType.filter(r => r.id === selectedId || (incidentCounts.get(r.id) ?? 0) >= 1)
    : afterType

  // 3. Collapse outer ring (BFS distance >= 2 from selectedId; always retaining selectedId)
  const afterOuter = options.collapseOuter
    ? afterConnected.filter(r => r.id === selectedId || (depths.get(r.id) ?? Infinity) <= 1)
    : afterConnected
  const collapsedCount = afterConnected.length - afterOuter.length

  // 4. Deterministic sort + node cap (selectedId is guaranteed first)
  const sorted = [...afterOuter].sort((a, b) => {
    if (a.id === selectedId && b.id !== selectedId) return -1
    if (b.id === selectedId && a.id !== selectedId) return 1
    const depthDiff = (depths.get(a.id) ?? Infinity) - (depths.get(b.id) ?? Infinity)
    if (depthDiff !== 0) return depthDiff
    const typeDiff = compareId(a.type, b.type)
    if (typeDiff !== 0) return typeDiff
    return compareId(a.id, b.id)
  })
  const visible = sorted.slice(0, options.limit)
  const hiddenCount = sorted.length - visible.length
  const visibleIds = new Set(visible.map(r => r.id))

  // Layout in deterministic BFS columns centered vertically around y = 0
  const byLevel = new Map<number, StoryRecord[]>()
  for (const record of visible) {
    const depth = depths.get(record.id) ?? Infinity
    const level = Number.isFinite(depth) ? Math.min(depth, 3) : 3
    const bucket = byLevel.get(level) ?? []
    bucket.push(record)
    byLevel.set(level, bucket)
  }
  const positioned: PositionedGraphRecord[] = []
  for (const [level, bucket] of [...byLevel.entries()].sort((a, b) => a[0] - b[0])) {
    const offset = ((bucket.length - 1) * 108) / 2
    bucket.forEach((record, index) => {
      positioned.push({
        record,
        depth: depths.get(record.id) ?? Infinity,
        position: { x: level * 260, y: index * 108 - offset },
      })
    })
  }

  // Strictly server-projected edges whose endpoints are both visible
  const edges = graph.edges.filter(edge => visibleIds.has(edge.source) && visibleIds.has(edge.target))
  return { records: positioned, edges, hiddenCount, collapsedCount, availableTypes, depths }
}

export type GraphFocusRequest = { recordId: string; token: number }
export type GraphCameraAction =
  | { kind: 'focus-node'; nodeId: string; token: number }
  | { kind: 'follow-activity'; nodeIds: string[]; key: string }
  | { kind: 'initial-fit' }
  | { kind: 'none' }

/** Camera precedence:
 * explicit one-shot focusToken > opt-in Follow activity > saved viewport > initial fitView. */
export function resolveGraphCameraAction(input: {
  visibleNodeIds: ReadonlySet<string>
  focusRequest: GraphFocusRequest | null
  handledFocusToken: number | null
  followActivity: boolean
  activeHighlightIds: readonly string[]
  lastFollowedKey: string
  hasSavedViewport: boolean
  initialCameraSettled: boolean
}): GraphCameraAction {
  const {
    visibleNodeIds,
    focusRequest,
    handledFocusToken,
    followActivity,
    activeHighlightIds,
    lastFollowedKey,
    hasSavedViewport,
    initialCameraSettled,
  } = input

  const hasPendingFocus = Boolean(focusRequest && focusRequest.token !== handledFocusToken)
  if (hasPendingFocus && focusRequest) {
    if (visibleNodeIds.has(focusRequest.recordId)) {
      return { kind: 'focus-node', nodeId: focusRequest.recordId, token: focusRequest.token }
    }
    // Wait for the explicitly requested record to load; do not let lower-priority moves steal the camera.
    return { kind: 'none' }
  }

  if (followActivity) {
    const matching = [...new Set(activeHighlightIds)].filter(id => visibleNodeIds.has(id)).sort(compareId)
    if (matching.length > 0) {
      const key = matching.join('|')
      if (key !== lastFollowedKey) return { kind: 'follow-activity', nodeIds: matching, key }
    }
  }

  if (hasSavedViewport) return { kind: 'none' }
  if (!initialCameraSettled && visibleNodeIds.size > 0) return { kind: 'initial-fit' }
  return { kind: 'none' }
}
