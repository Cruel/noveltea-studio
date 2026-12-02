import { z } from 'zod'

export const activityStatusSchema = z.enum(['active', 'paused', 'interrupted', 'unavailable'])
export const threadActivitySchema = z.object({ threadId: z.string(), storyId: z.string(), status: activityStatusSchema })
export const activitySnapshotSchema = z.object({ threads: z.array(threadActivitySchema) })
export const activityUpdateSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('upsert'), thread: threadActivitySchema }),
  z.object({ kind: z.literal('remove'), threadId: z.string() }),
])
export type ThreadActivity = z.infer<typeof threadActivitySchema>
export type ActivityStatus = ThreadActivity['status']
export type ActivityUpdate = z.infer<typeof activityUpdateSchema>
export type ActivityMap = ReadonlyMap<string, ThreadActivity>

export function applyActivityUpdate(threads: ActivityMap, update: ActivityUpdate): ActivityMap {
  if (update.kind === 'remove') {
    if (!threads.has(update.threadId)) return threads
    const next = new Map(threads); next.delete(update.threadId); return next
  }
  const thread = update.thread
  const previous = threads.get(thread.threadId)
  if (previous?.storyId === thread.storyId && previous.status === thread.status) return threads
  return new Map(threads).set(thread.threadId, thread)
}

// Unfinished work takes precedence over background activity when a Story has
// several Threads; keep all counts available in the accessible tooltip.
const priority: Record<ActivityStatus, number> = { active: 1, unavailable: 2, paused: 3, interrupted: 4 }
export function storyActivity(threads: ActivityMap) {
  const stories = new Map<string, { status: ActivityStatus; counts: Partial<Record<ActivityStatus, number>> }>()
  for (const thread of threads.values()) {
    const previous = stories.get(thread.storyId)
    if (!previous) stories.set(thread.storyId, { status: thread.status, counts: { [thread.status]: 1 } })
    else {
      previous.counts[thread.status] = (previous.counts[thread.status] ?? 0) + 1
      if (priority[thread.status] > priority[previous.status]) previous.status = thread.status
    }
  }
  return stories
}
