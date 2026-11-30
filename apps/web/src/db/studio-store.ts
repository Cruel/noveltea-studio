import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { StudioClientError } from '../lib/session.server'
import { studioWorkspaceDir } from './options'
import type { QueryExecutor, SharedDatabase, WriteGuard } from './kysely-connection'
import type { StudioDb, Stories, Repositories, Threads, Users, RepositoryBootstrapIntents, ThreadMessages, ThreadSteering, Publications } from './studio-db'
import type { OwnerSettings as OwnerPreferences, ThreadSettings } from '../lib/settings'
import { WorkspaceNavigation } from './workspace-navigation'
import { DashboardStore } from './dashboard'
import { storedStudioJson, studioTimestamp } from './kysely-values'

const now = () => studioTimestamp(new Date())
const guard = (ownerId: string, kind: WriteGuard['kind'], id: string): WriteGuard => ({ ownerId, kind, id })

export type CatalogResource = 'repository' | 'story' | 'thread'
export type StorySource = 'managed' | 'local' | 'github' | 'gitlab'
export type StoryInput = Pick<Stories, 'id' | 'title' | 'storySubdir'> & { repositoryId?: string; sourceKind: StorySource; repoPath: string; localCommonDir?: string; connectionId?: string | null } & Partial<Pick<Repositories, 'remoteRepoId' | 'remoteFullName' | 'defaultBranch'>> & Partial<Pick<Stories, 'initializationSha' | 'initializationBaseSha' | 'initializationTargetBranch'>>
export type ThreadInput = Pick<Threads, 'id' | 'storyId' | 'title' | 'branchName' | 'worktreePath'> & Partial<Pick<Threads, 'parentThreadId' | 'forkedFromCheckpointId' | 'forkedFromCommitSha' | 'defaultMode' | 'roleOverridesJson' | 'budgetOverridesJson' | 'baseSha' | 'publicationTargetBranch' | 'publicationTargetState'>>

function catalog(db: QueryExecutor<StudioDb>) {
  return db.selectFrom('stories').innerJoin('repositories', join => join.onRef('stories.repositoryId', '=', 'repositories.id').onRef('stories.ownerId', '=', 'repositories.ownerId'))
    .selectAll('stories').select(['repositories.sourceKind as repositorySourceKind', 'repositories.provider', 'repositories.remoteRepoId', 'repositories.remoteFullName', 'repositories.defaultBranch', 'repositories.localRepoPath', 'repositories.localCommonDir', 'repositories.connectionId', 'repositories.bindingState', 'repositories.archivedAt as repositoryArchivedAt'])
}
type CatalogRow = Awaited<ReturnType<ReturnType<typeof catalog>['execute']>>[number]
function safeSegment(value: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(value)) throw new Error('Invalid repository storage identity')
  return value
}
export function projectStory(row: CatalogRow, workspace: string) {
  const sourceKind = (row.repositorySourceKind === 'remote' ? row.provider : row.repositorySourceKind) as StorySource
  const repoPath = sourceKind === 'local' ? row.localRepoPath! : join(workspace, sourceKind === 'managed' ? 'managed' : 'remotes', safeSegment(row.ownerId), safeSegment(row.repositoryId), 'repo')
  return { ...row, sourceKind, repoPath }
}
export type RuntimeStory = ReturnType<typeof projectStory>
export function assertNonoverlap(path: string, others: readonly string[]) {
  if (others.some(other => !path || !other || path === other || path.startsWith(other + '/') || other.startsWith(path + '/')))
    throw new Error('Story directories overlap in this Repository.')
}

export class StudioStore {
  constructor(private readonly db: SharedDatabase<StudioDb>) {}

  get navigation() { return new WorkspaceNavigation(this.db) }
  get dashboard() { return new DashboardStore(this.db.read) }

  async ensureUser(input: Pick<Users, 'id' | 'email' | 'name' | 'role'>) {
    return this.db.withWriteTransaction([guard(input.id, 'owner', input.id)], async tx => {
      const timestamp = now()
      await tx.insertInto('users').values({ ...input, createdAt: timestamp, updatedAt: timestamp })
        .onConflict(c => c.column('id').doNothing()).execute()
      await tx.insertInto('ownerSettings').values({
        ownerId: input.id, roleProfilesJson: storedStudioJson({}), defaultBudgetJson: storedStudioJson({}), updatedAt: timestamp,
      }).onConflict(c => c.column('ownerId').doNothing()).execute()
      return tx.selectFrom('users').selectAll().where('id', '=', input.id).executeTakeFirstOrThrow()
    })
  }

  async listStories(ownerId: string, workspace = studioWorkspaceDir()) {
    return (await catalog(this.db.read).where('stories.ownerId', '=', ownerId).where('stories.archivedAt', 'is', null).where('repositories.archivedAt', 'is', null).orderBy('stories.createdAt').orderBy('stories.id').execute()).map(row => projectStory(row, workspace))
  }

  async gitConnection(ownerId: string, provider: string, id?: string) {
    let query = this.db.read.selectFrom('gitConnections').selectAll().where('ownerId', '=', ownerId)
      .where('provider', '=', provider).where('state', '=', 'connected')
    if (id !== undefined) query = query.where('id', '=', id)
    const rows = await query.limit(2).execute()
    return rows.length === 1 ? rows[0] : undefined
  }

  async listRemoteStories(workspace = studioWorkspaceDir()) {
    return (await catalog(this.db.read).where('repositories.sourceKind', '=', 'remote').execute()).map(row => projectStory(row, workspace))
  }

  async getStory(ownerId: string, id: string, workspace = studioWorkspaceDir()) {
    return projectStory(await catalog(this.db.read).where('stories.ownerId', '=', ownerId).where('stories.id', '=', id).executeTakeFirstOrThrow(), workspace)
  }

  findRepository(ownerId: string, input: { sourceKind: StorySource; remoteRepoId?: string; repoPath?: string }) {
    let q = this.db.read.selectFrom('repositories').selectAll().where('ownerId', '=', ownerId)
    if (input.sourceKind === 'local') q = q.where('sourceKind', '=', 'local').where('localRepoPath', '=', input.repoPath!)
    else if (input.sourceKind === 'managed') return Promise.resolve(undefined)
    else q = q.where('sourceKind', '=', 'remote').where('provider', '=', input.sourceKind).where('remoteRepoId', '=', input.remoteRepoId!)
    return q.executeTakeFirst()
  }

  listRepositories(ownerId: string, allowLocal: boolean) {
    return this.db.read.selectFrom('repositories as r')
      .leftJoin('gitConnections as c', join => join.onRef('c.id', '=', 'r.connectionId').onRef('c.ownerId', '=', 'r.ownerId'))
      .selectAll('r').select(['c.state as connectionState', 'c.displayIdentity as displayIdentity'])
      .where('r.ownerId', '=', ownerId).$if(!allowLocal, q => q.where('r.sourceKind', '!=', 'local'))
      .orderBy('r.createdAt').orderBy('r.id').execute()
  }

  getRepository(ownerId: string, id: string) {
    return this.db.read.selectFrom('repositories').selectAll().where('ownerId', '=', ownerId).where('id', '=', id).executeTakeFirst()
  }

  async registerRemote(ownerId: string, provider: 'github' | 'gitlab', connectionId: string, remote: { id: string; fullName: string; defaultBranch: string }, expectedRevision?: number) {
    return this.db.withWriteTransaction([guard(ownerId, 'owner', ownerId), guard(ownerId, 'connection', connectionId)], async tx => {
      const connection = await tx.selectFrom('gitConnections').selectAll().where('ownerId', '=', ownerId)
        .where('provider', '=', provider).where('id', '=', connectionId).executeTakeFirst()
      if (!connection || connection.state !== 'connected' || (expectedRevision !== undefined && connection.revision !== expectedRevision))
        throw new StudioClientError(409, 'Git connection changed. Reauthorize or retry.')
      const existing = await tx.selectFrom('repositories').selectAll().where('ownerId', '=', ownerId)
        .where('provider', '=', provider).where('remoteRepoId', '=', remote.id).executeTakeFirst()
      if (existing) {
        if (existing.connectionId !== connectionId) throw new StudioClientError(409, 'Repository is already registered. Rebind it explicitly.')
        if (existing.archivedAt) return existing
        if (existing.remoteFullName === remote.fullName && existing.defaultBranch === (remote.defaultBranch || null)) return existing
        return tx.updateTable('repositories').set({ remoteFullName: remote.fullName, defaultBranch: remote.defaultBranch || null, updatedAt: now() })
          .where('ownerId', '=', ownerId).where('id', '=', existing.id).returningAll().executeTakeFirstOrThrow()
      }
      const timestamp = now()
      return tx.insertInto('repositories').values({ id: randomUUID(), ownerId, sourceKind: 'remote', provider,
        remoteRepoId: remote.id, remoteFullName: remote.fullName, defaultBranch: remote.defaultBranch || null,
        connectionId, bindingState: 'bound', localRepoPath: null, localCommonDir: null, archivedAt: null,
        createdAt: timestamp, updatedAt: timestamp }).returningAll().executeTakeFirstOrThrow()
    })
  }

  async registerLocal(ownerId: string, path: string, commonDir: string) {
    return this.db.withWriteTransaction([guard(ownerId, 'owner', ownerId)], async tx => {
      const existing = await tx.selectFrom('repositories').selectAll().where('ownerId', '=', ownerId)
        .where('sourceKind', '=', 'local').where(eb => eb.or([eb('localRepoPath', '=', path), eb('localCommonDir', '=', commonDir)])).executeTakeFirst()
      if (existing) {
        if (existing.localRepoPath !== path || existing.localCommonDir !== commonDir) throw new StudioClientError(409, 'Local repository identity differs from its registered checkout.')
        return existing
      }
      const timestamp = now()
      return tx.insertInto('repositories').values({ id: randomUUID(), ownerId, sourceKind: 'local', provider: null,
        remoteRepoId: null, remoteFullName: null, defaultBranch: null, connectionId: null, bindingState: null,
        localRepoPath: path, localCommonDir: commonDir, archivedAt: null,
        createdAt: timestamp, updatedAt: timestamp }).returningAll().executeTakeFirstOrThrow()
    })
  }

  async refreshRepository(ownerId: string, repositoryId: string, connectionId: string, provider: 'github' | 'gitlab',
    remote: { id: string; fullName: string; defaultBranch: string }, expectedRevision?: number) {
    return this.db.withWriteTransaction([guard(ownerId, 'owner', ownerId), guard(ownerId, 'connection', connectionId), guard(ownerId, 'repository', repositoryId)], async tx => {
      const connection = await tx.selectFrom('gitConnections').select(['state', 'revision']).where('ownerId', '=', ownerId)
        .where('provider', '=', provider).where('id', '=', connectionId).executeTakeFirst()
      if (!connection || connection.state !== 'connected' || (expectedRevision !== undefined && connection.revision !== expectedRevision))
        throw new StudioClientError(409, 'Git connection changed. Reauthorize or retry.')
      const current = await tx.selectFrom('repositories').selectAll().where('ownerId', '=', ownerId).where('id', '=', repositoryId)
        .where('provider', '=', provider).where('connectionId', '=', connectionId).where('remoteRepoId', '=', remote.id).executeTakeFirst()
      if (!current || current.archivedAt) throw new StudioClientError(409, 'Repository is archived or its binding changed. Retry.')
      if (current.remoteFullName === remote.fullName && current.defaultBranch === (remote.defaultBranch || null)) return current
      const result = await tx.updateTable('repositories').set({ remoteFullName: remote.fullName, defaultBranch: remote.defaultBranch || null, updatedAt: now() })
        .where('ownerId', '=', ownerId).where('id', '=', repositoryId).where('provider', '=', provider)
        .where('connectionId', '=', connectionId).where('remoteRepoId', '=', remote.id).returningAll().executeTakeFirst()
      if (!result) throw new StudioClientError(409, 'Repository binding changed. Retry.')
      return result
    })
  }

  bootstrapIntent(ownerId: string, repositoryId: string) {
    return this.db.read.selectFrom('repositoryBootstrapIntents').selectAll()
      .where('ownerId', '=', ownerId).where('repositoryId', '=', repositoryId).executeTakeFirst()
  }

  saveBootstrapIntent(ownerId: string, input: Omit<RepositoryBootstrapIntents, 'ownerId' | 'createdAt' | 'updatedAt'>,
    connectionId: string, previous?: RepositoryBootstrapIntents) {
    return this.db.withWriteTransaction([guard(ownerId, 'owner', ownerId), guard(ownerId, 'repository', input.repositoryId),
      guard(ownerId, 'connection', connectionId)], async tx => {
      const repository = await tx.selectFrom('repositories').selectAll().where('ownerId', '=', ownerId).where('id', '=', input.repositoryId).executeTakeFirst()
      const connection = await tx.selectFrom('gitConnections').selectAll().where('ownerId', '=', ownerId).where('id', '=', connectionId).executeTakeFirst()
      if (!repository || repository.archivedAt || repository.provider !== input.provider || repository.remoteRepoId !== input.remoteRepoId ||
          repository.connectionId !== connectionId || connection?.state !== 'connected')
        throw new StudioClientError(409, 'Repository authorization changed. Reconnect or retry.')
      const current = await tx.selectFrom('repositoryBootstrapIntents').selectAll().where('ownerId', '=', ownerId)
        .where('repositoryId', '=', input.repositoryId).executeTakeFirst()
      if (current?.id !== previous?.id || current?.state !== previous?.state)
        throw new StudioClientError(409, 'Bootstrap intent changed. Refresh and retry.')
      const timestamp = now()
      const row = { ...input, ownerId, createdAt: current?.id === input.id ? current.createdAt : timestamp, updatedAt: timestamp }
      if (current) await tx.updateTable('repositoryBootstrapIntents').set(row).where('ownerId', '=', ownerId)
        .where('repositoryId', '=', input.repositoryId).execute()
      else await tx.insertInto('repositoryBootstrapIntents').values(row).execute()
      return row
    })
  }

  async repositoryStories(ownerId: string, repositoryId: string) {
    return this.db.read.selectFrom('stories').selectAll().where('ownerId', '=', ownerId).where('repositoryId', '=', repositoryId).execute()
  }

  createStory(ownerId: string, input: StoryInput, initialThread?: ThreadInput, workspace = studioWorkspaceDir()) {
    const repositoryId = input.repositoryId ?? input.id
    return this.db.withWriteTransaction([guard(ownerId, 'owner', ownerId), guard(ownerId, 'repository', repositoryId), guard(ownerId, 'story', input.id)], async tx => {
      const timestamp = now()
      const remote = input.sourceKind === 'github' || input.sourceKind === 'gitlab'
      const repository = await tx.selectFrom('repositories').selectAll().where('ownerId', '=', ownerId).where('id', '=', repositoryId).executeTakeFirst()
      if (!repository) {
        await tx.insertInto('repositories').values({
          id: repositoryId, ownerId, sourceKind: remote ? 'remote' : input.sourceKind, provider: remote ? input.sourceKind : null,
          remoteRepoId: input.remoteRepoId ?? null, remoteFullName: input.remoteFullName ?? null, defaultBranch: input.defaultBranch ?? null,
          connectionId: input.connectionId ?? null, bindingState: remote ? input.connectionId ? 'bound' : 'unresolved' : null,
          localRepoPath: input.sourceKind === 'local' ? input.repoPath : null, localCommonDir: input.sourceKind === 'local' ? input.localCommonDir ?? input.repoPath : null,
          createdAt: timestamp, updatedAt: timestamp, archivedAt: null,
        }).execute()
      } else if (repository.archivedAt || repository.sourceKind !== (remote ? 'remote' : input.sourceKind) ||
          (remote && (repository.provider !== input.sourceKind || repository.remoteRepoId !== input.remoteRepoId || repository.connectionId !== (input.connectionId ?? null))) ||
          (input.sourceKind === 'local' && (repository.localRepoPath !== input.repoPath || repository.localCommonDir !== input.localCommonDir))) {
        throw new Error('Repository identity mismatch')
      }
      const existing = await tx.selectFrom('stories').select('storySubdir').where('ownerId', '=', ownerId).where('repositoryId', '=', repositoryId).execute()
      assertNonoverlap(input.storySubdir, existing.map(row => row.storySubdir))
      const sha = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/
      if (input.initializationSha ? !sha.test(input.initializationSha) ||
          (remote ? !input.initializationBaseSha || !sha.test(input.initializationBaseSha) || !input.initializationTargetBranch ||
            initialThread?.baseSha !== input.initializationBaseSha || initialThread?.publicationTargetBranch !== input.initializationTargetBranch
            : !!input.initializationBaseSha || !!input.initializationTargetBranch)
          : !!input.initializationBaseSha || !!input.initializationTargetBranch)
        throw new Error('Invalid Story initialization baseline.')
      await tx.insertInto('stories').values({ id: input.id, ownerId, repositoryId, title: input.title, storySubdir: input.storySubdir,
        createdAt: timestamp, updatedAt: timestamp, archivedAt: null, initializationSha: input.initializationSha ?? null, initializationBaseSha: input.initializationBaseSha ?? null, initializationTargetBranch: input.initializationTargetBranch ?? null }).execute()
      if (initialThread) {
        if (initialThread.storyId !== input.id) throw new Error('Initial Thread belongs to a different Story')
        await tx.insertInto('threads').values(threadValues(ownerId, initialThread)).execute()
      }
      return projectStory(await catalog(tx).where('stories.ownerId', '=', ownerId).where('stories.id', '=', input.id).executeTakeFirstOrThrow(), workspace)
    })
  }

  listThreads(ownerId: string, storyId: string, includeArchived = false) {
    let query = this.db.read.selectFrom('threads').selectAll().where('ownerId', '=', ownerId).where('storyId', '=', storyId)
    if (!includeArchived) query = query.where('archivedAt', 'is', null).where(eb => eb.exists(
      eb.selectFrom('stories as s').innerJoin('repositories as r', join => join.onRef('r.id', '=', 's.repositoryId').onRef('r.ownerId', '=', 's.ownerId'))
        .select('s.id').whereRef('s.id', '=', 'threads.storyId').whereRef('s.ownerId', '=', 'threads.ownerId')
        .where('s.archivedAt', 'is', null).where('r.archivedAt', 'is', null)))
    return query.orderBy('createdAt').orderBy('id').execute()
  }

  async assertActiveThread(ownerId: string, id: string, db: QueryExecutor<StudioDb> = this.db.read) {
    const thread = await db.selectFrom('threads').selectAll().where('ownerId', '=', ownerId).where('id', '=', id).executeTakeFirstOrThrow()
    const story = await catalog(db).where('stories.ownerId', '=', ownerId).where('stories.id', '=', thread.storyId).executeTakeFirstOrThrow()
    if (thread.archivedAt || story.archivedAt || story.repositoryArchivedAt)
      throw new StudioClientError(409, 'Thread, Story or Repository is archived.')
    return thread
  }

  setCatalogArchive(ownerId: string, kind: CatalogResource, id: string, archived: boolean) {
    const table = kind === 'repository' ? 'repositories' : kind === 'story' ? 'stories' : 'threads'
    return this.db.withWriteTransaction([guard(ownerId, 'owner', ownerId), guard(ownerId, kind, id)], async tx => {
      const row = await tx.selectFrom(table).select(['id', 'archivedAt']).where('ownerId', '=', ownerId).where('id', '=', id).executeTakeFirstOrThrow()
      if (!!row.archivedAt !== archived)
        await tx.updateTable(table).set({ archivedAt: archived ? now() : null, updatedAt: now() }).where('ownerId', '=', ownerId).where('id', '=', id).execute()
    })
  }

  deleteCatalogParent(ownerId: string, kind: 'repository' | 'story', id: string) {
    return this.db.withWriteTransaction([guard(ownerId, 'owner', ownerId), guard(ownerId, kind, id)], async tx => {
      if (kind === 'repository') {
        await tx.deleteFrom('repositoryBootstrapIntents').where('ownerId', '=', ownerId).where('repositoryId', '=', id).execute()
        await tx.deleteFrom('repositories').where('ownerId', '=', ownerId).where('id', '=', id).returning('id').executeTakeFirstOrThrow()
      } else {
        // Never use the Thread FK cascade as a substitute for checkpoint/worktree cleanup.
        const child = await tx.selectFrom('threads').select('id').where('ownerId', '=', ownerId).where('storyId', '=', id).executeTakeFirst()
        if (child) throw new StudioClientError(409, 'Clean up dependent Threads first.')
        await tx.deleteFrom('stories').where('ownerId', '=', ownerId).where('id', '=', id).returning('id').executeTakeFirstOrThrow()
      }
    })
  }

  listRecoveryThreads() {
    return this.db.read.selectFrom('threads').select(['ownerId', 'id']).execute()
  }

  getThread(ownerId: string, id: string) {
    return this.db.read.selectFrom('threads').selectAll().where('ownerId', '=', ownerId).where('id', '=', id).executeTakeFirstOrThrow()
  }

  createThread(ownerId: string, input: ThreadInput) {
    return this.db.withWriteTransaction([guard(ownerId, 'owner', ownerId), guard(ownerId, 'story', input.storyId), guard(ownerId, 'thread', input.id)], async tx => {
      const story = await catalog(tx).where('stories.ownerId', '=', ownerId).where('stories.id', '=', input.storyId).executeTakeFirstOrThrow()
      if (story.archivedAt || story.repositoryArchivedAt) throw new StudioClientError(409, 'Story or Repository is archived.')
      return tx.insertInto('threads').values(threadValues(ownerId, input)).returningAll().executeTakeFirstOrThrow()
    })
  }

  renameThread(ownerId: string, id: string, title: string) {
    return this.updateThread(ownerId, id, { title })
  }

  archiveThread(ownerId: string, id: string) {
    return this.setCatalogArchive(ownerId, 'thread', id, true)
  }

  private updateThread(ownerId: string, id: string, values: Partial<Pick<Threads, 'title' | 'archivedAt'>>) {
    return this.db.withWriteTransaction([guard(ownerId, 'owner', ownerId), guard(ownerId, 'thread', id)], async tx => {
      await this.assertActiveThread(ownerId, id, tx)
      return tx.updateTable('threads').set({ ...values, updatedAt: now() })
        .where('ownerId', '=', ownerId).where('id', '=', id).returningAll().executeTakeFirstOrThrow()
    })
  }

  deleteThread(ownerId: string, id: string) {
    return this.db.withWriteTransaction([guard(ownerId, 'owner', ownerId), guard(ownerId, 'thread', id)], async tx =>
      tx.deleteFrom('threads').where('ownerId', '=', ownerId).where('id', '=', id).returning('id').executeTakeFirstOrThrow())
  }

  getPublication(ownerId: string, threadId: string) {
    return this.db.read.selectFrom('publications').selectAll().where('ownerId', '=', ownerId)
      .where('threadId', '=', threadId).executeTakeFirst()
  }

  savePublication(ownerId: string, input: Omit<Publications, 'ownerId' | 'createdAt' | 'updatedAt'>) {
    return this.db.withWriteTransaction([guard(ownerId, 'owner', ownerId), guard(ownerId, 'thread', input.threadId)], async tx => {
      await this.assertActiveThread(ownerId, input.threadId, tx)
      const timestamp = now()
      const { id, threadId, ...changes } = input
      return tx.insertInto('publications').values({ ...input, ownerId, createdAt: timestamp, updatedAt: timestamp })
        .onConflict(c => c.columns(['ownerId', 'threadId']).doUpdateSet({ ...changes, updatedAt: timestamp }))
        .returningAll().executeTakeFirstOrThrow()
    })
  }

  getSettings(ownerId: string) {
    return this.db.read.selectFrom('ownerSettings').selectAll().where('ownerId', '=', ownerId).executeTakeFirstOrThrow()
  }

  setSettings(ownerId: string, roleProfiles: unknown, defaultBudget: unknown) {
    return this.db.withWriteTransaction([guard(ownerId, 'owner', ownerId)], async tx =>
      tx.updateTable('ownerSettings').set({ roleProfilesJson: storedStudioJson(roleProfiles), defaultBudgetJson: storedStudioJson(defaultBudget), updatedAt: now() })
        .where('ownerId', '=', ownerId).returningAll().executeTakeFirstOrThrow())
  }

  setDefaultBudget(ownerId: string, budget: OwnerPreferences['budget']) {
    return this.db.withWriteTransaction([guard(ownerId, 'owner', ownerId)], async tx =>
      tx.updateTable('ownerSettings').set({ defaultBudgetJson: storedStudioJson(budget), updatedAt: now() })
        .where('ownerId', '=', ownerId).returningAll().executeTakeFirstOrThrow())
  }

  seedProfiles(ownerId: string, profiles: OwnerPreferences['profiles']) {
    return this.db.withWriteTransaction([guard(ownerId, 'owner', ownerId)], async tx =>
      tx.updateTable('ownerSettings').set({ roleProfilesJson: storedStudioJson(profiles), updatedAt: now() })
        .where('ownerId', '=', ownerId).where('roleProfilesJson', '=', '{}').execute())
  }

  setThreadSettings(ownerId: string, id: string, settings: ThreadSettings) {
    return this.db.withWriteTransaction([guard(ownerId, 'owner', ownerId), guard(ownerId, 'thread', id)], async tx => {
      await this.assertActiveThread(ownerId, id, tx)
      return tx.updateTable('threads').set({
        defaultMode: settings.mode, roleOverridesJson: storedStudioJson(settings.profiles),
        budgetOverridesJson: storedStudioJson(settings.budget), updatedAt: now(),
      }).where('ownerId', '=', ownerId).where('id', '=', id).returningAll().executeTakeFirstOrThrow()
    })
  }

  appendMessage(ownerId: string, input: Omit<ThreadMessages, 'ownerId' | 'createdAt'>) {
    return this.insertMessage(ownerId, input, false).then(row => {
      if (!row) throw new Error('Message was not appended')
      return row
    })
  }

  appendSummary(ownerId: string, input: Omit<ThreadMessages, 'ownerId' | 'createdAt'>) {
    return this.insertMessage(ownerId, input, true)
  }

  private insertMessage(ownerId: string, input: Omit<ThreadMessages, 'ownerId' | 'createdAt'>, idempotent: boolean) {
    return this.db.withWriteTransaction([guard(ownerId, 'thread', input.threadId)], async tx => {
      const last = await tx.selectFrom('threadMessages').select('createdAt')
        .where('ownerId', '=', ownerId).where('threadId', '=', input.threadId).orderBy('createdAt', 'desc').executeTakeFirst()
      const createdAt = studioTimestamp(new Date(Math.max(Date.now(), last ? Date.parse(last.createdAt) + 1 : 0)))
      const insert = tx.insertInto('threadMessages').values({ ...input, ownerId, createdAt })
      return (idempotent ? insert.onConflict(c => c.column('id').doNothing()) : insert).returningAll().executeTakeFirst()
    })
  }

  listMessages(ownerId: string, threadId: string) {
    return this.db.read.selectFrom('threadMessages').selectAll().where('ownerId', '=', ownerId).where('threadId', '=', threadId).orderBy('createdAt').orderBy('id').execute()
  }

  enqueueSteering(ownerId: string, input: Pick<ThreadSteering, 'id' | 'threadId' | 'message'>) {
    return this.db.withWriteTransaction([guard(ownerId, 'thread', input.threadId)], async tx =>
      tx.insertInto('threadSteering').values({ ...input, ownerId, status: 'pending', createdAt: now(), deliveredAt: null, deliveryId: null }).returningAll().executeTakeFirstOrThrow())
  }

  listSteering(ownerId: string, threadId: string) {
    return this.db.read.selectFrom('threadSteering').selectAll().where('ownerId', '=', ownerId).where('threadId', '=', threadId).orderBy('createdAt').orderBy('id').execute()
  }
}

function threadValues(ownerId: string, input: ThreadInput): Threads {
  const timestamp = now()
  return {
    ownerId, createdAt: timestamp, updatedAt: timestamp, archivedAt: null, baseSha: null, lastAccessedAt: null, publicationTargetBranch: null, publicationTargetState: null,
    parentThreadId: null, forkedFromCheckpointId: null, forkedFromCommitSha: null,
    defaultMode: 'collaborative', roleOverridesJson: storedStudioJson({}), budgetOverridesJson: storedStudioJson({}), ...input,
  }
}
