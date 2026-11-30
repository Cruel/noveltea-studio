import type { GitProvider } from './auth-config'

export type GitConnectionView = {
  id: string
  provider: GitProvider
  providerAccountId: string
  displayIdentity: string | null
  authorizationSource: 'login' | 'independent'
  state: 'connected' | 'reauthorize' | 'disconnected'
  loginAccountId: string | null
}
export type LoginMethodView = { id: string; provider: GitProvider; providerAccountId: string; connectionId: string | null }
export type RepositoryBindingView = { id: string; provider: GitProvider; remoteRepoId: string; name: string; connectionId: string | null }
export type GitAuthorizationView = {
  loginMethods: LoginMethodView[]
  connections: GitConnectionView[]
  repositories: RepositoryBindingView[]
  loginProviders: GitProvider[]
  independentProviders: GitProvider[]
}
