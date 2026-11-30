import type { StudioStore } from '../db/studio-store'
import type { GitProvider } from './auth-config'
import type { GitConnectionView } from './git-connections'
import type { GitHosting } from './git-hosting.server'
import { unavailableDiscovery, unavailableDirectory } from './story-discovery'
import { authError, StudioClientError } from './session.server'

export class RepositoryCatalog {
  constructor(private readonly store: StudioStore, private readonly hosting: GitHosting) {}

  list(ownerId: string, allowLocal: boolean) {
    return this.store.listRepositories(ownerId, allowLocal)
  }

  async get(ownerId: string, id: string, allowLocal: boolean) {
    const row = await this.store.getRepository(ownerId, id)
    if (!row || (!allowLocal && row.sourceKind === 'local')) throw authError(404, 'Repository not found.')
    return row
  }

  async register(ownerId: string, provider: GitProvider, remoteId: string, connectionId: string) {
    const { repo, revision } = await this.hosting.select(ownerId, provider, remoteId, connectionId)
    return this.store.registerRemote(ownerId, provider, connectionId, repo, revision)
  }

  async refresh(ownerId: string, id: string) {
    const row = await this.get(ownerId, id, false)
    if (row.sourceKind !== 'remote' || row.archivedAt) return row
    if (!row.connectionId || !row.provider || !row.remoteRepoId) throw authError(409, 'Choose a Git connection for this Repository.')
    const { repo, revision } = await this.hosting.select(ownerId, row.provider as GitProvider, row.remoteRepoId, row.connectionId)
    return this.store.refreshRepository(ownerId, id, row.connectionId, row.provider as GitProvider, repo, revision)
  }

  async storyDiscovery(ownerId: string, id: string, expectedCommit?: string) {
    const row = await this.get(ownerId, id, false)
    if (row.sourceKind !== 'remote' || row.archivedAt) return null
    if (!row.connectionId || !row.provider || !row.remoteRepoId) return unavailableDiscovery('denied')
    const result = await this.hosting.discoverStories(ownerId, row.id, row.provider as GitProvider, row.remoteRepoId,
      row.connectionId, row.updatedAt, expectedCommit)
    const current = await this.store.getRepository(ownerId, id)
    if (!current || current.archivedAt || current.connectionId !== row.connectionId || current.updatedAt !== row.updatedAt) return unavailableDiscovery('stale')
    return result
  }

  async browseStories(ownerId: string, id: string, commit: string, path: string, page: number) {
    const row = await this.get(ownerId, id, false)
    if (row.archivedAt || row.sourceKind !== 'remote' || !row.connectionId || !row.provider || !row.remoteRepoId)
      return unavailableDirectory(commit, path, 'denied')
    const result = await this.hosting.browseStories(ownerId, row.provider as GitProvider, row.remoteRepoId, row.connectionId, commit, path, page)
    const current = await this.store.getRepository(ownerId, id)
    if (!current || current.archivedAt || current.connectionId !== row.connectionId || current.updatedAt !== row.updatedAt)
      return unavailableDirectory(commit, path, 'stale')
    return result
  }

  async discover(ownerId: string, connections: GitConnectionView[]) {
    const registered = new Map((await this.list(ownerId, false)).map(r => [r.provider + ':' + r.remoteRepoId, r.id]))
    const active = connections.filter(c => c.state === 'connected')
    const results = await Promise.allSettled(active.map(c => this.hosting.list(ownerId, c.provider, c.id)))
    const candidates = new Map<string, { provider: GitProvider; remoteId: string; name: string; defaultBranch: string; connections: { id: string; label: string }[]; registeredId: string | null }>()
    const warnings: { connectionId: string; label: string; message: string }[] = []
    for (const [index, result] of results.entries()) {
      const c = active[index]!
      const label = c.displayIdentity ?? c.providerAccountId
      if (result.status === 'rejected') {
        const e = result.reason
        const message = e instanceof Response && [401, 403, 409].includes(e.status) || e instanceof StudioClientError && [401, 403, 409].includes(e.status)
          ? 'Check or reauthorize this Git connection.' : 'Unable to list repositories. Retry.'
        warnings.push({ connectionId: c.id, label, message })
        continue
      }
      for (const repo of result.value) {
        const key = c.provider + ':' + repo.id
        const item = candidates.get(key) ?? { provider: c.provider, remoteId: repo.id, name: repo.fullName,
          defaultBranch: repo.defaultBranch, connections: [], registeredId: registered.get(key) ?? null }
        if (!item.connections.some(item => item.id === c.id)) item.connections.push({ id: c.id, label })
        candidates.set(key, item)
      }
    }
    return { candidates: [...candidates.values()].sort((a, b) => a.name.localeCompare(b.name)), warnings }
  }
}
