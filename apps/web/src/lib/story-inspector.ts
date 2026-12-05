import type { ServiceEvent, ThreadView } from './turn-service'

export type StoryRecord = {
  id: string; type: string; title: string; status: string; path: string; wordCount?: number
  chronologyLayer?: number | null
  arcs?: string[]; events?: string[]; fulfillment?: { any_of: string[][] }
  participants?: string[]; consequences?: string[]; hasBranchAlternatives?: boolean
}
export const FULL_READING_SEQUENCE = 'full'
export const MAX_STORY_FILES = 10000
// Fit both embedded and remote calls inside the worker's 1 MiB request
// envelope, reserving space for the bounded owner/revision/operation fields.
const MAX_SCENE_PATH_BYTES = 1024 * 1024 - 4096
export function sceneRequestLimit(paths: readonly string[]): string | null {
  if (paths.length > MAX_STORY_FILES) return 'Story exceeds the inspector file limit'
  if (new TextEncoder().encode(JSON.stringify(paths)).length > MAX_SCENE_PATH_BYTES)
    return 'Story scene request exceeds the inspector request limit'
  return null
}
export type StoryScenes = { revision: string; scenes: { path: string; markdown: string }[] }
export type StoryRoute = {
  id: string; wordCount: number | null; totalMinutes: DurationRange | null
  completedEvents: string[]; chosenBranches: string[]; authoredContentIds: string[]
  milestones: { milestoneId: string; alternative: number; events: string[] }[]
  choiceOutcomes: { choicePointId: string; title: string; outcome: string; summary: string }[]
}
export type StoryFile = { path: string; size: number; wordCount?: number }
export type StoryCommit = { sha: string; subject: string }
export type StoryHistoryPage = { commits: StoryCommit[]; nextOffset: number | null }
export type StoryCheckpoint = { checkpointId: string; commitSha: string; draftSha: string | null; createdAt: string | null }
export type DurationRange = { min_minutes: number; max_minutes: number }
export type Catalog = {
  revision: string; commitSha: string; draftSha: string | null
  records: StoryRecord[]; files: StoryFile[]; diagnostics: { code: string; message: string; path?: string }[]
  valid: boolean; readiness: Record<string, string>; approvedReadiness: Record<string, string>
  totalWordCount: number | null; routes: StoryRoute[]
  stagedPaths: string[]; verifiedPaths: string[]; milestoneIds: string[]
}
export type StoryDiff = { revision: string; base: string | null; files: { path: string; patch: string }[] }
export type InspectorRevision = string | { draftSha: string; commitSha: string; checkpointId: string }
export type InspectorTab = 'read' | 'outline' | 'explorer' | 'graph' | 'diff' | 'timeline'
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
