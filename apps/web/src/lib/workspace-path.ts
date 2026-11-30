import { z } from 'zod'

const id = z.string().uuid()

/** Only internal canonical Story/Thread paths may be used as OAuth return targets. */
export function workspaceReturnPath(value: unknown): string {
  if (typeof value !== 'string') return '/'
  const segments = value.split('/')
  if (segments[0] !== '' || segments[1] !== 'stories' || ![3, 4].includes(segments.length)) return '/'
  return segments.slice(2).every(segment => id.safeParse(segment).success) ? value : '/'
}

/** Typed router destinations preserve client navigation and cached drafts. */
export function workspaceDestination(value: unknown) {
  const path = workspaceReturnPath(value)
  const [, , storyId, threadId] = path.split('/')
  if (storyId && threadId) return { to: '/stories/$storyId/$threadId' as const, params: { storyId, threadId } }
  if (storyId) return { to: '/stories/$storyId' as const, params: { storyId } }
  return { to: '/' as const }
}
