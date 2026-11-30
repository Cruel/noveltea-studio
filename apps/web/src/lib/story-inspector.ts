import type { ServiceEvent, ThreadView } from './turn-service'

export type StoryRecord = { id: string; type: string; title: string; status: string; path: string; wordCount?: number }
export type StoryFile = { path: string; size: number; wordCount?: number }
export type StoryCommit = { sha: string; subject: string }
export type StoryHistoryPage = { commits: StoryCommit[]; nextOffset: number | null }
export type StoryCheckpoint = { checkpointId: string; commitSha: string; draftSha: string | null; createdAt: string | null }
export type DurationRange = { min_minutes: number; max_minutes: number }
export type Catalog = {
  revision: string; commitSha: string; draftSha: string | null
  records: StoryRecord[]; files: StoryFile[]; diagnostics: { code: string; message: string; path?: string }[]
  valid: boolean; readiness: Record<string, string>; approvedReadiness: Record<string, string>
  totalWordCount: number | null; routes: { id: string; wordCount: number | null; totalMinutes: DurationRange | null }[]
  stagedPaths: string[]; verifiedPaths: string[]; milestoneIds: string[]
}
export type StoryDiff = { revision: string; base: string | null; files: { path: string; patch: string }[] }
export type InspectorRevision = string | { draftSha: string; commitSha: string; checkpointId: string }
export type InspectorTab = 'outline' | 'explorer' | 'graph' | 'diff' | 'timeline'
export type InspectorSelection = { threadId: string; tab: InspectorTab; revision?: InspectorRevision; path?: string; recordId?: string; focusToken?: number }
export type TraceHighlight = { threadId: string; paths: string[]; milestoneId?: string; pinned: boolean }
export type Highlight = 'working' | 'staged' | 'verified'
export type Activity = { milestoneIds: string[]; stagedPaths?: readonly string[]; verifiedPaths?: readonly string[]; revision?: string }
export function snapshotActivity(view: ThreadView): Activity {
  return { milestoneIds: view.inspection?.status === 'active' ? view.inspection.activeUnits.flatMap(u => u.milestone ? [u.milestone.id] : []) : [] }
}
export function inspectorEventRefreshesCatalog(event: ServiceEvent) {
  return ['draft_snapshotted', 'checkpoint_committed', 'turn_settled', 'author_prompt_ready'].includes(event.type)
}
export function applyInspectorEvent(previous: Activity, event: ServiceEvent): Activity {
  switch (event.type) {
    case 'turn_started': return { milestoneIds: [] }
    case 'unit_dispatched': return { ...previous, milestoneIds: event.unit.milestone ? [...new Set([...previous.milestoneIds, event.unit.milestone.id])] : [] }
    case 'draft_snapshotted': return { ...previous, stagedPaths: event.changedPaths, revision: event.draftSha }
    case 'checkpoint_committed': return { milestoneIds: [], stagedPaths: [], verifiedPaths: event.changedPaths, revision: event.commitSha }
    case 'turn_settled': return { milestoneIds: [] }
    default: return previous
  }
}
export function recordHighlights(catalog: Catalog, activity?: Activity): Record<string, Highlight> {
  const staged = new Set(activity?.stagedPaths ?? catalog.stagedPaths)
  const verified = new Set(activity?.verifiedPaths ?? catalog.verifiedPaths)
  const working = new Set(activity?.milestoneIds ?? catalog.milestoneIds)
  return Object.fromEntries(catalog.records.flatMap(record => {
    const state = staged.has(record.path) ? 'staged' : working.has(record.id) ? 'working' : verified.has(record.path) ? 'verified' : null
    return state ? [[record.id, state]] : []
  }))
}

export type StoryContext = { success: boolean; exitCode: number; diagnostics: Catalog['diagnostics']; manifest?: {
  contractRevision: string; bounded: { truncated: boolean; maxFiles: number }; files: {
    id: string; path: string; inclusions: { code: string; sourceId: string; targetId: string; pointer?: string }[]
  }[]
} }

export type GraphScope = 'focused' | 'related'
export type StoryGraphEdge = { source: string; target: string; code: string }
export type StoryGraph = {
  revision: string
  selectedId: string
  scope: GraphScope
  maxFiles: number
  records: StoryRecord[]
  edges: StoryGraphEdge[]
}
export type StoryGraphRequest = { id: string; scope?: GraphScope; revision?: string }
