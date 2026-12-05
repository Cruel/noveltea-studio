import { createMiddleware, createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import { getRequest, setResponseStatus } from '@tanstack/react-start/server'
import { NoResultError } from 'kysely'
import { authError, StudioClientError } from './session.server'
import { readAuthorizedStoryGraph, studioContext } from './studio.server'
import { gitObjectId, discoveryFailure, importSelection, type StoryDiscovery } from './story-discovery'
import { RepositoryCatalog } from './repository-catalog.server'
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
export const storyInput = z.union([
  z.strictObject({ sourceKind: z.literal('managed'), title, storySubdir: z.string().max(1024).optional() }),
  z.strictObject({ repositoryId: id, title, storySubdir: z.string().max(1024), importLocal: z.literal(true).optional(), bootstrap: z.strictObject({ consent: z.literal(true), branch: z.string().max(1024).optional(), abandonUncertain: z.boolean().optional() }).optional() }),
])

export const getWorkspace = createServerFn({ method: 'GET' }).middleware([ownerBoundary]).handler(async () => {
  const { user, store, config } = await studioContext()
  const catalog = await store.navigation.catalog(user.id, config.mode === 'local', true)
  return { authMode: config.mode, stories: catalog.stories.filter(s => !s.effectivelyArchived),
    threads: catalog.threads.filter(t => !t.effectivelyArchived),
    archivedStories: catalog.stories.filter(s => s.effectivelyArchived), archivedThreads: catalog.threads.filter(t => t.effectivelyArchived),
    repositories: await store.listRepositories(user.id, config.mode === 'local') }
})

export const listStoryCatalog = createServerFn({ method: 'GET' }).middleware([ownerBoundary]).handler(async () => {
  const { user, store, config } = await studioContext()
  return store.navigation.listStories(user.id, config.mode === 'local', true)
})

export const getDashboard = createServerFn({ method: 'GET' }).middleware([ownerBoundary]).handler(async () => {
  const { user, turns, config } = await studioContext()
  return turns.dashboard(user.id, config.mode === 'local')
})

export const getRepositoryCatalog = createServerFn({ method: 'GET' }).middleware([ownerBoundary]).handler(async () => {
  const { user, store, config } = await studioContext()
  return store.listRepositories(user.id, config.mode === 'local')
})
export const discoverRepositories = createServerFn({ method: 'GET' }).middleware([ownerBoundary]).handler(async () => {
  const { user, store, hosting, gitAuthorization, config } = await studioContext()
  const connections = await gitAuthorization?.connections.list(user.id) ?? []
  const githubApps = connections.filter(c => c.provider === 'github' && c.state === 'connected').flatMap(c => {
    const slug = c.authorizationSource === 'independent' ? process.env.GITHUB_GIT_APP_SLUG : process.env.GITHUB_APP_SLUG
    return config.mode === 'oauth' && slug && /^[a-z0-9][a-z0-9-]{0,99}$/.test(slug)
      ? [{ connectionId: c.id, label: c.displayIdentity ?? c.providerAccountId, url: 'https://github.com/apps/' + slug + '/installations/new' }] : []
  })
  return { ...await new RepositoryCatalog(store, hosting).discover(user.id, connections), githubApps }

})
export const registerRepository = createServerFn({ method: 'POST' }).middleware([ownerBoundary]).validator(z.discriminatedUnion('sourceKind', [
  z.strictObject({ sourceKind: z.literal('remote'), provider: z.enum(['github', 'gitlab']), remoteId: z.string().regex(/^\d+$/), connectionId: z.string().min(1).max(200) }),
  z.strictObject({ sourceKind: z.literal('local'), path: z.string().min(1).max(4096) }),
])).handler(async ({ data }) => {
  const { user, store, hosting, config, repos } = await studioContext()
  if (data.sourceKind === 'local') {
    if (config.mode !== 'local' || !('registerLocalRepository' in repos)) throw authError(403, 'Local repositories are disabled.')
    return repos.registerLocalRepository(user.id, data.path)
  }
  if (config.mode !== 'oauth') throw authError(403, 'Remote Git authorization is unavailable.')
  return new RepositoryCatalog(store, hosting).register(user.id, data.provider, data.remoteId, data.connectionId)
})
export const getRepositoryDetails = createServerFn({ method: 'GET' }).middleware([ownerBoundary]).validator(z.object({ repositoryId: id, expectedCommit: z.string().regex(gitObjectId).optional() })).handler(async ({ data }) => {
  const { user, store, hosting, config, gitAuthorization } = await studioContext()
  const catalog = new RepositoryCatalog(store, hosting)
  let repository = await catalog.get(user.id, data.repositoryId, config.mode === 'local')
  let warning: string | null = null
  let discovery: StoryDiscovery | null = null
  if (repository.sourceKind === 'remote' && !repository.archivedAt) {
    try {
      repository = await catalog.refresh(user.id, data.repositoryId)
      discovery = await catalog.storyDiscovery(user.id, data.repositoryId, data.expectedCommit)
    } catch (error) {
      warning = 'Unable to verify remote access. Check the bound Git connection or retry. Retained Stories remain available.'
      discovery = discoveryFailure(error instanceof Response || error instanceof StudioClientError ? error.status : 0)
    }
  }
  return { repository, warning, discovery, stories: await store.repositoryStories(user.id, data.repositoryId),
    connections: (await gitAuthorization?.connections.list(user.id) ?? []).filter(c => c.provider === repository.provider && c.state === 'connected') }
})
export const browseRepositoryDirectories = createServerFn({ method: 'GET' }).middleware([ownerBoundary])
  .validator(z.object({ repositoryId: id, commit: z.string().regex(gitObjectId), path: z.string().max(1024), page: z.number().int().min(1).max(2000) }))
  .handler(async ({ data }) => {
    const { user, store, hosting } = await studioContext()
    return new RepositoryCatalog(store, hosting).browseStories(user.id, data.repositoryId, data.commit, data.path, data.page)
  })

export const rebindRepository = createServerFn({ method: 'POST' }).middleware([ownerBoundary]).validator(z.object({ repositoryId: id, connectionId: z.string().min(1).max(200) })).handler(async ({ data }) => {
  const { user, gitAuthorization } = await studioContext()
  if (!gitAuthorization) throw authError(403, 'Git authorization unavailable.')
  await gitAuthorization.rebind(user.id, data.repositoryId, data.connectionId)
})

export const changeCatalogLifecycle = createServerFn({ method: 'POST' }).middleware([ownerBoundary])
  .validator(z.discriminatedUnion('action', [
    z.strictObject({ kind: z.enum(['repository', 'story', 'thread']), id, action: z.literal('archive') }),
    z.strictObject({ kind: z.enum(['repository', 'story', 'thread']), id, action: z.literal('restore') }),
    z.strictObject({ kind: z.enum(['repository', 'story', 'thread']), id, action: z.literal('delete'), confirmed: z.literal(true) }),
  ])).handler(async ({ data }) => {
    const { user, turns, store, config } = await studioContext()
    const repository = data.kind === 'repository' ? await store.getRepository(user.id, data.id) :
      await store.getRepository(user.id, (await store.getStory(user.id, data.kind === 'story' ? data.id : (await store.getThread(user.id, data.id)).storyId)).repositoryId)
    if (!repository || (repository.sourceKind === 'local' && config.mode !== 'local')) throw authError(404, 'Resource not found.')
    await turns.catalogLifecycle(user.id, data.kind, data.id, data.action)
  })

export const getMessages = createServerFn({ method: 'GET' }).middleware([ownerBoundary]).validator(id).handler(async ({ data }) => {
  const { user, turns } = await studioContext()
  return (await turns.inspectThread({ ownerId: user.id, threadId: data })).messages
})

export const createStory = createServerFn({ method: 'POST' }).middleware([ownerBoundary]).validator(storyInput).handler(async ({ data }) => {
  const { user, repos, store, config } = await studioContext()
  try {
    let input: import('./story-repo.server').CreateStory
    if ('sourceKind' in data) input = data
    else {
      const r = await store.getRepository(user.id, data.repositoryId)
      if (!r || r.archivedAt || (r.sourceKind === 'local' && config.mode !== 'local')) throw authError(404, 'Active Repository not found.')
      if (data.importLocal && r.sourceKind !== 'local') throw authError(400, 'Local import requires a local Repository.')
      if (r.sourceKind === 'remote' && r.connectionId && r.remoteRepoId && (r.provider === 'github' || r.provider === 'gitlab'))
        input = { sourceKind: r.provider, remoteRepoId: r.remoteRepoId, connectionId: r.connectionId, repositoryId: r.id,
          title: data.title, storySubdir: data.storySubdir, initialize: true, bootstrap: data.bootstrap }
      else if (r.sourceKind === 'managed')
        input = { sourceKind: 'managed', repositoryId: r.id, title: data.title, storySubdir: data.storySubdir }
      else if (r.sourceKind === 'local' && r.localRepoPath)
        input = { repositoryId: r.id, sourceKind: 'local', repoPath: r.localRepoPath, title: data.title, storySubdir: data.storySubdir, initialize: !data.importLocal, importLocal: data.importLocal }
      else throw authError(409, 'This Repository cannot currently create a Story. Check its connection.')
    }
    const story = await repos.createStory(user.id, input)
    return { ok: true as const, id: story.id }
  } catch (error) {
    const body = error instanceof Response ? await error.json().catch(() => null) : null
    return { ok: false as const, error: error instanceof StudioClientError ? error.message : typeof body?.error === 'string' ? body.error
      : 'Story creation failed. Verify the directory, Repository authorization and workspace storage before retrying.' }
  }
})

export const importStory = createServerFn({ method: 'POST' }).middleware([ownerBoundary])
  .validator(z.strictObject({ repositoryId: id, commit: z.string().regex(gitObjectId), branch: z.string().min(1).max(1024), storySubdir: z.string().max(1024) }))
  .handler(async ({ data }) => {
    const { user, repos, store, config } = await studioContext()
    try {
      const selection = importSelection(data.repositoryId, data.commit, data.branch, data.storySubdir)
      if (!selection) throw authError(400, 'Select a supported Story directory.')
      const r = await store.getRepository(user.id, data.repositoryId)
      if (!r || r.archivedAt || r.sourceKind !== 'remote' || config.mode !== 'oauth')
        throw authError(404, 'Active remote Repository not found.')
      const existing = (await store.repositoryStories(user.id, r.id)).find(s => s.storySubdir === data.storySubdir)
      if (existing) return { ok: true as const, id: existing.id, diagnostics: [] }
      if (!r.connectionId || !r.remoteRepoId || (r.provider !== 'github' && r.provider !== 'gitlab'))
        throw authError(409, 'Check the bound Git connection before importing.')
      const story = await repos.createStory(user.id, {
        repositoryId: r.id, sourceKind: r.provider, remoteRepoId: r.remoteRepoId, connectionId: r.connectionId,
        title: data.storySubdir.split('/').at(-1)!.slice(0, 200).trim() || 'Imported Story',
        storySubdir: data.storySubdir, importPin: { commit: data.commit, branch: data.branch },
      })
      return { ok: true as const, id: story.id, diagnostics: story.importDiagnostics ?? [] }
    } catch (error) {
      // Only the service's deliberately public errors cross this boundary.
      const body = error instanceof Response ? await error.json().catch(() => null) : null
      const message = error instanceof StudioClientError ? error.message : typeof body?.error === 'string' ? body.error
        : 'Story import could not be verified. Refresh discovery and check the Git connection or workspace storage before retrying.'
      return { ok: false as const, error: message }
    }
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
export const getStoryScenes = createServerFn({ method: 'POST' }).middleware([ownerBoundary]).validator(z.object({
  threadId: id, paths: z.array(z.string().min(1).max(1024)), revision: inspectorRevision,
})).handler(async ({ data }) => {
  const { user, inspector } = await studioContext()
  return inspector.scenes({ ownerId: user.id, threadId: data.threadId }, data.paths, data.revision)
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
