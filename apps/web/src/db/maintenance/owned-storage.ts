import { existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, normalize } from 'node:path'
import { manifestDigest, type CatalogPlan } from '../migrations/catalog-plan'
import type { ThreadRootMapping } from './checkpoints'
import { inventoryRepositoryGroup, stageRepositoryGroup, type RepositoryGroup, inventoryLocalRepository, inventoryLocalWorktree, stageLocalWorktree, type LocalWorktreeSource } from './git-storage'

interface Roots { data: string; workspace: string; stage: string }
interface Group extends RepositoryGroup {
  ownerId: string
  repositoryId: string
  target: string
}
function fail(reason: string): never { throw new Error('Storage cutover: ' + reason) }
function id(value: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(value)) fail('unsafe owner/Repository/Story/Thread ID')
  return value
}
function root(path: string) {
  if (!isAbsolute(path) || normalize(path) !== path || realpathSync(path) !== path || !lstatSync(path).isDirectory())
    fail('noncanonical storage root')
  return path
}
function within(a: string, b: string) { return a === b || b.startsWith(a + '/') }
function checkRoots(roots: Roots) {
  const paths = Object.values(roots).map(root)
  if (paths.some((a, i) => paths.some((b, j) => i !== j && within(a, b) &&
    !(a === roots.workspace && b === roots.stage && dirname(b) === a && b.split('/').at(-1)!.startsWith('.cutover-'))))) fail('overlapping storage roots')
}
function checkChildren(path: string, allowed: readonly string[]) {
  if (!existsSync(path)) return
  if (!lstatSync(path).isDirectory() || realpathSync(path) !== path) fail('invalid storage namespace')
  for (const name of readdirSync(path)) if (!allowed.includes(name)) fail('unclassified directory or file in owned storage namespace')
}
function checkNamespace(path: string, namespaces: Map<string, string[]>) {
  checkChildren(path, [...namespaces.keys()])
  for (const [owner, children] of namespaces) checkChildren(join(path, owner), children)
}
function addNamespace(map: Map<string, string[]>, owner: string, child: string) {
  map.set(owner, [...new Set([...(map.get(owner) ?? []), child])])
}

/** Construct the physical layout exclusively from the approved catalog mapping.
 * The caller must hold exclusive maintenance access to immutable source
 * snapshots mounted at their original canonical paths. */
function layout(catalog: CatalogPlan, roots: Roots) {
  checkRoots(roots)
  const stories = new Map(catalog.evidence.stories.map(s => [s.id, s]))
  const targets = new Map(catalog.threadTargets.map(t => [t.id, t]))
  const mappings = new Map(catalog.storyMappings.map(s => [s.id, s]))
  const worktrees = new Map<string, typeof catalog.evidence.threads>()
  const threadRoots: ThreadRootMapping[] = []
  const managed = new Map<string, string[]>()
  const remote = new Map<string, string[]>()
  const historicalRepos = new Map<string, string[]>()
  const historicalWorktrees = new Map<string, string[]>()
  for (const thread of catalog.evidence.threads) {
    const target = targets.get(thread.id)
    if (!target) fail('Thread mapping is incomplete')
    worktrees.set(target.storyId, [...(worktrees.get(target.storyId) ?? []), thread])
  }
  const groups = new Map<string, Group>()
  const localThreads: LocalWorktreeSource[] = []
  const localRepositories = new Map<string, { repo: string; common: string }>()
  const localNamespace = new Map<string, string[]>()
  for (const mapping of catalog.storyMappings) {
    const owner = id(mapping.ownerId)
    const storyId = id(mapping.id)
    const repositoryId = id(mapping.repositoryId)
    const story = stories.get(storyId)
    if (!story) fail('Story mapping is incomplete')
    if (mapping.sourceKind === 'local') {
      if (!story.canonicalRoot || !story.canonicalCommonDir || story.canonicalRoot !== story.sourceRepoPath ||
        Object.values(roots).some(root => within(root, story.canonicalRoot!) || within(root, story.canonicalCommonDir!) ||
          within(story.canonicalRoot!, root) || within(story.canonicalCommonDir!, root)))
        fail('external local Repository identity overlaps owned storage')
      localRepositories.set(story.canonicalRoot, { repo: story.canonicalRoot, common: story.canonicalCommonDir })
      for (const thread of worktrees.get(storyId) ?? []) {
        const threadId = id(thread.id)
        const expected = join(roots.workspace, 'worktrees', owner, threadId)
        const legacyPath = join(roots.data, 'worktrees', owner, threadId)
        if (thread.worktreePath !== expected || ![expected, legacyPath].includes(thread.sourceWorktreePath))
          fail('local Thread source or destination differs from approved layout')
        if (thread.sourceWorktreePath === legacyPath) {
          if (existsSync(expected)) fail('local Thread destination already exists')
          addNamespace(historicalWorktrees, owner, threadId)
        } else addNamespace(localNamespace, owner, threadId)
        localThreads.push({ ownerId: owner, threadId, repositoryId, repo: story.canonicalRoot,
          common: story.canonicalCommonDir, path: thread.sourceWorktreePath, target: expected })
        threadRoots.push({ ownerId: owner, threadId, oldRoot: join(thread.sourceWorktreePath, story.storySubdir),
          newRoot: join(expected, story.storySubdir) })
      }
      continue
    }
    const kind = mapping.sourceKind === 'managed' ? 'managed'
      : ['github', 'gitlab'].includes(mapping.sourceKind) ? 'remote' : fail('unknown Repository source')
    const namespace = kind === 'remote' ? 'remotes' : 'managed'
    const sourceNamespace = join(roots.workspace, namespace, owner, storyId)
    const target = join(roots.workspace, namespace, owner, repositoryId)
    const legacyRepo = join(roots.data, 'repos', owner, storyId)
    const legacy = kind === 'managed' && story.sourceRepoPath === legacyRepo
    if (story.sourceRepoPath !== join(sourceNamespace, 'repo') && !legacy) fail('Story source path does not match owner namespace')
    if (legacy) addNamespace(historicalRepos, owner, storyId)
    else addNamespace(kind === 'remote' ? remote : managed, owner, storyId)
    if (existsSync(target)) fail('Repository destination already exists')
    const threads = worktrees.get(storyId) ?? []
    if (story.canonicalRoot === null) {
      if (kind !== 'remote' || threads.length || existsSync(sourceNamespace)) fail('evicted Story cache is ambiguous')
      continue
    }
    if (story.canonicalRoot !== story.sourceRepoPath || story.canonicalCommonDir !== join(story.sourceRepoPath, '.git'))
      fail('Story Git identity does not match approved inventory')
    const linked = threads.map(thread => {
      const threadId = id(thread.id)
      const expected = join(target, 'worktrees', threadId)
      const old = join(sourceNamespace, 'worktrees', threadId)
      const legacyPath = join(roots.data, 'worktrees', owner, threadId)
      if (thread.sourceWorktreePath !== old && !(kind === 'managed' && thread.sourceWorktreePath === legacyPath))
        fail('Thread source path does not match owner namespace')
      if (thread.sourceWorktreePath === legacyPath) addNamespace(historicalWorktrees, owner, threadId)
      if (thread.worktreePath !== expected) fail('Thread destination differs from Repository layout')
      threadRoots.push({ ownerId: owner, threadId, oldRoot: join(thread.sourceWorktreePath, story.storySubdir),
        newRoot: join(expected, story.storySubdir) })
      return { threadId, path: thread.sourceWorktreePath }
    })
    if (!legacy) {
      checkChildren(sourceNamespace, ['repo', 'worktrees'])
      checkChildren(join(sourceNamespace, 'worktrees'), linked.filter(w => within(sourceNamespace, w.path)).map(w => w.threadId))
    }
    const key = JSON.stringify([owner, repositoryId])
    const group = groups.get(key) ?? { ownerId: owner, repositoryId, kind, target,
      stage: join(roots.stage, repositoryId), sources: [] }
    if (group.kind !== kind || group.target !== target) fail('incompatible Repository group')
    group.sources = [...group.sources, { storyId, repo: story.sourceRepoPath, worktrees: linked }]
    groups.set(key, group)
  }
  if (catalog.evidence.threads.some(t => !mappings.has(targets.get(t.id)?.storyId ?? '')) ||
    threadRoots.length !== catalog.evidence.threads.length) fail('unmapped Thread inventory')
  checkNamespace(join(roots.workspace, 'managed'), managed)
  checkNamespace(join(roots.workspace, 'remotes'), remote)
  checkNamespace(join(roots.workspace, 'worktrees'), localNamespace)
  checkNamespace(join(roots.data, 'repos'), historicalRepos)
  checkNamespace(join(roots.data, 'worktrees'), historicalWorktrees)
  return {
    groups: [...groups.values()].sort((a, b) => a.repositoryId.localeCompare(b.repositoryId)),
    localRepositories: [...localRepositories.values()].sort((a,b) => a.repo.localeCompare(b.repo)),
    locals: localThreads.sort((a,b) => a.threadId.localeCompare(b.threadId)),
    threadRoots: threadRoots.sort((a, b) => a.threadId.localeCompare(b.threadId)),
  }
}
export function inventoryOwnedStorage(catalog: CatalogPlan, roots: Roots) {
  const plan = layout(catalog, roots)
  return {
    version: 1 as const,
    groups: plan.groups.map(group => ({
      ownerId: group.ownerId, repositoryId: group.repositoryId, target: group.target,
      inventory: inventoryRepositoryGroup(group),
    })),
    localRepositories: plan.localRepositories.map(source => inventoryLocalRepository(source.repo, source.common)),
    locals: plan.locals.map(inventoryLocalWorktree),
    threadRoots: plan.threadRoots,
  }
}
export type OwnedStorageInventory = ReturnType<typeof inventoryOwnedStorage>

/** Source evidence is bound into the full #51 manifest, not an independent
 * approval. Recheck every group before any staged copy. */
export function stageOwnedStorage(catalog: CatalogPlan, roots: Roots, approved: OwnedStorageInventory) {
  const actual = inventoryOwnedStorage(catalog, roots)
  if (manifestDigest(actual) !== manifestDigest(approved)) fail('approved storage inventory no longer matches source')
  const { groups } = layout(catalog, roots)
  return groups.map((group, i) => {
    const expected = approved.groups[i]!
    const staged = stageRepositoryGroup(group, manifestDigest(expected.inventory))
    return { ownerId: group.ownerId, repositoryId: group.repositoryId,
      stage: group.stage, target: group.target, objects: staged.objects, refs: staged.refs, stageSha256: staged.stageSha256 }
  })
}

export function stageLocalStorage(roots: Roots, approved: OwnedStorageInventory) {
  return approved.locals.map(source => stageLocalWorktree(source, join(roots.stage, 'local', source.ownerId, source.threadId)))
}
