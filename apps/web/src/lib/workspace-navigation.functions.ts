import { notFound } from '@tanstack/react-router'
import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import { getRequest, setResponseStatus } from '@tanstack/react-start/server'
import { studioContext } from './studio.server'
import { ownerBoundary } from './studio.functions'

const storyId = z.string().uuid()
const target = z.object({ storyId, threadId: storyId })
const selection = target.partial({ threadId: true })

export const resolveWorkspace = createServerFn({ method: 'GET' }).middleware([ownerBoundary])
  .validator(selection).handler(async ({ data }) => {
    const { user, config, store } = await studioContext()
    const selected = await store.navigation.resolve(user.id, data.storyId, data.threadId, config.mode === 'local')
    if (!selected) { setResponseStatus(404); throw notFound() }
    return selected
  })

export const enterThread = createServerFn({ method: 'POST' }).middleware([ownerBoundary])
  .validator(target).handler(async ({ data }) => {
    const { user, config, store } = await studioContext()
    const accessedAt = new Date().toISOString()
    if (!await store.navigation.recordAccess(user.id, data.storyId, data.threadId, config.mode === 'local', accessedAt, getRequest().signal)) { setResponseStatus(404); throw notFound() }
    return accessedAt
  })
