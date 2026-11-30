import { createMiddleware, createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import { getRequest, setResponseStatus } from '@tanstack/react-start/server'
import { NoResultError } from 'kysely'
import { authError, StudioClientError } from './session.server'
import { readAuthorizedStoryGraph, studioContext } from './studio.server'
import { ownerSettingsSchema, threadSettingsSchema } from './settings'

export const ownerBoundary = createMiddleware({ type: 'function' }).server(async ({ next }) => {
  try { return await next() }
  catch (error) {
    const response = error instanceof StudioClientError ? authError(error.status, error.message)
      : error instanceof NoResultError ? authError(404, 'Resource not found') : error
    if (response instanceof Response) setResponseStatus(response.status)
    throw response
  }
})
function requestSignal() {
  try { return getRequest().signal } catch { return undefined }
}
const id = z.string().uuid()
const title = z.string().trim().min(1).max(200)
export const storyInput = z.discriminatedUnion('sourceKind', [
  z.object({ sourceKind: z.literal('managed'), title }),
  z.object({ sourceKind: z.literal('local'), title, repoPath: z.string().min(1), storySubdir: z.string().optional() }),
  z.object({ sourceKind: z.enum(['github', 'gitlab']), title, remoteRepoId: z.string().regex(/^\d+$/), connectionId: z.string().min(1).max(200), storySubdir: z.string().max(1024) }),
])

export const getWorkspace = createServerFn({ method: 'GET' }).middleware([ownerBoundary]).handler(async () => {
  const { user, store, config, gitAuthorization } = await studioContext()
  const stories = (await store.listStories(user.id)).filter(s => config.mode === 'local' || s.sourceKind !== 'local')
  const threads = (await Promise.all(stories.map(story => store.listThreads(user.id, story.id)))).flat()
  const gitConnections = (await gitAuthorization?.connections.list(user.id) ?? []).filter(c => c.state === 'connected')
  const gitHosts = [...new Set(gitConnections.map(c => c.provider))]
  return { gitHosts, gitConnections, authMode: config.mode, stories: stories.map(({ id, title, sourceKind, storySubdir }) => ({ id, title, sourceKind, storySubdir })),
    threads: threads.map(({ id, storyId, title, defaultMode, parentThreadId }) => ({ id, storyId, title, defaultMode, parentThreadId })) }
})

export const getRemoteRepositories = createServerFn({ method: 'GET' }).middleware([ownerBoundary])
  .validator(z.object({ provider: z.enum(['github', 'gitlab']), connectionId: z.string().min(1).max(200) })).handler(async ({ data }) => {
    const { user, hosting } = await studioContext()
    return hosting.list(user.id, data.provider, data.connectionId)
  })

export const getMessages = createServerFn({ method: 'GET' }).middleware([ownerBoundary]).validator(id).handler(async ({ data }) => {
  const { user, turns } = await studioContext()
  return (await turns.inspectThread({ ownerId: user.id, threadId: data })).messages
})

export const createStory = createServerFn({ method: 'POST' }).middleware([ownerBoundary]).validator(storyInput).handler(async ({ data }) => {
  const { user, repos } = await studioContext()
  const story = await repos.createStory(user.id, data)
  return { id: story.id }
})

export const createThread = createServerFn({ method: 'POST' }).middleware([ownerBoundary]).validator(z.object({ storyId: id, title })).handler(async ({ data }) => {
  const { user, repos } = await studioContext()
  const thread = await repos.createThread(user.id, data.storyId, data.title)
  return { id: thread.id }
})

export const renameThread = createServerFn({ method: 'POST' }).middleware([ownerBoundary]).validator(z.object({ id, title })).handler(async ({ data }) => {
  const { user, repos } = await studioContext()
  await repos.renameThread(user.id, data.id, data.title)
})

export const archiveThread = createServerFn({ method: 'POST' }).middleware([ownerBoundary]).validator(id).handler(async ({ data }) => {
  const { user, turns } = await studioContext()
  await turns.archiveThread({ ownerId: user.id, threadId: data })
})

export const deleteThread = createServerFn({ method: 'POST' }).middleware([ownerBoundary]).validator(id).handler(async ({ data }) => {
  const { user, turns } = await studioContext()
  await turns.deleteThread({ ownerId: user.id, threadId: data })
})

export const resumeTurn = createServerFn({ method: 'POST' }).middleware([ownerBoundary]).validator(z.object({
  threadId: id, response: z.unknown().optional(), checkpointId: z.string().min(1).optional(), rewind: z.boolean().optional(),
})).handler(async ({ data }) => {
  const { user, turns } = await studioContext()
  await turns.resumeTurn({ ownerId: user.id, threadId: data.threadId, checkpointId: data.checkpointId, rewind: data.rewind,
    response: data.response as import('@noveltea/engine').ResumeTurnInput['response'] })
})

export const forkThread = createServerFn({ method: 'POST' }).middleware([ownerBoundary]).validator(z.object({
  threadId: id, title, checkpointId: z.string().min(1).optional(),
})).handler(async ({ data }) => {
  const { user, turns } = await studioContext()
  return turns.forkThread({ ownerId: user.id, ...data })
})

export const getSettings = createServerFn({ method: 'GET' }).middleware([ownerBoundary]).handler(async () => {
  const { user, settings } = await studioContext()
  return settings.get(user.id)
})

export const saveSettings = createServerFn({ method: 'POST' }).middleware([ownerBoundary]).validator(ownerSettingsSchema).handler(async ({ data }) => {
  const { user, settings } = await studioContext()
  return settings.save(user.id, data)
})

export const getThreadSettings = createServerFn({ method: 'GET' }).middleware([ownerBoundary]).validator(id).handler(async ({ data }) => {
  const { user, settings } = await studioContext()
  return settings.getThread(user.id, data)
})

export const saveThreadSettings = createServerFn({ method: 'POST' }).middleware([ownerBoundary]).validator(z.object({ id, settings: threadSettingsSchema })).handler(async ({ data }) => {
  const { user, settings } = await studioContext()
  return settings.saveThread(user.id, data.id, data.settings)
})

const inspectorRevision = z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/).optional()
export const getStoryCatalog = createServerFn({ method: 'GET' }).middleware([ownerBoundary]).validator(z.union([id, z.object({ threadId: id, revision: inspectorRevision })])).handler(async ({ data }) => {
  const { user, inspector } = await studioContext()
  return inspector.catalog({ ownerId: user.id, threadId: typeof data === 'string' ? data : data.threadId }, typeof data === 'string' ? undefined : data.revision)
})
export const getStoryHistory = createServerFn({ method: 'GET' }).middleware([ownerBoundary]).validator(z.object({
  threadId: id, commitSha: z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/), offset: z.int().nonnegative(),
})).handler(async ({ data }) => {
  const { user, inspector } = await studioContext()
  return inspector.history({ ownerId: user.id, threadId: data.threadId }, data.commitSha, data.offset)
})
export const getStoryFile = createServerFn({ method: 'GET' }).middleware([ownerBoundary]).validator(z.object({
  threadId: id, path: z.string().min(1).max(1024), revision: inspectorRevision,
})).handler(async ({ data }) => {
  const { user, inspector } = await studioContext()
  return inspector.file({ ownerId: user.id, threadId: data.threadId }, data.path, data.revision)
})
export const getStoryDiff = createServerFn({ method: 'GET' }).middleware([ownerBoundary]).validator(z.object({
  threadId: id, revision: inspectorRevision,
})).handler(async ({ data }) => {
  const { user, inspector } = await studioContext()
  return inspector.diff({ ownerId: user.id, threadId: data.threadId }, data.revision)
})
export const getStoryContext = createServerFn({ method: 'GET' }).middleware([ownerBoundary]).validator(z.object({
  threadId: id, id: z.string().min(1).max(256), revision: inspectorRevision,
})).handler(async ({ data }) => {
  const { user, inspector } = await studioContext()
  return inspector.context({ ownerId: user.id, threadId: data.threadId }, data.id, data.revision)
})
export const storyGraphInput = z.object({
  threadId: id,
  id: z.string().min(1).max(256),
  scope: z.enum(['focused', 'related']).default('focused'),
  revision: inspectorRevision,
})
export const getStoryGraph = createServerFn({ method: 'GET' }).middleware([ownerBoundary]).validator(storyGraphInput).handler(({ data }) =>
  readAuthorizedStoryGraph(data, requestSignal()))

export const getStoryCheckpoints = createServerFn({ method: 'GET' }).middleware([ownerBoundary]).validator(id).handler(async ({ data }) => {
  const { user, inspector } = await studioContext()
  return inspector.checkpoints({ ownerId: user.id, threadId: data })
})
