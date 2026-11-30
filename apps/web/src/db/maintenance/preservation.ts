// Offline cross-generation row comparison. Only hashes leave this module;
// credentials, authored text and settings never enter public evidence.
import { manifestDigest, type CatalogPlan } from '../migrations/catalog-plan'

const unchanged = ['accounts', 'owner_settings', 'pi_credentials', 'publications', 'rate_limits', 'sessions',
  'thread_messages', 'thread_steering', 'users', 'verifications'] as const
type Row = Record<string, unknown>
type ReadRows = (table: string) => Promise<Row[]> | Row[]
const storyColumns = ['id', 'owner_id', 'title', 'created_at', 'updated_at']
const project = (row: Row, columns: readonly string[]) => Object.fromEntries(columns.map(c => [c, row[c]]))
const rowsDigest = (rows: Row[]) => manifestDigest(rows.map(manifestDigest).sort())

export async function preservationManifest(read: ReadRows, plan: CatalogPlan, source: boolean) {
  const result: Record<string, string> = {}
  for (const table of unchanged) result[table] = rowsDigest(await read(table))
  const stories = await read('stories')
  const threads = await read('threads')
  const mappings = new Map(plan.storyMappings.map(s => [s.id, s]))
  const storyEvidence = new Map(plan.evidence.stories.map(s => [s.id, s]))
  const threadEvidence = new Map(plan.evidence.threads.map(t => [t.id, t]))
  const threadTargets = new Map(plan.threadTargets.map(t => [t.id, t]))
  if (stories.length !== mappings.size || threads.length !== threadEvidence.size) throw new Error('Maintenance integrity: catalog row count differs')
  result.stories = rowsDigest(stories.map(row => {
    const id = String(row.id), mapping = mappings.get(id), evidence = storyEvidence.get(id)
    if (!mapping || !evidence || row.owner_id !== mapping.ownerId) throw new Error('Maintenance integrity: Story identity differs')
    if (source) {
      if (row.repo_path !== evidence.sourceRepoPath || row.source_kind !== mapping.sourceKind) throw new Error('Maintenance integrity: source Story differs')
    } else if (row.repository_id !== mapping.repositoryId || row.story_subdir !== evidence.storySubdir ||
      row.initialization_sha !== null || row.initialization_base_sha !== null || row.initialization_target_branch !== null || row.archived_at !== null) {
      throw new Error('Maintenance integrity: target Story differs')
    }
    return { ...project(row, storyColumns), repository_id: mapping.repositoryId, story_subdir: evidence.storySubdir }
  }))
  result.threads = rowsDigest(threads.map(row => {
    const id = String(row.id), evidence = threadEvidence.get(id), target = threadTargets.get(id)
    if (!evidence || !target || row.story_id !== target.storyId ||
      row.worktree_path !== (source ? evidence.sourceWorktreePath : evidence.worktreePath))
      throw new Error('Maintenance integrity: Thread identity or path differs')
    const { publication_target_branch, publication_target_state, last_accessed_at, ...retained } = row
    if (!source && (publication_target_branch !== target.publicationTargetBranch ||
      publication_target_state !== target.publicationTargetState || last_accessed_at !== null))
      throw new Error('Maintenance integrity: Thread target differs')
    return { ...retained, worktree_path: evidence.worktreePath }
  }))
  if (!source) {
    const repositories = await read('repositories')
    const owners = new Map(plan.storyMappings.map(s => [s.repositoryId, s.ownerId]))
    if (repositories.length !== owners.size || repositories.some(r => owners.get(String(r.id)) !== r.owner_id))
      throw new Error('Maintenance integrity: Repository owner or identity differs')
  }
  return result
}
export function assertPreservedRows(before: Record<string, string>, after: Record<string, string>) {
  for (const table of Object.keys(before)) if (before[table] !== after[table])
    throw new Error('Maintenance integrity: preserved rows differ in ' + table)
}
