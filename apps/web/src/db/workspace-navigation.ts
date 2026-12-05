import type { QueryExecutor, SharedDatabase } from './kysely-connection'
import type { StudioDb } from './studio-db'
import { studioTimestamp } from './kysely-values'

function stories(db: QueryExecutor<StudioDb>, ownerId: string, allowLocal: boolean) {
  return db.selectFrom('stories as s')
    .innerJoin('repositories as r', join => join.onRef('r.id', '=', 's.repositoryId').onRef('r.ownerId', '=', 's.ownerId'))
    .where('s.ownerId', '=', ownerId)
    .$if(!allowLocal, q => q.where('r.sourceKind', '!=', 'local'))
    .select(['s.id', 's.repositoryId', 's.title', 's.storySubdir', 's.archivedAt', 'r.archivedAt as repositoryArchivedAt', 'r.sourceKind', 'r.provider'])
}
function storyView(row: Awaited<ReturnType<ReturnType<typeof stories>['execute']>>[number]) {
  const sourceKind = row.sourceKind === 'remote' ? row.provider : row.sourceKind
  if (sourceKind !== 'github' && sourceKind !== 'gitlab' && sourceKind !== 'local' && sourceKind !== 'managed') throw new Error('Invalid repository source')
  return { id: row.id, repositoryId: row.repositoryId, archivedAt: row.archivedAt, repositoryArchivedAt: row.repositoryArchivedAt, title: row.title, storySubdir: row.storySubdir,
    sourceKind: sourceKind as 'github' | 'gitlab' | 'local' | 'managed', effectivelyArchived: !!(row.archivedAt || row.repositoryArchivedAt) }
}
function threads(db: QueryExecutor<StudioDb>, ownerId: string, storyId: string) {
  return db.selectFrom('threads').where('ownerId', '=', ownerId).where('storyId', '=', storyId)
    .select(['id', 'storyId', 'title', 'defaultMode', 'parentThreadId', 'archivedAt', 'lastAccessedAt'])
}
function threadView<T extends Awaited<ReturnType<ReturnType<typeof threads>['execute']>>[number]>(row: T, parentArchived: boolean) {
  return { ...row, effectivelyArchived: parentArchived || !!row.archivedAt }
}

/** Current-schema navigation only. No Git or model access, and reads never write recency. */
export class WorkspaceNavigation {
  constructor(private readonly db: SharedDatabase<StudioDb>) {}

  async listStories(ownerId: string, allowLocal: boolean, includeArchived = false) {
    const rows = await stories(this.db.read, ownerId, allowLocal)
      .$if(!includeArchived, q => q.where('s.archivedAt', 'is', null).where('r.archivedAt', 'is', null)).orderBy('s.createdAt').orderBy('s.id').execute()
    return rows.map(storyView)
  }

  async catalog(ownerId: string, allowLocal: boolean, includeArchived = false) {
    const views = await this.listStories(ownerId, allowLocal, includeArchived)
    const activeThreads = await this.db.read.selectFrom('threads as t')
      .innerJoin('stories as s', join => join.onRef('s.id', '=', 't.storyId').onRef('s.ownerId', '=', 't.ownerId'))
      .innerJoin('repositories as r', join => join.onRef('r.id', '=', 's.repositoryId').onRef('r.ownerId', '=', 's.ownerId'))
      .where('t.ownerId', '=', ownerId).$if(!includeArchived, q => q.where('t.archivedAt', 'is', null).where('s.archivedAt', 'is', null).where('r.archivedAt', 'is', null))
      .$if(!allowLocal, q => q.where('r.sourceKind', '!=', 'local'))
      .select(['t.id', 't.storyId', 't.title', 't.defaultMode', 't.parentThreadId', 't.archivedAt', 't.lastAccessedAt', 't.updatedAt', 't.createdAt'])
      .orderBy('t.createdAt').orderBy('t.id').execute()
    const archivedStories = new Set(views.filter(s => s.effectivelyArchived).map(s => s.id))
    return { stories: views, threads: activeThreads.map(row => threadView(row, archivedStories.has(row.storyId))) }
  }

  async resolve(ownerId: string, storyId: string, threadId: string | undefined, allowLocal: boolean) {
    const row = await stories(this.db.read, ownerId, allowLocal).where('s.id', '=', storyId).executeTakeFirst()
    if (!row) return null
    const story = storyView(row)
    const query = threads(this.db.read, ownerId, storyId)
    const selected = threadId !== undefined
      ? await query.where('id', '=', threadId).executeTakeFirst()
      : story.effectivelyArchived ? undefined : await query.where('archivedAt', 'is', null)
        .orderBy(eb => eb.case().when('lastAccessedAt', 'is', null).then(1).else(0).end())
        .orderBy('lastAccessedAt', 'desc').orderBy('updatedAt', 'desc').orderBy('createdAt', 'desc').orderBy('id', 'desc').executeTakeFirst()
    if (threadId !== undefined && !selected) return null
    return { story, thread: selected ? threadView(selected, story.effectivelyArchived) : null }
  }

  async recordAccess(ownerId: string, storyId: string, threadId: string, allowLocal: boolean, timestamp = studioTimestamp(new Date()), signal?: AbortSignal) {
    signal?.throwIfAborted()
    return this.db.withWriteTransaction([{ ownerId, kind: 'thread', id: threadId }], async tx => {
      const parent = await stories(tx, ownerId, allowLocal).where('s.id', '=', storyId).executeTakeFirst()
      if (!parent) return false
      const thread = await threads(tx, ownerId, storyId).where('id', '=', threadId).executeTakeFirst()
      if (!thread) return false
      signal?.throwIfAborted()
      await tx.updateTable('threads').set({ lastAccessedAt: studioTimestamp(timestamp) })
        .where('ownerId', '=', ownerId).where('storyId', '=', storyId).where('id', '=', threadId)
        .where(eb => eb.or([eb('lastAccessedAt', 'is', null), eb('lastAccessedAt', '<', timestamp)])).execute()
      return true
    })
  }

}
