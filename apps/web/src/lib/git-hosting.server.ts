import type { DraftReview } from './publication'
import { readGitHostOptions, type AuthConfig, type GitProvider, type GitHostOptions } from './auth-config'
import type { StudioStore } from '../db/studio-store'
import type { StudioAuth } from './auth.server'
import { authError } from './session.server'

export type RemoteRepository = { id: string; fullName: string; defaultBranch: string }
export interface GitHostingProvider {
  kind: GitProvider
  listRepositories(token: string): Promise<RemoteRepository[]>
  getRepository(token: string, id: string): Promise<RemoteRepository | null>
  cloneURL(repository: RemoteRepository): string
  findDraftReview(token: string, repo: RemoteRepository, branch: string, number?: number): Promise<DraftReview | null>
  createDraftReview(token: string, repo: RemoteRepository, branch: string, title: string): Promise<DraftReview>
}
type HostOptions = GitHostOptions & { reviewURL?: string }
function reconnect(kind: GitProvider) {
  return authError(409, 'Reconnect your ' + (kind === 'github' ? 'GitHub' : 'GitLab') + ' account.')
}
export async function repositoryToken(auth: StudioAuth, store: Pick<StudioStore, 'gitAccountId'>, ownerId: string, kind: GitProvider) {
  try {
    const accountId = await store.gitAccountId(ownerId, kind)
    if (!accountId) throw reconnect(kind)
    const result = await auth.api.getAccessToken({ body: { userId: ownerId, accountId } })
    if (!result.accessToken || (result.accessTokenExpiresAt && new Date(result.accessTokenExpiresAt).getTime() <= Date.now())) throw reconnect(kind)
    return result.accessToken
  } catch { throw reconnect(kind) }
}
type GitHubRepo = { id: number; full_name: string; default_branch: string; archived?: boolean; permissions?: { push?: boolean } }
type Installation = { id: number; suspended_at?: string; permissions?: { contents?: string; pull_requests?: string } }
type GitLabRepo = { id: number; path_with_namespace: string; default_branch: string; archived?: boolean; empty_repo?: boolean;
  permissions?: { project_access?: { access_level?: number } | null; group_access?: { access_level?: number } | null } }
function repository(id: number, fullName: string, defaultBranch: string): RemoteRepository | undefined {
  if (!Number.isSafeInteger(id) || id <= 0 || typeof fullName !== 'string' ||
      !fullName.split('/').every(p => /^[A-Za-z0-9_.-]+$/.test(p) && p !== '.' && p !== '..') ||
      !fullName.includes('/') || typeof defaultBranch !== 'string' || !defaultBranch || defaultBranch.startsWith('-')) return
  return { id: String(id), fullName, defaultBranch }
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

function reviewIdentity(repo: RemoteRepository, branch: string, source: unknown, target: unknown, head: unknown, base: unknown) {
  if (String(source) !== repo.id || String(target) !== repo.id || head !== branch || base !== repo.defaultBranch)
    throw authError(409, 'Draft review source or target changed; reconcile it on the Git host.')
}
function reviewView(kind: GitProvider, repo: RemoteRepository, number: number, url: string, headSha: string, open: boolean, draft: boolean, reviewURL?: string): DraftReview {
  const expected = kind === 'github' ? (reviewURL ?? 'https://github.com') + '/' + repo.fullName + '/pull/' + number :
    (reviewURL ?? 'https://gitlab.com') + '/' + repo.fullName + '/-/merge_requests/' + number
  if (!Number.isSafeInteger(number) || number < 1 || url !== expected || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(headSha))
    throw authError(409, 'Git host returned an unverifiable Draft review.')
  return { number, url, headSha, open, draft }
}
function githubReview(repo: RemoteRepository, branch: string, raw: GitHubReview, reviewURL?: string) {
  reviewIdentity(repo, branch, raw.head?.repo?.id, raw.base?.repo?.id, raw.head?.ref, raw.base?.ref)
  return reviewView('github', repo, raw.number, raw.html_url, raw.head.sha, raw.state === 'open', raw.draft === true, reviewURL)
}
function gitlabReview(repo: RemoteRepository, branch: string, raw: GitLabReview, reviewURL?: string) {
  reviewIdentity(repo, branch, raw.source_project_id, raw.target_project_id, raw.source_branch, raw.target_branch)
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
  private reviewPath(repo: RemoteRepository) { return '/repos/' + repo.fullName.split('/').map(encodeURIComponent).join('/') + '/pulls' }
  async findDraftReview(token: string, repo: RemoteRepository, branch: string, number?: number) {
    const path = this.reviewPath(repo)
    if (number !== undefined) {
      const { body } = await request<GitHubReview>(this.kind, this.api, token, path + '/' + number)
      if (body.number !== number) throw authError(409, 'Linked Draft review identity changed.')
      return githubReview(repo, branch, body, this.options.reviewURL)
    }
    const query = new URLSearchParams({ state: 'all', head: repo.fullName.split('/')[0] + ':' + branch, per_page: '100' })
    const { body } = await request<GitHubReview[]>(this.kind, this.api, token, path + '?' + query)
    // A full page is ambiguous, so never create another review in that case.
    if (body.length >= 100) throw authError(409, 'Too many reviews to reconcile safely.')
    const raw = uniqueReview(body.filter(r => String(r.head?.repo?.id) === repo.id && r.head.ref === branch))
    return raw ? githubReview(repo, branch, raw, this.options.reviewURL) : null
  }
  async createDraftReview(token: string, repo: RemoteRepository, branch: string, title: string) {
    const { body } = await request<GitHubReview>(this.kind, this.api, token, this.reviewPath(repo), {
      title, head: branch, base: repo.defaultBranch, draft: true, body: 'Verified NovelTea Studio Story revision. Draft for author review.',
    })
    return githubReview(repo, branch, body, this.options.reviewURL)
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
      for (const installation of body.installations) {
        if (installation.suspended_at || installation.permissions?.contents !== 'write' || installation.permissions?.pull_requests !== 'write' || !Number.isSafeInteger(installation.id)) continue
        for (let p = 1; p <= 100; p++) {
          const { body: repos } = await get<{ repositories: GitHubRepo[]; total_count: number }>('/user/installations/' + installation.id + '/repositories?per_page=100&page=' + p)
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
  private reviewPath(repo: RemoteRepository) { return '/projects/' + encodeURIComponent(repo.id) + '/merge_requests' }
  async findDraftReview(token: string, repo: RemoteRepository, branch: string, number?: number) {
    const path = this.reviewPath(repo)
    if (number !== undefined) {
      const { body } = await request<GitLabReview>(this.kind, this.api, token, path + '/' + number)
      if (body.iid !== number) throw authError(409, 'Linked Draft review identity changed.')
      return gitlabReview(repo, branch, body, this.options.reviewURL)
    }
    const query = new URLSearchParams({ state: 'all', scope: 'all', source_branch: branch, per_page: '100' })
    const { body, next } = await request<GitLabReview[]>(this.kind, this.api, token, path + '?' + query)
    if (next || body.length >= 100) throw authError(409, 'Too many reviews to reconcile safely.')
    const raw = uniqueReview(body.filter(r => String(r.source_project_id) === repo.id && r.source_branch === branch))
    return raw ? gitlabReview(repo, branch, raw, this.options.reviewURL) : null
  }
  async createDraftReview(token: string, repo: RemoteRepository, branch: string, title: string) {
    const { body } = await request<GitLabReview>(this.kind, this.api, token, this.reviewPath(repo), {
      title: 'Draft: ' + title, source_branch: branch, target_branch: repo.defaultBranch, remove_source_branch: false,
      description: 'Verified NovelTea Studio Story revision. Draft for author review.',
    })
    return gitlabReview(repo, branch, body, this.options.reviewURL)
  }
  async getRepository(token: string, id: string) {
    if (!/^\d+$/.test(id)) return null
    try {
      const { body: raw } = await request<GitLabRepo>(this.kind, this.api, token, '/projects/' + id)
      const accessLevel = Math.max(raw.permissions?.project_access?.access_level ?? 0, raw.permissions?.group_access?.access_level ?? 0)
      const hasWrite = raw.permissions ? accessLevel >= 30 : true
      const repo = repository(raw.id, raw.path_with_namespace, raw.default_branch)
      return repo && repo.id === id && hasWrite && !raw.archived && !raw.empty_repo ? repo : null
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
      for (const raw of body) {
        const repo = repository(raw.id, raw.path_with_namespace, raw.default_branch)
        if (repo && !raw.archived && !raw.empty_repo) all.set(repo.id, repo)
      }
      if (!next && body.length < 100) return [...all.values()]
    }
    throw authError(503, 'Repository listing exceeds safe pagination limit.')
  }
}
export class GitHosting {
  private readonly tokenRequests = new Map<string, Promise<string>>()
  constructor(private readonly providers: Partial<Record<GitProvider, GitHostingProvider>>,
    private readonly tokenFor: (ownerId: string, kind: GitProvider, connectionId?: string) => Promise<string>) {}
  get kinds() { return Object.keys(this.providers) as GitProvider[] }
  async access(ownerId: string, kind: GitProvider, connectionId?: string) {
    const provider = this.providers[kind]
    if (!provider) throw authError(403, 'Git host is not enabled.')
    const key = JSON.stringify([ownerId, kind, connectionId ?? null])
    let pending = this.tokenRequests.get(key)
    if (!pending) {
      pending = this.tokenFor(ownerId, kind, connectionId).finally(() => this.tokenRequests.delete(key))
      this.tokenRequests.set(key, pending)
    }
    return { provider, token: await pending }
  }
  async list(ownerId: string, kind: GitProvider) {
    const { provider, token } = await this.access(ownerId, kind)
    return provider.listRepositories(token)
  }
  async select(ownerId: string, kind: GitProvider, id: string, connectionId?: string) {
    const { provider, token } = await this.access(ownerId, kind, connectionId)
    const repo = await provider.getRepository(token, id)
    if (!repo) throw authError(404, 'Repository is not accessible.')
    return { repo, provider, token }
  }
}
export function createGitHosting(config: AuthConfig, store: StudioStore, auth?: StudioAuth) {
  return new GitHosting(config.mode === 'oauth' ? {
    ...(config.providers.github && { github: configuredGitProvider('github', config.gitHosts?.github ?? {}) }),
    ...(config.providers.gitlab && { gitlab: configuredGitProvider('gitlab', config.gitHosts?.gitlab ?? {}) }),
  } : {}, async (ownerId, kind, connectionId) => {
    if (!auth) throw reconnect(kind)
    const connection = await store.gitConnection(ownerId, kind, connectionId)
    // #55 supplies the independent credential resolver. A login-backed
    // connection always references the exact grant, never the first account.
    if (!connection || connection.authorizationSource !== 'login' || !connection.loginAccountId) throw reconnect(kind)
    return repositoryToken(auth, { gitAccountId: async () => connection.loginAccountId! }, ownerId, kind)
  })
}

/** Per-call credential envelope. Never stored in the application database or Git configuration. */
export type RemoteAccess = { ownerId: string; connectionId: string; kind: GitProvider; repo: RemoteRepository; cloneURL: string; token: string }
export async function resolveRemoteAccess(hosting: GitHosting, store: StudioStore, ownerId: string, kind: GitProvider, id: string, binding?: string | null): Promise<RemoteAccess> {
  if (binding === null) throw reconnect(kind)
  const connection = await store.gitConnection(ownerId, kind, binding)
  if (!connection) throw reconnect(kind)
  const { repo, provider, token } = await hosting.select(ownerId, kind, id, connection.id)
  return { ownerId, connectionId: connection.id, kind, repo, cloneURL: provider.cloneURL(repo), token }
}
export async function assertRemoteAccess(access: RemoteAccess, store: StudioStore, ownerId: string, kind: GitProvider, id: string, binding?: string | null) {
  if (access.ownerId !== ownerId || access.kind !== kind || access.repo.id !== id || !access.token ||
      binding === null || (binding !== undefined && access.connectionId !== binding) ||
      !await store.gitConnection(ownerId, kind, access.connectionId)) throw authError(403, 'Repository access mismatch.')
  return access
}

function configuredGitProvider(kind: GitProvider, options: GitHostOptions): GitHostingProvider {
  const configured = { ...options, reviewURL: options.gitURL }
  return kind === 'github' ? new GitHubHostingProvider(configured) : new GitLabHostingProvider(configured)
}

export const defaultGitProvider = (kind: GitProvider): GitHostingProvider =>
  configuredGitProvider(kind, readGitHostOptions()[kind])
