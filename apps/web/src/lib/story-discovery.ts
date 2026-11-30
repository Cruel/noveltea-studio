// Metadata only: this is a handoff for verified import, not a validation result.
export type StoryImportSelection = { repositoryId: string; commit: string; branch: string; storySubdir: string }
export type StoryCandidate = { path: string; selection: StoryImportSelection | null }
export type StoryDiscovery = {
  status: 'complete' | 'incomplete' | 'denied' | 'rate-limited' | 'unavailable' | 'stale'
  commit: string | null
  branch: string | null
  candidates: StoryCandidate[]
  canContinue: boolean
}
export const gitObjectId = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/

export function unavailableDiscovery(status: StoryDiscovery['status'] = 'unavailable'): StoryDiscovery {
  return { status, commit: null, branch: null, candidates: [], canContinue: false }
}

const recordDirectories = new Set([
  'creative-direction', 'arcs', 'milestones', 'events', 'characters', 'world-entities',
  'facts', 'relationships', 'revelations', 'choice-points', 'puzzles', 'authored-content', 'narrative-positions',
])

export function safeTreePath(path: unknown): path is string {
  return typeof path === 'string' && path.length > 0 && !path.includes('\\') &&
    !/[\x00-\x1f\x7f]/.test(path) &&
    path.split('/').every(p => p && p !== '.' && p !== '..' && p.toLowerCase() !== '.git')
}
export function candidateRoot(path: unknown, mode: unknown, type: unknown): string | undefined {
  if (!safeTreePath(path) || type !== 'blob' || (mode !== '100644' && mode !== '100755')) return
  const parts = path.split('/')
  const file = parts.pop()!
  if (!file.endsWith('.md') || file.length <= 3 || !recordDirectories.has(parts.pop() ?? '')) return
  return parts.join('/')
}
export function importSelection(repositoryId: string, commit: string, branch: string, path: string): StoryImportSelection | null {
  if (!safeTreePath(path) || path.length > 1024 || path.split('/').some(p => p.startsWith('.') || /[,=]/.test(p))) return null
  return { repositoryId, commit, branch, storySubdir: path }
}

export function discoveryFailure(status: number): StoryDiscovery {
  return unavailableDiscovery(status === 429 ? 'rate-limited' : [401, 403, 404, 409].includes(status) ? 'denied' : 'unavailable')
}

export type DirectoryBrowse = {
  status: StoryDiscovery['status']
  commit: string
  path: string
  directories: string[]
  nextPage: number | null
}

export function unavailableDirectory(commit: string, path: string, status: DirectoryBrowse['status']): DirectoryBrowse {
  return { status, commit, path, directories: [], nextPage: null }
}
