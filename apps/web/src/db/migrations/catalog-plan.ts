import { createHash } from 'node:crypto'
import { isAbsolute, posix } from 'node:path'
import { sql, type Kysely, type Selectable } from 'kysely'
import type { Stories, Threads, Publications } from './legacy-studio-db'
import { cutoverIdentity } from './0004_git_connections'

type LegacyStory = Selectable<Stories>
type LegacyThread = Selectable<Threads>
type LegacyPublication = Selectable<Publications>
type Provider = 'github' | 'gitlab'
type AccountEvidence = {
  id: string; userId: string; providerId: Provider; accountId: string
  createdAt: string; updatedAt: string; hasAccess: number; hasRefresh: number
  accessTokenExpiresAt: string | null; refreshTokenExpiresAt: string | null
}
export interface StoryInventory {
  id: string
  sourceRepoPath: string
  /** Verified offline by the storage inventory; null only for an evicted remote cache. */
  canonicalRoot: string | null
  canonicalCommonDir: string | null
  storySubdir: string
}
export interface ThreadInventory {
  id: string
  sourceWorktreePath: string
  worktreePath: string
  /** Retained origin/base or fork evidence, not a guess from today's default. */
  verifiedTarget: string | null
}
export interface CatalogEvidence {
  stories: StoryInventory[]
  threads: ThreadInventory[]
  /** Explicit retained historical binding evidence for ambiguous accounts. */
  selectedAccounts: { ownerId: string; provider: Provider; remoteRepoId: string; loginAccountId: string }[]
}
interface PlanInput {
  generationId: string
  observedAt: string
  evidence: CatalogEvidence
}
export interface CatalogPlan extends PlanInput {
  version: 1
  sourceSha256: string
  sourceSchemaHistory: string[]
  sourceSchemaSha256: string
  /** Explicit reviewed mapping, including metadata that is removed from the legacy rows. */
  storyMappings: { id: string; ownerId: string; repositoryId: string; sourceKind: string;
    remoteRepoId: string | null; remoteFullName: string | null; defaultBranch: string | null }[]
  threadTargets: { id: string; storyId: string; originalDefaultBranch: string | null;
    publicationTargetBranch: string | null; publicationTargetState: 'pinned' | 'unresolved' | null }[]
  issues: { id: string; reason: string }[]
  catalogSha256: string
}

interface RepositoryRow {
  id: string; ownerId: string; sourceKind: 'remote' | 'managed' | 'local'
  provider: Provider | null; remoteRepoId: string | null; remoteFullName: string | null
  defaultBranch: string | null; connectionId: string | null; bindingState: 'bound' | 'unresolved' | null
  localRepoPath: string | null; localCommonDir: string | null
  createdAt: string; updatedAt: string; archivedAt: null
}
interface StoryRow {
  id: string; ownerId: string; repositoryId: string; title: string; storySubdir: string
  createdAt: string; updatedAt: string; archivedAt: null
  initializationSha: null; initializationBaseSha: null; initializationTargetBranch: null
}
type ThreadRow = LegacyThread & {
  publicationTargetBranch: string | null; publicationTargetState: 'pinned' | 'unresolved' | null
  lastAccessedAt: null
}
function fail(message: string): never { throw new Error('Catalog cutover: ' + message) }
function provider(value: string): value is Provider { return value === 'github' || value === 'gitlab' }
export function canonicalManifestJson(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))) return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + Array.from(value, canonicalManifestJson).join(',') + ']'
  if (typeof value !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(value)))
    fail('manifest contains a non-JSON value')
  const obj = value as Record<string, unknown>
  return '{' + Object.keys(obj).sort().map(k => JSON.stringify(k) + ':' + canonicalManifestJson(obj[k])).join(',') + '}'
}
export function manifestDigest(value: unknown): string { return createHash('sha256').update(canonicalManifestJson(value)).digest('hex') }
function compare(a: string, b: string): number { return a < b ? -1 : a > b ? 1 : 0 }
function sortIds<T extends { id: string }>(rows: T[]): T[] { return [...rows].sort((a, b) => compare(a.id, b.id)) }
function uniqueMap<T>(items: T[], key: (item: T) => string, label: string): Map<string, T> {
  const result = new Map<string, T>()
  for (const item of items) {
    const id = key(item)
    if (!id || result.has(id)) fail('duplicate or empty ' + label)
    result.set(id, item)
  }
  return result
}
const groupKey = (ownerId: string, p: Provider, remoteRepoId: string) => JSON.stringify([ownerId, p, remoteRepoId])
function safeId(value: string): boolean { return /^[a-zA-Z0-9_-]+$/.test(value) }
function safePath(path: string): boolean { return isAbsolute(path) && posix.normalize(path) === path && !/[\x00-\x1f\x7f]/.test(path) }
function directory(path: string, remote: boolean): boolean {
  if (path === '') return !remote
  return !path.startsWith('/') && !path.endsWith('/') && !/[\\\x00-\x1f\x7f]/.test(path) &&
    path.split('/').every(part => part !== '' && part !== '.' && part !== '..' && part.toLowerCase() !== '.git' &&
      (!remote || (!part.startsWith('.') && !/[,=]/.test(part))))
}
function normalizedLegacyDirectory(path: string): string {
  return path.split('/').filter(part => part && part !== '.').join('/')
}
function targetBranch(value: string): boolean {
  return value.length > 0 && !value.startsWith('-') && !value.startsWith('/') && !value.endsWith('/') &&
    !value.endsWith('.') && !value.includes('..') && !value.includes('@{') && value !== '@' &&
    !/[\x00-\x20\x7f~^:?*\[\\]/.test(value) &&
    value.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.lock'))
}
async function readSource(db: Kysely<any>) {
  const stories = sortIds(await db.selectFrom('stories').selectAll().execute() as LegacyStory[])
  const threads = sortIds(await db.selectFrom('threads').selectAll().execute() as LegacyThread[])
  const publications = sortIds(await db.selectFrom('publications').selectAll().execute() as LegacyPublication[])
  const accounts = sortIds(await db.selectFrom('accounts').select([
    'id', 'userId', 'providerId', 'accountId', 'createdAt', 'updatedAt', 'accessTokenExpiresAt', 'refreshTokenExpiresAt',
    sql<number>`case when access_token is not null and access_token <> '' then 1 else 0 end`.as('hasAccess'),
    sql<number>`case when refresh_token is not null and refresh_token <> '' then 1 else 0 end`.as('hasRefresh'),
  ]).where('providerId', 'in', ['github', 'gitlab']).execute() as AccountEvidence[])
  const history = await db.selectFrom('kyselyMigration').selectAll()
    .where('name', 'in', ['0001_initial', '0002_steering_delivery', '0003_multi_user']).orderBy('name').execute()
  if (history.length !== 3) fail('source migration history is not 0003')
  return { stories, threads, publications, accounts, history }
}
type Source = Awaited<ReturnType<typeof readSource>>

function derive(source: Source, evidence: CatalogEvidence) {
  const storyInventory = uniqueMap(evidence.stories, row => row.id, 'Story inventory')
  const threadInventory = uniqueMap(evidence.threads, row => row.id, 'Thread inventory')
  const selected = uniqueMap(evidence.selectedAccounts, row => groupKey(row.ownerId, row.provider, row.remoteRepoId), 'historical account evidence')
  if (storyInventory.size !== source.stories.length || threadInventory.size !== source.threads.length)
    fail('inventory does not cover the entire catalog')
  const oldStories = uniqueMap(source.stories, row => row.id, 'Story')
  const pubs = uniqueMap(source.publications, row => row.threadId, 'Publication Thread')
  const oldThreads = uniqueMap(source.threads, row => row.id, 'Thread')
  const groups = new Map<string, { key: string; repository: RepositoryRow; directories: string[]; rows: LegacyStory[] }>()
  type Physical = { local: boolean; root: string; common: string | null }
  const commonDirs = new Map<string, Physical>()
  const roots = new Map<string, Physical>()
  const stories: StoryRow[] = []
  const threads: ThreadRow[] = []
  const issues: CatalogPlan['issues'] = []
  for (const story of source.stories) {
    if (!safeId(story.id) || !safeId(story.ownerId)) fail('unsafe Story/owner identity: ' + story.id)
    const inv = storyInventory.get(story.id)
    if (!inv || inv.sourceRepoPath !== story.repoPath) fail('Story source evidence mismatch: ' + story.id)
    const remote = provider(story.sourceKind)
    if (!remote && story.sourceKind !== 'managed' && story.sourceKind !== 'local') fail('unknown Story source: ' + story.id)
    if (!safePath(story.repoPath) || !directory(inv.storySubdir, remote) ||
      story.storySubdir.startsWith('/') || story.storySubdir.split('/').includes('..') ||
      normalizedLegacyDirectory(story.storySubdir) !== inv.storySubdir)
      fail('unsafe Story directory: ' + story.id)
    if ((inv.canonicalRoot === null) !== (inv.canonicalCommonDir === null) ||
      (!remote && inv.canonicalRoot === null) ||
      (inv.canonicalRoot !== null && (!safePath(inv.canonicalRoot) || inv.canonicalRoot !== story.repoPath ||
        !safePath(inv.canonicalCommonDir!))))
      fail('aliased or invalid Git root: ' + story.id)
    if (inv.canonicalRoot === null && source.threads.some(t => t.storyId === story.id))
      fail('evicted cache has retained Threads: ' + story.id)
    if (remote && !story.remoteRepoId?.trim()) fail('missing stable remote identity: ' + story.id)
    if (!remote && (story.remoteRepoId !== null || story.remoteFullName !== null || story.defaultBranch !== null))
      fail('contradictory nonremote metadata: ' + story.id)
    const key = remote
      ? ['repository', story.ownerId, 'remote', story.sourceKind, story.remoteRepoId!]
      : story.sourceKind === 'local'
        ? ['repository', story.ownerId, 'local', inv.canonicalCommonDir!]
        : ['repository', story.ownerId, 'managed', story.id]
    const id = cutoverIdentity(key)
    const identity = JSON.stringify(key)
    const physical = { local: story.sourceKind === 'local', root: story.repoPath, common: inv.canonicalCommonDir }
    // Check root paths even for evicted caches; aliases of managed/remote
    // storage are never safe, including across different owners.
    for (const [map, path] of [[roots, physical.root], [commonDirs, physical.common]] as const) {
      if (path === null) continue
      const previous = map.get(path)
      if (previous && (!physical.local || !previous.local || previous.root !== physical.root || previous.common !== physical.common))
        fail('Git storage alias: ' + story.id)
      map.set(path, physical)
    }
    let group = groups.get(id)
    if (!group) {
      group = { key: identity, directories: [], rows: [], repository: {
        id, ownerId: story.ownerId, sourceKind: remote ? 'remote' : story.sourceKind as 'local' | 'managed',
        provider: remote ? story.sourceKind as Provider : null, remoteRepoId: remote ? story.remoteRepoId : null,
        remoteFullName: remote ? story.remoteFullName : null, defaultBranch: remote ? story.defaultBranch : null,
        connectionId: null, bindingState: remote ? 'unresolved' : null,
        localRepoPath: story.sourceKind === 'local' ? inv.canonicalRoot : null,
        localCommonDir: story.sourceKind === 'local' ? inv.canonicalCommonDir : null,
        createdAt: story.createdAt, updatedAt: story.updatedAt, archivedAt: null,
      } }
      groups.set(id, group)
    }
    if (group.key !== identity) fail('Repository identity collision')
    if (story.sourceKind === 'local' && group.repository.localRepoPath !== inv.canonicalRoot) fail('linked checkout alias: ' + story.id)
    if (group.directories.some(d => d === '' || inv.storySubdir === '' || d === inv.storySubdir ||
      d.startsWith(inv.storySubdir + '/') || inv.storySubdir.startsWith(d + '/'))) fail('overlapping Story directories: ' + story.id)
    group.directories.push(inv.storySubdir)
    group.rows.push(story)
    if (story.createdAt < group.repository.createdAt) group.repository.createdAt = story.createdAt
    if (story.updatedAt > group.repository.updatedAt) group.repository.updatedAt = story.updatedAt
    stories.push({ id: story.id, ownerId: story.ownerId, repositoryId: id, title: story.title,
      storySubdir: inv.storySubdir, createdAt: story.createdAt, updatedAt: story.updatedAt, archivedAt: null,
      initializationSha: null, initializationBaseSha: null, initializationTargetBranch: null })
  }
  for (const group of groups.values()) {
    const repo = group.repository
    if (repo.sourceKind !== 'remote') continue
    for (const field of ['remoteFullName', 'defaultBranch'] as const) {
      if (new Set(group.rows.map(s => s[field])).size > 1) {
        repo[field] = null
        issues.push({ id: repo.id, reason: 'conflicting ' + field })
      }
    }
    const candidates = source.accounts.filter(a => a.userId === repo.ownerId && a.providerId === repo.provider)
    const selectionKey = groupKey(repo.ownerId, repo.provider!, repo.remoteRepoId!)
    const historical = selected.get(selectionKey)
    selected.delete(selectionKey)
    const account = historical ? candidates.find(a => a.id === historical.loginAccountId)
      : candidates.length === 1 ? candidates[0] : undefined
    if (historical && !account) fail('contradictory historical account evidence: ' + repo.id)
    if (account && (account.hasAccess === 1 || account.hasRefresh === 1)) {
      repo.connectionId = cutoverIdentity(['connection', repo.ownerId, account.providerId, account.accountId])
      repo.bindingState = 'bound'
    } else issues.push({ id: repo.id, reason: candidates.length > 1 && !historical ? 'ambiguous login binding' : 'missing login grant' })
  }
  if (selected.size) fail('historical account evidence for unknown Repository')
  const worktreePaths = new Set<string>()
  const sourceWorktreePaths = new Set<string>()
  for (const thread of source.threads) {
    if (!safeId(thread.id) || !safeId(thread.ownerId)) fail('unsafe Thread/owner identity: ' + thread.id)
    const inv = threadInventory.get(thread.id)
    const story = oldStories.get(thread.storyId)
    if (!inv || inv.sourceWorktreePath !== thread.worktreePath || !safePath(thread.worktreePath) ||
      !safePath(inv.worktreePath) || worktreePaths.has(inv.worktreePath) || sourceWorktreePaths.has(thread.worktreePath)) fail('Thread worktree evidence mismatch or alias: ' + thread.id)
    if (!story || story.ownerId !== thread.ownerId) fail('Thread Story ownership mismatch: ' + thread.id)
    worktreePaths.add(inv.worktreePath)
    sourceWorktreePaths.add(thread.worktreePath)
    const publication = pubs.get(thread.id)
    const remote = provider(story.sourceKind)
    if (publication && (!remote || publication.ownerId !== thread.ownerId || publication.provider !== story.sourceKind ||
      publication.remoteBranch !== thread.branchName || !targetBranch(publication.targetBranch)))
      fail('contradictory Publication identity: ' + thread.id)
    if (!remote && inv.verifiedTarget !== null) fail('nonremote Thread target evidence: ' + thread.id)
    if (inv.verifiedTarget !== null && (!targetBranch(inv.verifiedTarget) || !thread.baseSha ||
      (!thread.parentThreadId && !thread.forkedFromCheckpointId && inv.verifiedTarget !== story.defaultBranch)))
      fail('invalid Thread target evidence: ' + thread.id)
    let branch = publication?.targetBranch ?? inv.verifiedTarget
    if (publication && inv.verifiedTarget !== null && inv.verifiedTarget !== publication.targetBranch)
      issues.push({ id: thread.id, reason: 'Publication target overrides retained branch evidence' })
    if (thread.parentThreadId && oldThreads.has(thread.parentThreadId)) {
      const parent = oldThreads.get(thread.parentThreadId)!
      if (parent.ownerId !== thread.ownerId || parent.storyId !== thread.storyId) fail('contradictory fork ancestry: ' + thread.id)
      const parentTarget = pubs.get(parent.id)?.targetBranch ?? threadInventory.get(parent.id)?.verifiedTarget
      if (remote && parentTarget && branch && parentTarget !== branch) {
        issues.push({ id: thread.id, reason: 'incompatible fork target lineage' })
        if (!publication) branch = null
      }
    }
    if (remote && branch === null) issues.push({ id: thread.id, reason: 'unresolved Publication target' })
    threads.push({ ...thread, worktreePath: inv.worktreePath,
      publicationTargetBranch: remote ? branch : null,
      publicationTargetState: remote ? branch === null ? 'unresolved' : 'pinned' : null, lastAccessedAt: null })
  }
  return { repositories: sortIds([...groups.values()].map(g => g.repository)), stories, threads,
    issues: issues.sort((a, b) => compare(a.id, b.id) || compare(a.reason, b.reason)) }
}

/** Inventory provides reviewed Git evidence. SQL records a fingerprint of the
 * exact legacy catalog and derives deterministic IDs without provider access. */
function planFromSource(source: Source, input: PlanInput): CatalogPlan {
  if (!input.generationId || !Number.isFinite(Date.parse(input.observedAt)) ||
    new Date(input.observedAt).toISOString() !== input.observedAt) fail('invalid generation identity or observation time')
  const evidence = { stories: sortIds(input.evidence.stories), threads: sortIds(input.evidence.threads),
    selectedAccounts: [...input.evidence.selectedAccounts].sort((a, b) =>
      compare(groupKey(a.ownerId, a.provider, a.remoteRepoId), groupKey(b.ownerId, b.provider, b.remoteRepoId))) }
  const result = derive(source, evidence)
  const originalStories = new Map(source.stories.map(story => [story.id, story]))
  const storyMappings = result.stories.map(story => {
    const original = originalStories.get(story.id)!
    return { id: story.id, ownerId: story.ownerId, repositoryId: story.repositoryId,
      sourceKind: original.sourceKind, remoteRepoId: original.remoteRepoId,
      remoteFullName: original.remoteFullName, defaultBranch: original.defaultBranch }
  })
  const threadTargets = result.threads.map(thread => ({ id: thread.id, storyId: thread.storyId,
    originalDefaultBranch: originalStories.get(thread.storyId)!.defaultBranch,
    publicationTargetBranch: thread.publicationTargetBranch, publicationTargetState: thread.publicationTargetState }))
  const body = { version: 1 as const, generationId: input.generationId, observedAt: input.observedAt, evidence,
    sourceSha256: manifestDigest(source), sourceSchemaHistory: source.history.map(r => String(r.name)),
    sourceSchemaSha256: manifestDigest(source.history), storyMappings, threadTargets, issues: result.issues }
  return { ...body, catalogSha256: manifestDigest(body) }
}

export async function createCatalogPlan(db: Kysely<any>, input: PlanInput): Promise<CatalogPlan> {
  return planFromSource(await readSource(db), input)
}

export async function verifyCatalogPlan(db: Kysely<any>, plan: CatalogPlan) {
  const source = await readSource(db)
  const expected = planFromSource(source, plan)
  if (plan.version !== 1 || plan.sourceSha256 !== expected.sourceSha256 ||
    plan.catalogSha256 !== expected.catalogSha256 || canonicalManifestJson(plan) !== canonicalManifestJson(expected))
    fail('manifest no longer matches the legacy catalog or reviewed evidence')
  return derive(source, expected.evidence)
}
