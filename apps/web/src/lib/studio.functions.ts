import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import { studioContext } from './studio.server'
import { ownerSettingsSchema, threadSettingsSchema } from './settings'

const id = z.string().uuid()
const title = z.string().trim().min(1).max(200)
export const storyInput = z.discriminatedUnion('sourceKind', [
  z.object({ sourceKind: z.literal('managed'), title }),
  z.object({ sourceKind: z.literal('local'), title, repoPath: z.string().min(1), storySubdir: z.string().optional() }),
])

export const getWorkspace = createServerFn({ method: 'GET' }).handler(async () => {
  const { user, store } = await studioContext()
  const stories = await store.listStories(user.id)
  const threads = (await Promise.all(stories.map(story => store.listThreads(user.id, story.id)))).flat()
  return { stories: stories.map(({ id, title, sourceKind, storySubdir }) => ({ id, title, sourceKind, storySubdir })),
    threads: threads.map(({ id, storyId, title, defaultMode }) => ({ id, storyId, title, defaultMode })) }
})

export const getMessages = createServerFn({ method: 'GET' }).validator(id).handler(async ({ data }) => {
  const { user, store } = await studioContext()
  await store.getThread(user.id, data)
  return store.listMessages(user.id, data)
})

export const createStory = createServerFn({ method: 'POST' }).validator(storyInput).handler(async ({ data }) => {
  const { user, repos } = await studioContext()
  const story = await repos.createStory(user.id, data)
  return { id: story.id }
})

export const createThread = createServerFn({ method: 'POST' }).validator(z.object({ storyId: id, title })).handler(async ({ data }) => {
  const { user, repos } = await studioContext()
  const thread = await repos.createThread(user.id, data.storyId, data.title)
  return { id: thread.id }
})

export const renameThread = createServerFn({ method: 'POST' }).validator(z.object({ id, title })).handler(async ({ data }) => {
  const { user, repos } = await studioContext()
  await repos.renameThread(user.id, data.id, data.title)
})

export const archiveThread = createServerFn({ method: 'POST' }).validator(id).handler(async ({ data }) => {
  const { user, repos } = await studioContext()
  await repos.archiveThread(user.id, data)
})

export const deleteThread = createServerFn({ method: 'POST' }).validator(id).handler(async ({ data }) => {
  const { user, repos } = await studioContext()
  await repos.deleteThread(user.id, data)
})

export const getSettings = createServerFn({ method: 'GET' }).handler(async () => {
  const { user, settings } = await studioContext()
  return settings.get(user.id)
})

export const saveSettings = createServerFn({ method: 'POST' }).validator(ownerSettingsSchema).handler(async ({ data }) => {
  const { user, settings } = await studioContext()
  return settings.save(user.id, data)
})

export const getThreadSettings = createServerFn({ method: 'GET' }).validator(id).handler(async ({ data }) => {
  const { user, settings } = await studioContext()
  return settings.getThread(user.id, data)
})

export const saveThreadSettings = createServerFn({ method: 'POST' }).validator(z.object({ id, settings: threadSettingsSchema })).handler(async ({ data }) => {
  const { user, settings } = await studioContext()
  return settings.saveThread(user.id, data.id, data.settings)
})
