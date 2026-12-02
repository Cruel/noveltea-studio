import { AsyncLocalStorage } from 'node:async_hooks'
import type { SharedDatabase } from '../db/kysely-connection'
import type { StudioDb } from '../db/studio-db'
import type { AuthConfig, GitProvider } from './auth-config'
import type { StudioAuth } from './auth.server'
import { GitConnectionService, gitCredentialKey } from './git-connections.server'
import { GitOAuthFlow, IndependentGitOAuth, readIndependentGitProviders } from './git-oauth.server'
import type { LoginAuthority } from './login-authority.server'
import type { GitAuthorizationView } from './git-connections'
import { defaultGitProvider, type GitHostingProvider } from './git-hosting.server'
import { StudioClientError } from './session.server'

type OAuthConfig = Extract<AuthConfig, { mode: 'oauth' }>
const removalScope = new AsyncLocalStorage<{ ownerId: string; accountId: string }>()

/** Called by Better Auth's deletion hook, even if a new internal endpoint
 * accidentally attempts to bypass the Studio lifecycle. */
export function permitsLoginRemoval(account: { id: string; userId: string }) {
  const scope = removalScope.getStore()
  return scope?.ownerId === account.userId && scope.accountId === account.id
}

export class GitAuthorizationService {
  readonly connections: GitConnectionService
  readonly oauth: GitOAuthFlow
  readonly independentProviders: GitProvider[]
  private readonly provisioning = new Map<string, Promise<void>>()
  constructor(private readonly db: SharedDatabase<StudioDb>, private readonly config: OAuthConfig,
    private readonly auth: StudioAuth, readonly authority: LoginAuthority,
    providerOAuth: IndependentGitOAuth, key: Buffer | undefined,
    private readonly providerFor: (provider: GitProvider) => GitHostingProvider = defaultGitProvider) {
    this.independentProviders = providerOAuth.kinds
    this.connections = new GitConnectionService(db, key, (kind, token) => providerOAuth.refresh(kind, token),
      async (ownerId, accountId) => {
        const result = await auth.api.getAccessToken({ body: { userId: ownerId, accountId } })
        if (!result.accessToken || (result.accessTokenExpiresAt && !(Date.parse(String(result.accessTokenExpiresAt)) > Date.now())))
          throw new StudioClientError(409, 'Login authorization needs to be renewed.')
        return result.accessToken
      }, authority)
    this.oauth = new GitOAuthFlow(db, this.connections, providerOAuth)
  }
  async view(ownerId: string): Promise<GitAuthorizationView> {
    const [connections, accounts, repositories] = await Promise.all([
      this.connections.list(ownerId),
      this.db.read.selectFrom('accounts').select(['id', 'providerId', 'accountId']).where('userId', '=', ownerId)
        .where('providerId', 'in', ['github', 'gitlab']).orderBy('createdAt').orderBy('id').execute(),
      this.db.read.selectFrom('repositories').select(['id', 'provider', 'remoteRepoId', 'remoteFullName', 'connectionId'])
        .where('ownerId', '=', ownerId).where('sourceKind', '=', 'remote').orderBy('createdAt').orderBy('id').execute(),
    ])
    return { connections, loginMethods: accounts.map(a => ({
      id: a.id, provider: a.providerId as GitProvider, providerAccountId: a.accountId,
      connectionId: connections.find(c => c.loginAccountId === a.id)?.id ?? null,
    })), repositories: repositories.map(r => ({
      id: r.id, provider: r.provider as GitProvider, remoteRepoId: r.remoteRepoId!,
      name: r.remoteFullName ?? r.remoteRepoId!, connectionId: r.connectionId,
    })), loginProviders: Object.keys(this.config.providers) as GitProvider[], independentProviders: this.independentProviders }
  }
  /** Materialize previously unused login identities at the authenticated request boundary.
   * Existing rows, including disconnected or independent grants, are authoritative. */
  async ensureLoginConnections(ownerId: string): Promise<void> {
    const pending = this.provisioning.get(ownerId)
    if (pending) return pending
    const providers = Object.keys(this.config.providers)
    if (!providers.length) return
    const missing = () => this.db.read.selectFrom('accounts').select('accounts.id')
      .where('accounts.userId', '=', ownerId).where('accounts.providerId', 'in', providers)
      .where(({ not, exists, selectFrom }) => not(exists(selectFrom('gitConnections').select('id')
        .whereRef('gitConnections.ownerId', '=', 'accounts.userId')
        .whereRef('gitConnections.provider', '=', 'accounts.providerId')
        .whereRef('gitConnections.providerAccountId', '=', 'accounts.accountId')))).execute()
    const provision = async () => {
      // Steady-state requests are read-only. Recheck under LoginAuthority to
      // serialize with Better Auth callbacks/removal, then use owner guards.
      if (!(await missing()).length) return
      await this.authority.run(async () => {
        for (const account of await missing()) await this.connections.authorizeLogin(ownerId, account.id, true)
      })
    }
    const work = provision().finally(() => this.provisioning.delete(ownerId))
    this.provisioning.set(ownerId, work)
    return work
  }
  useLogin(ownerId: string, accountId: string) {
    return this.authority.run(() => this.connections.authorizeLogin(ownerId, accountId))
  }
  async removeLogin(ownerId: string, accountId: string, headers: Headers) {
    return this.authority.run(async () => {
      // All account-changing Better Auth calls share the authority lock;
      // the owner guard also serializes this check with Git connection writes.
      await this.db.withWriteTransaction([{ kind: 'owner', ownerId, id: ownerId }], async tx => {
        const accounts = await tx.selectFrom('accounts').select('id').where('userId', '=', ownerId)
          .where('providerId', 'in', ['github', 'gitlab']).execute()
        if (!accounts.some(a => a.id === accountId)) throw new StudioClientError(404, 'Login method not found.')
        if (accounts.length <= 1) throw new StudioClientError(409, 'Keep at least one login method.')
        const bound = await tx.selectFrom('gitConnections').select('id').where('ownerId', '=', ownerId)
          .where('loginAccountId', '=', accountId).executeTakeFirst()
        if (bound) throw new StudioClientError(409, 'Independently authorize the same Git identity before removing this login method.')
      })
      try {
        const result = await removalScope.run({ ownerId, accountId }, () =>
          this.auth.api.unlinkAccount({ headers, body: { accountId } }))
        if (!result.status) throw new Error()
      } catch { throw new StudioClientError(409, 'Unable to remove login method. Sign in again and retry.') }
    })
  }
  rebind(ownerId: string, repositoryId: string, connectionId: string) {
    return this.connections.rebind(ownerId, repositoryId, connectionId, this.providerFor)
  }
}
export function createGitAuthorization(db: SharedDatabase<StudioDb>, config: OAuthConfig, auth: StudioAuth, authority: LoginAuthority) {
  const independent = readIndependentGitProviders(config)
  const key = process.env.NT_GIT_CREDENTIAL_KEY || Object.keys(independent).length ? gitCredentialKey() : undefined
  return new GitAuthorizationService(db, config, auth, authority, new IndependentGitOAuth(config, independent), key)
}
