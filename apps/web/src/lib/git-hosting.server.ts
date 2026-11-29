import type { AuthConfig, GitProvider } from './auth-config'
import type { StudioStore } from '../db/studio-store'
import type { StudioAuth } from './auth.server'
import { authError } from './session.server'

export type RemoteRepository = { id: string; fullName: string; defaultBranch: string }
export interface GitHostingProvider {
  kind: GitProvider
  listRepositories(token: string): Promise<RemoteRepository[]>
  cloneURL(repository: RemoteRepository): string
}
type HostOptions = { apiURL?: string; gitURL?: string }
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
type Installation = { id: number; suspended_at?: string; permissions?: { contents?: string } }
type GitLabRepo = { id: number; path_with_namespace: string; default_branch: string; archived?: boolean; empty_repo?: boolean }
function repository(id: number, fullName: string, defaultBranch: string): RemoteRepository | undefined {
  if (!Number.isSafeInteger(id) || id <= 0 || typeof fullName !== 'string' ||
      !fullName.split('/').every(p => /^[A-Za-z0-9_.-]+$/.test(p) && p !== '.' && p !== '..') ||
      !fullName.includes('/') || typeof defaultBranch !== 'string' || !defaultBranch || defaultBranch.startsWith('-')) return
  return { id: String(id), fullName, defaultBranch }
}
async function request<T>(kind: GitProvider, base: string, token: string, path: string): Promise<{ body: T; next: string | null }> {
  try {
    const response = await fetch(base + path, {
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/json', 'User-Agent': 'NovelTea-Studio',
        ...(kind === 'github' ? { 'X-GitHub-Api-Version': '2022-11-28' } : {}) },
      redirect: 'error', signal: AbortSignal.timeout(15000),
    })
    if (response.status === 401) throw reconnect(kind)
    if (response.status === 403) throw authError(403, 'Repository access denied. Check account permissions.')
    if (!response.ok) throw authError(502, 'Git host repository lookup failed.')
    return { body: await response.json() as T, next: response.headers.get('x-next-page') }
  } catch (error) {
    if (error instanceof Response) throw error
    throw authError(502, 'Git host repository lookup failed.')
  }
}
function cloneURL(base: string, repo: RemoteRepository) {
  return base + '/' + repo.fullName.split('/').map(encodeURIComponent).join('/') + '.git'
}
export class GitHubHostingProvider implements GitHostingProvider {
  readonly kind = 'github'
  constructor(private readonly options: HostOptions = {}) {}
  cloneURL(repo: RemoteRepository) { return cloneURL(this.options.gitURL ?? 'https://github.com', repo) }
  async listRepositories(token: string) {
    const api = this.options.apiURL ?? 'https://api.github.com'
    const get = <T>(path: string) => request<T>(this.kind, api, token, path)
    const all = new Map<string, RemoteRepository>()
    for (let page = 1; page <= 100; page++) {
      const { body } = await get<{ installations: Installation[]; total_count: number }>('/user/installations?per_page=100&page=' + page)
      for (const installation of body.installations) {
        if (installation.suspended_at || installation.permissions?.contents !== 'write' || !Number.isSafeInteger(installation.id)) continue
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
    private readonly tokenFor: (ownerId: string, kind: GitProvider) => Promise<string>) {}
  get kinds() { return Object.keys(this.providers) as GitProvider[] }
  async access(ownerId: string, kind: GitProvider) {
    const provider = this.providers[kind]
    if (!provider) throw authError(403, 'Git host is not enabled.')
    const key = JSON.stringify([ownerId, kind])
    let pending = this.tokenRequests.get(key)
    if (!pending) {
      pending = this.tokenFor(ownerId, kind).finally(() => this.tokenRequests.delete(key))
      this.tokenRequests.set(key, pending)
    }
    return { provider, token: await pending }
  }
  async list(ownerId: string, kind: GitProvider) {
    const { provider, token } = await this.access(ownerId, kind)
    return provider.listRepositories(token)
  }
  async select(ownerId: string, kind: GitProvider, id: string) {
    const { provider, token } = await this.access(ownerId, kind)
    const repo = (await provider.listRepositories(token)).find(r => r.id === id)
    if (!repo) throw authError(404, 'Repository is not accessible.')
    return { repo, provider, token }
  }
}
export function createGitHosting(config: AuthConfig, store: StudioStore, auth?: StudioAuth) {
  return new GitHosting(config.mode === 'oauth' ? {
    ...(config.providers.github && { github: new GitHubHostingProvider() }),
    ...(config.providers.gitlab && { gitlab: new GitLabHostingProvider() }),
  } : {}, async (ownerId, kind) => {
    if (!auth) throw reconnect(kind)
    return repositoryToken(auth, store, ownerId, kind)
  })
}
