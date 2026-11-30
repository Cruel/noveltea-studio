import { existsSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import type { Kysely } from 'kysely'
import { createCatalogPlan, type CatalogEvidence } from '../migrations/catalog-plan'
import { cutoverIdentity } from '../migrations/0004_git_connections'
import type { Stories, Threads } from '../migrations/legacy-studio-db'
import type { Selectable } from 'kysely'
import type { BackupPaths } from './backup'
import { repositoryIdentity } from './git-storage'
import { expectedPiLayout } from './pi-layout'
import { inventoryOwnedStorage } from './owned-storage'
import { encryptionKey, unseal } from '../../lib/pi-credential-store.server'

export interface PlanDecisions {
  selectedAccounts: CatalogEvidence['selectedAccounts']
  publicationTargets: { threadId: string; branch: string }[]
}
export async function buildMaintenancePlan(db: Kysely<any>, paths: BackupPaths, generationId: string, observedAt: string, decisions: PlanDecisions) {
  const stories = await db.selectFrom('stories').selectAll().orderBy('id').execute() as Selectable<Stories>[]
  const threads = await db.selectFrom('threads').selectAll().orderBy('id').execute() as Selectable<Threads>[]
  const safe = (id: string) => {
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error('Unsafe catalog identity')
    return id
  }
  const storyEvidence: CatalogEvidence['stories'] = []
  const threadEvidence: CatalogEvidence['threads'] = []
  const targets = new Map(decisions.publicationTargets.map(target => [target.threadId, target.branch]))
  if (targets.size !== decisions.publicationTargets.length) throw new Error('Duplicate publication target evidence')
  for (const story of stories) {
    const owner = safe(story.ownerId), id = safe(story.id)
    const local = story.sourceKind === 'local', managed = story.sourceKind === 'managed'
    const remote = ['github', 'gitlab'].includes(story.sourceKind)
    if (!local && !managed && !remote) throw new Error('Unsupported Story source')
    const identity = existsSync(story.repoPath) ? repositoryIdentity(story.repoPath) : null
    if (!identity && !remote) throw new Error('Missing retained Repository')
    const repositoryId = cutoverIdentity(local ? ['repository', owner, 'local', identity!.common] :
      managed ? ['repository', owner, 'managed', id] : ['repository', owner, 'remote', story.sourceKind, story.remoteRepoId!])
    storyEvidence.push({ id, sourceRepoPath: story.repoPath, canonicalRoot: identity?.root ?? null, canonicalCommonDir: identity?.common ?? null,
      storySubdir: story.storySubdir.split('/').filter(part => part && part !== '.').join('/') })
    for (const thread of threads.filter(thread => thread.storyId === id)) {
      const threadId = safe(thread.id)
      if (realpathSync(thread.worktreePath) !== thread.worktreePath) throw new Error('Noncanonical Thread checkout')
      threadEvidence.push({ id: threadId, sourceWorktreePath: thread.worktreePath,
        worktreePath: local ? join(paths.workspace, 'worktrees', owner, threadId) :
          join(paths.workspace, managed ? 'managed' : 'remotes', owner, repositoryId, 'worktrees', threadId),
        verifiedTarget: targets.get(threadId) ?? null })
      targets.delete(threadId)
    }
  }
  if (targets.size) throw new Error('Unknown Thread publication target evidence')
  // Check decryption without refreshing or transmitting credential material.
  const credentials = await db.selectFrom('piCredentials').select(['ownerId', 'provider', 'ciphertext']).execute()
  if (credentials.length) {
    const key = encryptionKey()
    for (const row of credentials) unseal(row.ownerId, row.provider, row.ciphertext, key)
  }
  const catalog = await createCatalogPlan(db, { generationId, observedAt, evidence: {
    stories: storyEvidence, threads: threadEvidence, selectedAccounts: decisions.selectedAccounts,
  } })
  const inventory = inventoryOwnedStorage(catalog, { data: paths.data, workspace: paths.workspace, stage: paths.gitStage })
  const piLayoutSha256 = expectedPiLayout(paths.data)
  return { version: 1 as const, catalog, inventory, ...(piLayoutSha256 ? { piLayoutSha256 } : {}) }
}
