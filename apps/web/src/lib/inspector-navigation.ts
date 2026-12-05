import { z } from 'zod'
import { FULL_READING_SEQUENCE, type InspectorRevision, type InspectorSelection, type InspectorTab } from './story-inspector'

const tabs = z.enum(['read', 'outline', 'files', 'graph', 'diff', 'history'])
const schemas = {
  tab: tabs,
  file: z.string().min(1).max(1024).refine(path =>
    !/[\x00-\x1f\x7f\uFFFD\\]/.test(path) && path.split('/').every(part => part && !part.startsWith('.')) && path.endsWith('.md')),
  record: z.string().max(256).regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*\.[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/),
  route: z.union([z.literal(FULL_READING_SEQUENCE), z.string().regex(/^xxh3-128:[a-f0-9]{32}$/)]),
  rev: z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/),
  scope: z.enum(['focused', 'related']),
}
const searchSchema = z.object({
  tab: schemas.tab.optional().catch(undefined),
  file: schemas.file.optional().catch(undefined),
  record: schemas.record.optional().catch(undefined),
  route: schemas.route.optional().catch(undefined),
  rev: schemas.rev.optional().catch(undefined),
  scope: schemas.scope.optional().catch(undefined),
})
export type InspectorSearch = z.infer<typeof searchSchema>

/** Invalid Inspector parameters are never a route-level validation error. */
export function validateInspectorSearch(raw: Record<string, unknown>): InspectorSearch {
  const parsed = searchSchema.parse(raw)
  return { ...parsed, tab: parsed.tab ?? 'outline' }
}

export function invalidInspectorParameters(raw: Record<string, unknown>): string[] {
  return Object.entries(schemas).filter(([key, schema]) => raw[key] !== undefined && !schema.safeParse(raw[key]).success).map(([key]) => key)
}

/** The router canonicalizes search before rendering. Preserve a harmless
 * null sentinel for each rejected field so the fallback notice survives
 * canonicalization and browser history; only validated values reach queries. */
export function validateThreadSearch(raw: Record<string, unknown>): { [K in keyof InspectorSearch]: InspectorSearch[K] | null } {
  const valid = validateInspectorSearch(raw)
  const invalid = new Set(invalidInspectorParameters(raw))
  return {
    tab: invalid.has('tab') ? null : valid.tab,
    file: invalid.has('file') ? null : valid.file,
    record: invalid.has('record') ? null : valid.record,
    route: invalid.has('route') ? null : valid.route,
    rev: invalid.has('rev') ? null : valid.rev,
    scope: invalid.has('scope') ? null : valid.scope,
  }
}

export type StorySearch = Pick<InspectorSearch, 'tab'>

export function threadSwitchSearch(search?: InspectorSearch): StorySearch {
  return search?.tab && search.tab !== 'outline' ? { tab: search.tab } : {}
}

export function validateStorySearch(raw: Record<string, unknown>): StorySearch {
  return threadSwitchSearch(validateInspectorSearch(raw))
}

export function inspectorTab(search: InspectorSearch): InspectorTab {
  return search.tab === 'files' ? 'explorer' : search.tab === 'history' ? 'timeline' : search.tab ?? 'outline'
}

export function searchTab(tab: InspectorTab): NonNullable<InspectorSearch['tab']> {
  return tab === 'explorer' ? 'files' : tab === 'timeline' ? 'history' : tab
}

export type ApprovalRevision = Exclude<InspectorRevision, string>
export type InspectorApproval = ApprovalRevision & { threadId: string }

export function selectionSearch(selection: InspectorSelection): InspectorSearch {
  return { tab: searchTab(selection.tab), file: selection.path, record: selection.recordId,
    rev: typeof selection.revision === 'string' ? selection.revision : selection.revision?.draftSha }
}

/** Checkpoint binding belongs to this history entry, not the shareable URL.
 * Server authorization and the exact returned base/draft check still apply. */
export function selectionApproval(selection: InspectorSelection): InspectorApproval | undefined {
  return selection.tab === 'diff' && typeof selection.revision === 'object'
    ? { threadId: selection.threadId, ...selection.revision } : undefined
}

/** Search-only changes retain the resolved loader. Explicit router
 * invalidation still marks the match invalid and reloads authorized data. */
export function shouldReloadThread({ context, location }: {
  context: { resolvedPath: () => string | undefined }; location: { pathname: string }
}) {
  return context.resolvedPath() !== location.pathname
}

export type InspectorNavigation = {
  search: InspectorSearch
  invalid: string[]
  approval?: InspectorApproval
  push: (search: InspectorSearch, approval?: InspectorApproval) => void
}

declare module '@tanstack/react-router' {
  interface HistoryState {
    inspectorApproval?: InspectorApproval
    inspectorView?: boolean
  }
}
