import type { SharedDatabase, WriteGuard } from './kysely-connection'
import type { StudioDb, Stories, Threads, Users, ThreadMessages, ThreadSteering, Publications } from './migrations/legacy-studio-db'
import type { OwnerSettings as OwnerPreferences, ThreadSettings } from '../lib/settings'
import { storedStudioJson, studioTimestamp } from './kysely-values'

const now = () => studioTimestamp(new Date())
const guard = (ownerId: string, kind: WriteGuard['kind'], id: string): WriteGuard => ({ ownerId, kind, id })

export type StoryInput = Pick<Stories, 'id' | 'title' | 'repoPath' | 'storySubdir'> & { sourceKind: 'managed' | 'local' | 'github' | 'gitlab' } & Partial<Pick<Stories, 'remoteRepoId' | 'remoteFullName' | 'defaultBranch'>>
export type ThreadInput = Pick<Threads, 'id' | 'storyId' | 'title' | 'branchName' | 'worktreePath'> & Partial<Pick<Threads, 'parentThreadId' | 'forkedFromCheckpointId' | 'forkedFromCommitSha' | 'defaultMode' | 'roleOverridesJson' | 'budgetOverridesJson' | 'baseSha'>>

export class StudioStore {
  constructor(private readonly db: SharedDatabase<StudioDb>) {}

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

  listStories(ownerId: string) {
    return this.db.read.selectFrom('stories').selectAll().where('ownerId', '=', ownerId).orderBy('createdAt').orderBy('id').execute()
  }

  async gitAccountId(ownerId: string, providerId: string) {
    const account = await this.db.read.selectFrom('accounts').select('id').where('userId', '=', ownerId)
      .where('providerId', '=', providerId).orderBy('createdAt').orderBy('id').executeTakeFirst()
    return account?.id
  }

  listRemoteStories() {
    return this.db.read.selectFrom('stories').selectAll().where('sourceKind', 'in', ['github', 'gitlab']).execute()
  }

  getStory(ownerId: string, id: string) {
    return this.db.read.selectFrom('stories').selectAll().where('ownerId', '=', ownerId).where('id', '=', id).executeTakeFirstOrThrow()
  }

  createStory(ownerId: string, input: StoryInput, initialThread?: ThreadInput) {
    return this.db.withWriteTransaction([guard(ownerId, 'story', input.id)], async tx => {
      const timestamp = now()
      const story = await tx.insertInto('stories').values({ ...input, ownerId, createdAt: timestamp, updatedAt: timestamp })
        .returningAll().executeTakeFirstOrThrow()
      if (initialThread) {
        if (initialThread.storyId !== story.id) throw new Error('Initial Thread belongs to a different Story')
        await tx.insertInto('threads').values(threadValues(ownerId, initialThread)).execute()
      }
      return story
    })
  }

  listThreads(ownerId: string, storyId: string, includeArchived = false) {
    let query = this.db.read.selectFrom('threads').selectAll().where('ownerId', '=', ownerId).where('storyId', '=', storyId)
    if (!includeArchived) query = query.where('archivedAt', 'is', null)
    return query.orderBy('createdAt').orderBy('id').execute()
  }

  listRecoveryThreads() {
    return this.db.read.selectFrom('threads').select(['ownerId', 'id']).execute()
  }

  getThread(ownerId: string, id: string) {
    return this.db.read.selectFrom('threads').selectAll().where('ownerId', '=', ownerId).where('id', '=', id).executeTakeFirstOrThrow()
  }

  createThread(ownerId: string, input: ThreadInput) {
    return this.db.withWriteTransaction([guard(ownerId, 'story', input.storyId), guard(ownerId, 'thread', input.id)], async tx =>
      tx.insertInto('threads').values(threadValues(ownerId, input)).returningAll().executeTakeFirstOrThrow())
  }

  renameThread(ownerId: string, id: string, title: string) {
    return this.updateThread(ownerId, id, { title })
  }

  archiveThread(ownerId: string, id: string) {
    return this.updateThread(ownerId, id, { archivedAt: now() })
  }

  private updateThread(ownerId: string, id: string, values: Partial<Pick<Threads, 'title' | 'archivedAt'>>) {
    return this.db.withWriteTransaction([guard(ownerId, 'thread', id)], async tx =>
      tx.updateTable('threads').set({ ...values, updatedAt: now() })
        .where('ownerId', '=', ownerId).where('id', '=', id).returningAll().executeTakeFirstOrThrow())
  }

  deleteThread(ownerId: string, id: string) {
    return this.db.withWriteTransaction([guard(ownerId, 'thread', id)], async tx =>
      tx.deleteFrom('threads').where('ownerId', '=', ownerId).where('id', '=', id).returning('id').executeTakeFirstOrThrow())
  }

  getPublication(ownerId: string, threadId: string) {
    return this.db.read.selectFrom('publications').selectAll().where('ownerId', '=', ownerId)
      .where('threadId', '=', threadId).executeTakeFirst()
  }

  savePublication(ownerId: string, input: Omit<Publications, 'ownerId' | 'createdAt' | 'updatedAt'>) {
    return this.db.withWriteTransaction([guard(ownerId, 'thread', input.threadId)], async tx => {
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
    return this.db.withWriteTransaction([guard(ownerId, 'thread', id)], async tx =>
      tx.updateTable('threads').set({
        defaultMode: settings.mode, roleOverridesJson: storedStudioJson(settings.profiles),
        budgetOverridesJson: storedStudioJson(settings.budget), updatedAt: now(),
      }).where('ownerId', '=', ownerId).where('id', '=', id).returningAll().executeTakeFirstOrThrow())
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
    ownerId, createdAt: timestamp, updatedAt: timestamp, archivedAt: null, baseSha: null,
    parentThreadId: null, forkedFromCheckpointId: null, forkedFromCommitSha: null,
    defaultMode: 'collaborative', roleOverridesJson: storedStudioJson({}), budgetOverridesJson: storedStudioJson({}), ...input,
  }
}
