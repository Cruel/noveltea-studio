import type { QueryExecutor } from './kysely-connection'
import type { StudioDb } from './studio-db'

export const DASHBOARD_LIMIT = 12
export const DASHBOARD_TURN_LIMIT = 40

/** One indexed latest-message lookup per Thread inside SQL, not a transcript
 * fetch. All joins retain owner identity. Access is never activity. */
function visibleThreads(db: QueryExecutor<StudioDb>, ownerId: string, allowLocal: boolean) {
  return db.selectFrom('threads as t')
    .innerJoin('stories as s', j => j.onRef('s.id', '=', 't.storyId').onRef('s.ownerId', '=', 't.ownerId'))
    .innerJoin('repositories as r', j => j.onRef('r.id', '=', 's.repositoryId').onRef('r.ownerId', '=', 's.ownerId'))
    .where('t.ownerId', '=', ownerId)
    .where('t.archivedAt', 'is', null).where('s.archivedAt', 'is', null).where('r.archivedAt', 'is', null)
    .$if(!allowLocal, q => q.where('r.sourceKind', '!=', 'local'))
}

function activeThreads(db: QueryExecutor<StudioDb>, ownerId: string, allowLocal: boolean) {
  return visibleThreads(db, ownerId, allowLocal)
    .leftJoin('threadMessages as m', j => j.onRef('m.ownerId', '=', 't.ownerId').onRef('m.threadId', '=', 't.id')
      .on(eb => eb('m.id', '=', eb.selectFrom('threadMessages as latest').select('latest.id')
        .whereRef('latest.ownerId', '=', 't.ownerId').whereRef('latest.threadId', '=', 't.id')
        .orderBy('latest.createdAt', 'desc').orderBy('latest.id', 'desc').limit(1))))
    .leftJoin('publications as p', j => j.onRef('p.ownerId', '=', 't.ownerId').onRef('p.threadId', '=', 't.id'))
    .select(['t.id', 't.storyId', 't.title', 's.title as storyTitle', 't.lastAccessedAt', 't.updatedAt', 't.createdAt',
      'm.kind as messageKind', 'm.createdAt as messageAt', 'p.updatedAt as publicationAt', 'p.phase as publicationPhase'])
    .select(eb => eb.case()
      .when(eb.and([eb('p.updatedAt', '>=', eb.ref('t.updatedAt')), eb.or([eb('m.createdAt', 'is', null), eb('p.updatedAt', '>=', eb.ref('m.createdAt'))])]))
      .then(eb.ref('p.updatedAt'))
      .when('m.createdAt', '>=', eb.ref('t.updatedAt')).then(eb.ref('m.createdAt'))
      .else(eb.ref('t.updatedAt')).end().as('lastActivityAt'))
}
export type DashboardThread = Awaited<ReturnType<ReturnType<typeof activeThreads>['execute']>>[number]

export class DashboardStore {
  constructor(private readonly db: QueryExecutor<StudioDb>) {}
  /** Unbounded candidate IDs for one activity subscription, never dashboard's
   * recency-limited presentation. Idle Threads without history are excluded. */
  async activityCandidates(ownerId: string, allowLocal: boolean, executing: readonly string[]) {
    // Use an indexed latest-message lookup; live invocations cover transitions
    // whose terminal summary has not yet been superseded by a new message.
    return activeThreads(this.db, ownerId, allowLocal).where(eb => eb.or([
      ...(executing.length ? [eb('t.id', 'in', executing)] : []),
      eb.and([eb('m.id', 'is', null), eb('t.forkedFromCheckpointId', 'is not', null)]),
      eb.and([eb('m.id', 'is not', null), eb.or([
        eb('m.kind', '!=', 'turn_summary'),
        eb.and([eb('m.body', 'not like', 'Turn completed%'), eb('m.body', '!=', 'Turn cancelled')]),
      ])]),
    ])).clearSelect().select(['t.id', 't.storyId']).execute()
  }
  activityThread(ownerId: string, allowLocal: boolean, threadId: string) {
    return visibleThreads(this.db, ownerId, allowLocal).where('t.id', '=', threadId)
      .select(['t.id', 't.storyId']).executeTakeFirst()
  }
  async read(ownerId: string, allowLocal: boolean) {
    const threads = activeThreads(this.db, ownerId, allowLocal)
    const [candidates, recent, activity, stories, repositories] = await Promise.all([
      // A terminal summary settles earlier prompts. Other messages and forks
      // may have a resumable checkpoint; the execution owner verifies status.
      threads.where(eb => eb.or([
        eb.and([eb('m.id', 'is', null), eb('t.forkedFromCheckpointId', 'is not', null)]),
        eb.and([eb('m.id', 'is not', null), eb.or([
          eb('m.kind', '!=', 'turn_summary'),
          eb.and([eb('m.body', 'not like', 'Turn completed%'), eb('m.body', '!=', 'Turn cancelled')]),
        ])]),
      ])).orderBy('lastActivityAt', 'desc').orderBy('t.id', 'desc').limit(DASHBOARD_TURN_LIMIT + 1).execute(),
      threads.orderBy(eb => eb.case().when('t.lastAccessedAt', 'is', null).then(1).else(0).end())
        .orderBy('t.lastAccessedAt', 'desc').orderBy('t.updatedAt', 'desc').orderBy('t.createdAt', 'desc')
        .orderBy('t.id', 'desc').limit(DASHBOARD_LIMIT).execute(),
      threads.orderBy('lastActivityAt', 'desc').orderBy('t.id', 'desc').limit(DASHBOARD_LIMIT).execute(),
      this.db.selectFrom('stories as s')
        .innerJoin('repositories as r', j => j.onRef('r.id', '=', 's.repositoryId').onRef('r.ownerId', '=', 's.ownerId'))
        .where('s.ownerId', '=', ownerId).where('s.archivedAt', 'is', null).where('r.archivedAt', 'is', null).$if(!allowLocal, q => q.where('r.sourceKind', '!=', 'local'))
        .select(['s.id', 's.title', 's.archivedAt', 'r.archivedAt as repositoryArchivedAt', 'r.sourceKind', 'r.provider'])
        .orderBy('s.updatedAt', 'desc').orderBy('s.id', 'desc').limit(DASHBOARD_LIMIT + 1).execute(),
      this.db.selectFrom('repositories as r')
        .leftJoin('gitConnections as c', j => j.onRef('c.ownerId', '=', 'r.ownerId').onRef('c.id', '=', 'r.connectionId').onRef('c.provider', '=', 'r.provider'))
        .where('r.ownerId', '=', ownerId).where('r.archivedAt', 'is', null).$if(!allowLocal, q => q.where('r.sourceKind', '!=', 'local'))
        .select(['r.id', 'r.sourceKind', 'r.provider', 'r.remoteFullName', 'r.localRepoPath', 'r.archivedAt', 'c.state as connectionState'])
        .orderBy('r.updatedAt', 'desc').orderBy('r.id', 'desc').limit(DASHBOARD_LIMIT + 1).execute(),
    ])
    return {
      candidates: candidates.slice(0, DASHBOARD_TURN_LIMIT), moreCandidates: candidates.length > DASHBOARD_TURN_LIMIT,
      recent, activity,
      stories: stories.slice(0, DASHBOARD_LIMIT).map(s => ({ id: s.id, title: s.title, sourceKind: s.sourceKind, provider: s.provider,
        effectivelyArchived: !!(s.archivedAt || s.repositoryArchivedAt) })),
      moreStories: stories.length > DASHBOARD_LIMIT,
      repositories: repositories.slice(0, DASHBOARD_LIMIT), moreRepositories: repositories.length > DASHBOARD_LIMIT,
    }
  }
}
