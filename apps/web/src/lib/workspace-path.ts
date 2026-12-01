import { z } from 'zod'

const id = z.string().uuid()

/** Only internal canonical Story/Thread and Repository paths may be used as OAuth return targets. */
export function workspaceReturnPath(value: unknown): string {
  if (typeof value !== 'string') return '/'
  if (value === '/stories/' || value === '/stories') return '/stories'
  if (value === '/repos/' || value === '/repos') return '/repos'
  if (value === '/repos/add') return value
  const segments = value.split('/')
  if (segments[0] === '' && segments[1] === 'repos' && segments.length === 3 && id.safeParse(segments[2]).success) return value
  if (segments[0] !== '' || segments[1] !== 'stories' || ![3, 4].includes(segments.length)) return '/'
  return segments.slice(2).every(segment => id.safeParse(segment).success) ? value : '/'
}

/** Typed router destinations preserve client navigation and cached drafts. */
export function workspaceDestination(value: unknown) {
  const path = workspaceReturnPath(value)
  if (path === '/stories') return { to: '/stories' as const }
  if (path === '/repos') return { to: '/repos' as const }
  if (path === '/repos/add') return { to: '/repos/add' as const }
  if (path.startsWith('/repos/')) return { to: '/repos/$repositoryId' as const, params: { repositoryId: path.split('/')[2]! } }
  const [, , storyId, threadId] = path.split('/')
  if (storyId && threadId) return { to: '/stories/$storyId/$threadId' as const, params: { storyId, threadId } }
  if (storyId) return { to: '/stories/$storyId' as const, params: { storyId } }
  return { to: '/' as const }
}
