import { createHash } from 'node:crypto'
import { advanceGithub, advanceGitlab, browseGithub, browseGitlab, type DirectoryPage, newTreeScan, pinGithub, pinGitlab, type PinnedTree, type TreeScan } from './story-discovery.server'
import { importSelection, unavailableDiscovery, unavailableDirectory, safeTreePath, type StoryDiscovery, type DirectoryBrowse } from './story-discovery'
import type { DraftReview } from './publication'
import { readGitHostOptions, type AuthConfig, type GitProvider, type GitHostOptions } from './auth-config'
import type { StudioStore } from '../db/studio-store'
import type { GitConnectionService } from './git-connections.server'
import { authError, StudioClientError } from './session.server'

export type RemoteRepository = { id: string; fullName: string; defaultBranch: string }
export interface GitHostingProvider {
  kind: GitProvider
  listRepositories(token: string): Promise<RemoteRepository[]>
  getRepository(token: string, id: string): Promise<RemoteRepository | null>
  pinStoryTree(token: string, repo: RemoteRepository): Promise<PinnedTree>
  scanStoryTree(token: string, repo: RemoteRepository, pin: PinnedTree, scan: TreeScan): Promise<void>
  browseStoryTree(token: string, repo: RemoteRepository, pin: PinnedTree, path: string, page: number): Promise<DirectoryPage>
  cloneURL(repository: RemoteRepository): string
  findDraftReview(token: string, repo: RemoteRepository, branch: string, targetBranch: string, number?: number): Promise<DraftReview | null>
  createDraftReview(token: string, repo: RemoteRepository, branch: string, targetBranch: string, title: string): Promise<DraftReview>
}
type HostOptions = GitHostOptions & { reviewURL?: string }
export class GitHostAuthorizationError extends Response {
  constructor(kind: GitProvider) {
    super(JSON.stringify({ error: 'Reauthorize your ' + (kind === 'github' ? 'GitHub' : 'GitLab') + ' Git connection.' }),
      { status: 409, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } })
  }
}
function reconnect(kind: GitProvider) { return new GitHostAuthorizationError(kind) }
type GitHubRepo = { id: number; full_name: string; default_branch: string | null; archived?: boolean; permissions?: { push?: boolean } }
type Installation = { id: number; suspended_at?: string; permissions?: { contents?: string; pull_requests?: string } }
type GitLabRepo = { id: number; path_with_namespace: string; default_branch: string | null; archived?: boolean; empty_repo?: boolean;
  permissions?: { project_access?: { access_level?: number } | null; group_access?: { access_level?: number } | null } }
function repository(id: number, fullName: string, defaultBranch: string | null): RemoteRepository | undefined {
  if (!Number.isSafeInteger(id) || id <= 0 || typeof fullName !== 'string' ||
      !fullName.split('/').every(p => /^[A-Za-z0-9_.-]+$/.test(p) && p !== '.' && p !== '..') ||
      !fullName.includes('/') || (defaultBranch !== null && (typeof defaultBranch !== 'string' || defaultBranch.startsWith('-') || /[\x00-\x20\x7f~^:?*\[\\]/.test(defaultBranch) || defaultBranch.includes('..') || defaultBranch.includes('@{') || defaultBranch.split('/').some(p => !p || p.startsWith('.') || p.endsWith('.lock'))))) return
  return { id: String(id), fullName, defaultBranch: defaultBranch ?? '' }
}
async function request<T>(kind: GitProvider, base: string, token: string, path: string, body?: object): Promise<{ body: T; next: string | null }> {
  try {
    const response = await fetch(base + path, {
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
      headers: { ...(body && { 'Content-Type': 'application/json' }), Authorization: 'Bearer ' + token, Accept: 'application/json', 'User-Agent': 'NovelTea-Studio',
        ...(kind === 'github' ? { 'X-GitHub-Api-Version': '2022-11-28' } : {}) },
      redirect: 'error', signal: AbortSignal.timeout(15000),
    })
    if (response.status === 401) throw reconnect(kind)
    if (response.status === 429 || (response.status === 403 && (response.headers.get('x-ratelimit-remaining') === '0' || response.headers.has('retry-after')))) throw authError(429, 'Git host rate limit reached. Retry later.')
    if (response.status === 403) throw authError(403, 'Repository access denied. Check account permissions.')
    if (response.status === 404 && path.match(/\/(pulls|merge_requests)\/\d+$/)) throw authError(409, 'Linked Draft review no longer exists.')
    if (response.status === 404 && /^\/(repositories|projects)\/\d+$/.test(path)) throw authError(404, 'Repository is not accessible.')
    if (!response.ok) throw authError(502, 'Git host request failed. Retry to reconcile any pending Publication.')
    return { body: await response.json() as T, next: response.headers.get('x-next-page') }
  } catch (error) {
    if (error instanceof Response) throw error
    throw authError(502, 'Git host request failed. Retry to reconcile any pending Publication.')
  }
}
function cloneURL(base: string, repo: RemoteRepository) {
  return base + '/' + repo.fullName.split('/').map(encodeURIComponent).join('/') + '.git'
}
type GitHubReview = { number: number; html_url: string; state: string; draft: boolean;
  head: { ref: string; sha: string; repo: { id: number } | null }; base: { ref: string; repo: { id: number } | null } }
type GitLabReview = { iid: number; web_url: string; state: string; draft: boolean; work_in_progress?: boolean;
  source_branch: string; target_branch: string; source_project_id: number; target_project_id: number; sha: string }

function reviewIdentity(repo: RemoteRepository, branch: string, targetBranch: string, source: unknown, target: unknown, head: unknown, base: unknown) {
  if (String(source) !== repo.id || String(target) !== repo.id || head !== branch || base !== targetBranch)
    throw authError(409, 'Draft review source or target changed; reconcile it on the Git host.')
}
function reviewView(kind: GitProvider, repo: RemoteRepository, number: number, url: string, headSha: string, open: boolean, draft: boolean, reviewURL?: string): DraftReview {
  const expected = kind === 'github' ? (reviewURL ?? 'https://github.com') + '/' + repo.fullName + '/pull/' + number :
    (reviewURL ?? 'https://gitlab.com') + '/' + repo.fullName + '/-/merge_requests/' + number
  if (!Number.isSafeInteger(number) || number < 1 || url !== expected || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(headSha))
    throw authError(409, 'Git host returned an unverifiable Draft review.')
  return { number, url, headSha, open, draft }
}
function githubReview(repo: RemoteRepository, branch: string, targetBranch: string, raw: GitHubReview, reviewURL?: string) {
  reviewIdentity(repo, branch, targetBranch, raw.head?.repo?.id, raw.base?.repo?.id, raw.head?.ref, raw.base?.ref)
  return reviewView('github', repo, raw.number, raw.html_url, raw.head.sha, raw.state === 'open', raw.draft === true, reviewURL)
}
function gitlabReview(repo: RemoteRepository, branch: string, targetBranch: string, raw: GitLabReview, reviewURL?: string) {
  reviewIdentity(repo, branch, targetBranch, raw.source_project_id, raw.target_project_id, raw.source_branch, raw.target_branch)
  return reviewView('gitlab', repo, raw.iid, raw.web_url, raw.sha, raw.state === 'opened', raw.draft === true || raw.work_in_progress === true, reviewURL)
}
function uniqueReview<T>(reviews: T[]) {
  if (reviews.length > 1) throw authError(409, 'Multiple reviews exist for the Publication branch; reconcile them on the Git host.')
  return reviews[0]
}

export class GitHubHostingProvider implements GitHostingProvider {
  readonly kind = 'github'
  constructor(private readonly options: HostOptions = {}) {}
  cloneURL(repo: RemoteRepository) { return cloneURL(this.options.gitURL ?? 'https://github.com', repo) }
  private get api() { return this.options.apiURL ?? 'https://api.github.com' }
  private storyPath(repo: RemoteRepository) { return '/repos/' + repo.fullName.split('/').map(encodeURIComponent).join('/') }
  pinStoryTree(token: string, repo: RemoteRepository) {
    return pinGithub(path => request(this.kind, this.api, token, path), this.storyPath(repo), repo.defaultBranch)
  }
  scanStoryTree(token: string, repo: RemoteRepository, pin: PinnedTree, scan: TreeScan) {
    return advanceGithub(path => request(this.kind, this.api, token, path), this.storyPath(repo), scan)
  }
  browseStoryTree(token: string, repo: RemoteRepository, pin: PinnedTree, path: string, page: number) {
    return browseGithub(requestPath => request(this.kind, this.api, token, requestPath), this.storyPath(repo), pin, path)
  }
  private reviewPath(repo: RemoteRepository) { return '/repos/' + repo.fullName.split('/').map(encodeURIComponent).join('/') + '/pulls' }
  async findDraftReview(token: string, repo: RemoteRepository, branch: string, targetBranch: string, number?: number) {
    const path = this.reviewPath(repo)
    if (number !== undefined) {
      const { body } = await request<GitHubReview>(this.kind, this.api, token, path + '/' + number)
      if (body.number !== number) throw authError(409, 'Linked Draft review identity changed.')
      return githubReview(repo, branch, targetBranch, body, this.options.reviewURL)
    }
    const query = new URLSearchParams({ state: 'all', head: repo.fullName.split('/')[0] + ':' + branch, per_page: '100' })
    const { body } = await request<GitHubReview[]>(this.kind, this.api, token, path + '?' + query)
    // A full page is ambiguous, so never create another review in that case.
    if (body.length >= 100) throw authError(409, 'Too many reviews to reconcile safely.')
    const raw = uniqueReview(body.filter(r => String(r.head?.repo?.id) === repo.id && r.head.ref === branch))
    return raw ? githubReview(repo, branch, targetBranch, raw, this.options.reviewURL) : null
  }
  async createDraftReview(token: string, repo: RemoteRepository, branch: string, targetBranch: string, title: string) {
    const { body } = await request<GitHubReview>(this.kind, this.api, token, this.reviewPath(repo), {
      title, head: branch, base: targetBranch, draft: true, body: 'Verified NovelTea Studio Story revision. Draft for author review.',
    })
    return githubReview(repo, branch, targetBranch, body, this.options.reviewURL)
  }
  async getRepository(token: string, id: string) {
    if (!/^\d+$/.test(id)) return null
    try {
      const { body: raw } = await request<GitHubRepo>(this.kind, this.api, token, '/repositories/' + id)
      const repo = repository(raw.id, raw.full_name, raw.default_branch)
      return repo && repo.id === id && raw.permissions?.push && !raw.archived ? repo : null
    } catch (error) {
      if (error instanceof Response && error.status === 404) return null
      throw error
    }
  }
  async listRepositories(token: string) {
    const api = this.options.apiURL ?? 'https://api.github.com'
    const get = <T>(path: string) => request<T>(this.kind, api, token, path)
    const all = new Map<string, RemoteRepository>()
    for (let page = 1; page <= 100; page++) {
      const { body } = await get<{ installations: Installation[]; total_count: number }>('/user/installations?per_page=100&page=' + page)
      if (!Array.isArray(body.installations) || !Number.isSafeInteger(body.total_count) || body.total_count < 0 ||
          (page * 100 < body.total_count && !body.installations.length))
        throw authError(502, 'GitHub returned an incomplete installation listing.')
      for (const installation of body.installations) {
        if (installation.suspended_at || installation.permissions?.contents !== 'write' || installation.permissions?.pull_requests !== 'write' || !Number.isSafeInteger(installation.id)) continue
        for (let p = 1; p <= 100; p++) {
          const { body: repos } = await get<{ repositories: GitHubRepo[]; total_count: number }>('/user/installations/' + installation.id + '/repositories?per_page=100&page=' + p)
          if (!Array.isArray(repos.repositories) || !Number.isSafeInteger(repos.total_count) || repos.total_count < 0 ||
              (p * 100 < repos.total_count && !repos.repositories.length))
            throw authError(502, 'GitHub returned an incomplete repository listing.')
          for (const raw of repos.repositories) {
            const repo = repository(raw.id, raw.full_name, raw.default_branch)
            if (repo && raw.permissions?.push && !raw.archived) all.set(repo.id, repo)
          }
          if (p * 100 >= repos.total_count) break
          if (p === 100) throw authError(503, 'Repository listing exceeds safe pagination limit.')
        }
      }
      if (page * 100 >= body.total_count) return [...all.values()]
    }
    throw authError(503, 'Installation listing exceeds safe pagination limit.')
  }
}
export class GitLabHostingProvider implements GitHostingProvider {
  readonly kind = 'gitlab'
  constructor(private readonly options: HostOptions = {}) {}
  cloneURL(repo: RemoteRepository) { return cloneURL(this.options.gitURL ?? 'https://gitlab.com', repo) }
  private get api() { return this.options.apiURL ?? 'https://gitlab.com/api/v4' }
  private storyPath(repo: RemoteRepository) { return '/projects/' + encodeURIComponent(repo.id) }
  pinStoryTree(token: string, repo: RemoteRepository) {
    return pinGitlab(path => request(this.kind, this.api, token, path), this.storyPath(repo), repo.defaultBranch)
  }
  scanStoryTree(token: string, repo: RemoteRepository, pin: PinnedTree, scan: TreeScan) {
    return advanceGitlab(path => request(this.kind, this.api, token, path), this.storyPath(repo), pin.commit, scan)
  }
  browseStoryTree(token: string, repo: RemoteRepository, pin: PinnedTree, path: string, page: number) {
    return browseGitlab(requestPath => request(this.kind, this.api, token, requestPath), this.storyPath(repo), pin, path, page)
  }
  private reviewPath(repo: RemoteRepository) { return '/projects/' + encodeURIComponent(repo.id) + '/merge_requests' }
  async findDraftReview(token: string, repo: RemoteRepository, branch: string, targetBranch: string, number?: number) {
    const path = this.reviewPath(repo)
    if (number !== undefined) {
      const { body } = await request<GitLabReview>(this.kind, this.api, token, path + '/' + number)
      if (body.iid !== number) throw authError(409, 'Linked Draft review identity changed.')
      return gitlabReview(repo, branch, targetBranch, body, this.options.reviewURL)
    }
    const query = new URLSearchParams({ state: 'all', scope: 'all', source_branch: branch, per_page: '100' })
    const { body, next } = await request<GitLabReview[]>(this.kind, this.api, token, path + '?' + query)
    if (next || body.length >= 100) throw authError(409, 'Too many reviews to reconcile safely.')
    const raw = uniqueReview(body.filter(r => String(r.source_project_id) === repo.id && r.source_branch === branch))
    return raw ? gitlabReview(repo, branch, targetBranch, raw, this.options.reviewURL) : null
  }
  async createDraftReview(token: string, repo: RemoteRepository, branch: string, targetBranch: string, title: string) {
    const { body } = await request<GitLabReview>(this.kind, this.api, token, this.reviewPath(repo), {
      title: 'Draft: ' + title, source_branch: branch, target_branch: targetBranch, remove_source_branch: false,
      description: 'Verified NovelTea Studio Story revision. Draft for author review.',
    })
    return gitlabReview(repo, branch, targetBranch, body, this.options.reviewURL)
  }
  async getRepository(token: string, id: string) {
    if (!/^\d+$/.test(id)) return null
    try {
      const { body: raw } = await request<GitLabRepo>(this.kind, this.api, token, '/projects/' + id)
      const accessLevel = Math.max(raw.permissions?.project_access?.access_level ?? 0, raw.permissions?.group_access?.access_level ?? 0)
      const hasWrite = accessLevel >= 30
      const repo = repository(raw.id, raw.path_with_namespace, raw.default_branch)
      return repo && repo.id === id && hasWrite && !raw.archived ? repo : null
    } catch (error) {
      if (error instanceof Response && error.status === 404) return null
      throw error
    }
  }
  async listRepositories(token: string) {
    const all = new Map<string, RemoteRepository>()
    for (let page = 1; page <= 100; page++) {
      const { body, next } = await request<GitLabRepo[]>(this.kind, this.options.apiURL ?? 'https://gitlab.com/api/v4', token,
        '/projects?membership=true&min_access_level=30&simple=false&per_page=100&order_by=id&sort=asc&page=' + page)
      if (!Array.isArray(body) || (next && (next !== String(page + 1) || !body.length)))
        throw authError(502, 'GitLab returned an invalid repository page.')
      for (const raw of body) {
        const repo = repository(raw.id, raw.path_with_namespace, raw.default_branch)
        if (repo && !raw.archived && (!raw.permissions || Math.max(raw.permissions.project_access?.access_level ?? 0, raw.permissions.group_access?.access_level ?? 0) >= 30)) all.set(repo.id, repo)
      }
      if (!next && body.length < 100) return [...all.values()]
    }
    throw authError(503, 'Repository listing exceeds safe pagination limit.')
  }
}
export class GitHosting {
  constructor(private readonly providers: Partial<Record<GitProvider, GitHostingProvider>>,
    private readonly tokenFor: (ownerId: string, kind: GitProvider, connectionId?: string) => Promise<string>,
    private readonly connections?: GitConnectionService,
    private readonly store?: StudioStore) {}
  get kinds() { return Object.keys(this.providers) as GitProvider[] }
  private async accessResolved(ownerId: string, kind: GitProvider, connectionId?: string) {
    const provider = this.providers[kind]
    if (!provider) throw authError(403, 'Git host is not enabled.')
    if (!this.connections) return { provider, token: await this.tokenFor(ownerId, kind, connectionId), revision: undefined, connectionId }
    const connection = await this.store!.gitConnection(ownerId, kind, connectionId)
    if (!connection) throw authError(409, 'Select an authorized Git connection.')
    const access = await this.connections.access(ownerId, connection.id)
    return { provider, token: access.token, revision: access.revision, connectionId: connection.id }
  }
  async access(ownerId: string, kind: GitProvider, connectionId?: string) {
    const { provider, token } = await this.accessResolved(ownerId, kind, connectionId)
    return { provider, token }
  }
  private async verified<T>(ownerId: string, access: Awaited<ReturnType<GitHosting['accessResolved']>>, run: () => Promise<T>) {
    try {
      const result = await run()
      if (this.connections && access.connectionId && access.revision !== undefined) {
        const current = await this.connections.intent(ownerId, access.connectionId)
        if (current.state !== 'connected' || current.revision !== access.revision)
          throw authError(409, 'Git connection changed. Retry the operation.')
      }
      return result
    } catch (error) {
      if (error instanceof GitHostAuthorizationError && this.connections && access.connectionId && access.revision !== undefined)
        await this.connections.markReauthorize(ownerId, access.connectionId, access.revision)
      throw error
    }
  }
  // Bounded in-memory metadata cache per web hosting service; no credentials.
  private readonly storyScans = new Map<string, { key: string; scan: TreeScan; running?: Promise<void> }>()
  async discoverStories(ownerId: string, repositoryId: string, kind: GitProvider, remoteId: string,
    connectionId: string, bindingVersion: string, expectedCommit?: string): Promise<StoryDiscovery> {
    const scope = JSON.stringify([ownerId, repositoryId])
    try {
      const access = await this.accessResolved(ownerId, kind, connectionId)
      return await this.verified(ownerId, access, async () => {
        const repo = await access.provider.getRepository(access.token, remoteId)
        if (!repo || repo.id !== remoteId) throw authError(404, 'Repository is not accessible.')
        if (!repo.defaultBranch) return unavailableDiscovery()
        const pin = await access.provider.pinStoryTree(access.token, repo)
        if (expectedCommit && expectedCommit !== pin.commit) return unavailableDiscovery('stale')
        const key = JSON.stringify([kind, remoteId, repo.fullName, repo.defaultBranch, pin.commit, pin.root,
          connectionId, bindingVersion, access.revision, createHash('sha256').update(access.token).digest('hex')])
        let entry = this.storyScans.get(scope)
        if (!entry || entry.key !== key) {
          entry = { key, scan: newTreeScan(pin.root) }
          this.storyScans.set(scope, entry)
          if (this.storyScans.size > 16) this.storyScans.delete(this.storyScans.keys().next().value!)
        }
        let failure: StoryDiscovery['status'] | undefined
        if (!entry.scan.complete && !entry.scan.blocked) {
          entry.running ??= access.provider.scanStoryTree(access.token, repo, pin, entry.scan).finally(() => { delete entry.running })
          try { await entry.running }
          catch (error) {
            const status = error instanceof Response || error instanceof StudioClientError ? error.status : 0
            if ([401, 403, 404, 409].includes(status)) throw error
            failure = status === 429 ? 'rate-limited' : 'incomplete'
            // Keep the verified revision available for manual browsing, even
            // when recursive metadata is malformed. Discard the failed scan.
            if (status !== 429 && this.storyScans.get(scope) === entry) this.storyScans.delete(scope)
          }
        }
        return { status: failure ?? (entry.scan.complete ? 'complete' : 'incomplete'), commit: pin.commit, branch: repo.defaultBranch,
          candidates: [...entry.scan.roots].sort().map(path => ({ path, selection: importSelection(repositoryId, pin.commit, repo.defaultBranch, path) })),
          canContinue: (!failure || failure === 'rate-limited') && !entry.scan.complete && !entry.scan.blocked }
      })
    } catch (error) {
      const status = error instanceof Response || error instanceof StudioClientError ? error.status : 0
      if ([401, 403, 404, 409].includes(status)) {
        this.storyScans.delete(scope)
        return unavailableDiscovery('denied')
      }
      if (status === 429) return unavailableDiscovery('rate-limited')
      this.storyScans.delete(scope)
      return unavailableDiscovery('incomplete')
    }
  }
  async browseStories(ownerId: string, kind: GitProvider, remoteId: string, connectionId: string,
    commit: string, path: string, page: number): Promise<DirectoryBrowse> {
    if ((path !== '' && (!safeTreePath(path) || path.length > 1024)) || !Number.isSafeInteger(page) || page < 1 || page > 2000)
      throw authError(400, 'Invalid directory selection.')
    try {
      const access = await this.accessResolved(ownerId, kind, connectionId)
      return await this.verified(ownerId, access, async () => {
        const repo = await access.provider.getRepository(access.token, remoteId)
        if (!repo || repo.id !== remoteId) throw authError(404, 'Repository is not accessible.')
        if (!repo.defaultBranch) return unavailableDirectory(commit, path, 'unavailable')
        const pin = await access.provider.pinStoryTree(access.token, repo)
        if (pin.commit !== commit) return unavailableDirectory(commit, path, 'stale')
        const result = await access.provider.browseStoryTree(access.token, repo, pin, path, page)
        return { status: result.complete ? 'complete' : 'incomplete', commit, path,
          directories: result.directories, nextPage: result.nextPage }
      })
    } catch (error) {
      const status = error instanceof Response || error instanceof StudioClientError ? error.status : 0
      return unavailableDirectory(commit, path, [401, 403, 404, 409].includes(status) ? 'denied' : status === 429 ? 'rate-limited' : 'incomplete')
    }
  }
  async list(ownerId: string, kind: GitProvider, connectionId?: string) {
    const access = await this.accessResolved(ownerId, kind, connectionId)
    return this.verified(ownerId, access, () => access.provider.listRepositories(access.token))
  }
  async select(ownerId: string, kind: GitProvider, id: string, connectionId?: string) {
    const access = await this.accessResolved(ownerId, kind, connectionId)
    const repo = await this.verified(ownerId, access, () => access.provider.getRepository(access.token, id))
    if (!repo || repo.id !== id) throw authError(404, 'Repository is not accessible.')
    return { repo, provider: access.provider, token: access.token, revision: access.revision }
  }
}
export function createGitHosting(config: AuthConfig, store: StudioStore, connections?: GitConnectionService) {
  if (config.mode === 'oauth' && !connections) throw new Error('Git authorization service required in OAuth mode')
  return new GitHosting(config.mode === 'oauth' ? {
    github: configuredGitProvider('github', config.gitHosts?.github ?? {}),
    gitlab: configuredGitProvider('gitlab', config.gitHosts?.gitlab ?? {}),
  } : {}, async (_ownerId, kind) => { throw reconnect(kind) }, connections, store)
}

/** Per-call credential envelope. Never stored in the application database or Git configuration. */
export type RemoteAccess = { ownerId: string; connectionId: string; kind: GitProvider; repo: RemoteRepository; cloneURL: string; token: string }
export async function resolveRemoteAccess(hosting: GitHosting, store: StudioStore, ownerId: string, kind: GitProvider, id: string, binding?: string | null, importPin?: { commit: string; branch: string }): Promise<RemoteAccess> {
  if (binding === null) throw reconnect(kind)
  const registered = await store.findRepository(ownerId, { sourceKind: kind, remoteRepoId: id })
  if (registered && (!registered.connectionId || (binding !== undefined && registered.connectionId !== binding))) throw reconnect(kind)
  const connection = await store.gitConnection(ownerId, kind, registered?.connectionId ?? binding)
  if (!connection) throw reconnect(kind)
  const { repo, provider, token, revision } = await hosting.select(ownerId, kind, id, connection.id)
  if (importPin && (repo.defaultBranch !== importPin.branch || !repo.defaultBranch || (await provider.pinStoryTree(token, repo)).commit !== importPin.commit))
    throw authError(409, 'Default-branch revision changed. Refresh Story discovery and select again.')
  if (registered) await store.refreshRepository(ownerId, registered.id, connection.id, kind, repo, revision)
  return { ownerId, connectionId: connection.id, kind, repo, cloneURL: provider.cloneURL(repo), token }
}
export async function assertRemoteAccess(access: RemoteAccess, store: StudioStore, ownerId: string, kind: GitProvider, id: string, binding?: string | null) {
  if (access.ownerId !== ownerId || access.kind !== kind || access.repo.id !== id || !access.token ||
      binding === null || (binding !== undefined && access.connectionId !== binding) ||
      !await store.gitConnection(ownerId, kind, access.connectionId)) throw authError(403, 'Repository access mismatch.')
  const registered = await store.findRepository(ownerId, { sourceKind: kind, remoteRepoId: id })
  if (registered && (registered.archivedAt || registered.connectionId !== access.connectionId ||
    registered.remoteFullName !== access.repo.fullName || registered.defaultBranch !== (access.repo.defaultBranch || null)))
    throw authError(409, 'Repository metadata or Git binding changed. Refresh and retry.')
  return access
}

function configuredGitProvider(kind: GitProvider, options: GitHostOptions): GitHostingProvider {
  const configured = { ...options, reviewURL: options.gitURL }
  return kind === 'github' ? new GitHubHostingProvider(configured) : new GitLabHostingProvider(configured)
}

export const defaultGitProvider = (kind: GitProvider): GitHostingProvider =>
  configuredGitProvider(kind, readGitHostOptions()[kind])
