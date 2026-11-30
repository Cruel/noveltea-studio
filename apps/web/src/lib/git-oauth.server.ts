import { createHash, randomBytes } from 'node:crypto'
import { z } from 'zod'
import type { SharedDatabase } from '../db/kysely-connection'
import type { StudioDb } from '../db/studio-db'
import type { AuthConfig, GitProvider, OAuthCredentials } from './auth-config'
import { StudioClientError } from './session.server'
import type { GitConnectionService, GitGrant, GitIdentity } from './git-connections.server'

type OAuthConfig = Extract<AuthConfig, { mode: 'oauth' }>
const fail = () => new StudioClientError(409, 'Git authorization did not complete. Start again and select the requested identity.')
const providers = ['github', 'gitlab'] as const
export function readIndependentGitProviders(config: OAuthConfig, env: NodeJS.ProcessEnv = process.env) {
  const result: Partial<Record<GitProvider, OAuthCredentials>> = {}
  for (const provider of providers) {
    const prefix = provider.toUpperCase() + '_GIT_OAUTH_'
    const clientId = env[prefix + 'CLIENT_ID']
    const clientSecret = env[prefix + 'CLIENT_SECRET']
    if (!clientId && !clientSecret) continue
    // A separate registration prevents sign-in from rotating an independent
    // grant for the same provider identity (or vice versa).
    if (!clientId?.trim() || !clientSecret?.trim() || clientId === config.providers[provider]?.clientId)
      throw new Error('Configure a separate complete independent Git OAuth client for ' + provider)
    result[provider] = { clientId, clientSecret }
  }
  return result
}
const endpoints = {
  github: { authorization: 'https://github.com/login/oauth/authorize', token: 'https://github.com/login/oauth/access_token',
    api: 'https://api.github.com', scope: 'offline_access' },
  gitlab: { authorization: 'https://gitlab.com/oauth/authorize', token: 'https://gitlab.com/oauth/token',
    api: 'https://gitlab.com/api/v4', scope: 'read_user api write_repository' },
} as const
const tokenSchema = z.object({
  access_token: z.string().min(1).max(16384), refresh_token: z.string().min(1).max(16384).nullish(),
  token_type: z.string().max(100).nullish(), scope: z.string().max(4096).nullish(),
  expires_in: z.number().int().positive().max(315360000).nullish(),
  refresh_token_expires_in: z.number().int().positive().max(315360000).nullish(),
})
const instant = (seconds?: number | null) => seconds == null ? null : new Date(Date.now() + seconds * 1000).toISOString()
const identitySchema = z.object({
  id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER), login: z.string().max(200).optional(),
  username: z.string().max(200).optional(), state: z.string().optional(), locked: z.boolean().optional(),
})
export class IndependentGitOAuth {
  constructor(private readonly config: OAuthConfig, private readonly clients: Partial<Record<GitProvider, OAuthCredentials>>,
    private readonly fetcher: typeof fetch = fetch) {}
  get kinds() { return Object.keys(this.clients) as GitProvider[] }
  private client(provider: GitProvider) {
    const value = this.clients[provider]
    if (!value) throw new StudioClientError(503, 'Independent Git authorization is not enabled for this provider.')
    return value
  }
  private redirect(provider: GitProvider) { return this.config.baseURL + '/api/git-authorization/callback/' + provider }
  authorizationURL(provider: GitProvider, state: string, verifier: string) {
    const { clientId } = this.client(provider)
    const url = new URL(endpoints[provider].authorization)
    const query = new URLSearchParams({ client_id: clientId, redirect_uri: this.redirect(provider),
      response_type: 'code', scope: endpoints[provider].scope, state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
      ...(provider === 'github' ? { prompt: 'select_account' } : {}) })
    url.search = query.toString()
    return url.href
  }
  private async exchange(provider: GitProvider, parameters: Record<string, string>): Promise<GitGrant> {
    try {
      const client = this.client(provider)
      const response = await this.fetcher(endpoints[provider].token, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
        headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'NovelTea-Studio' },
        body: new URLSearchParams({ client_id: client.clientId, client_secret: client.clientSecret, ...parameters }),
      })
      if (!response.ok) throw fail()
      const value = tokenSchema.parse(await response.json())
      if (value.token_type && value.token_type.toLowerCase() !== 'bearer') throw fail()
      return { accessToken: value.access_token, refreshToken: value.refresh_token ?? null, scope: value.scope ?? null,
        tokenType: value.token_type ?? null, accessExpiresAt: instant(value.expires_in), refreshExpiresAt: instant(value.refresh_token_expires_in) }
    } catch { throw fail() }
  }
  async authorize(provider: GitProvider, code: string, verifier: string): Promise<{ identity: GitIdentity; grant: GitGrant }> {
    const grant = await this.exchange(provider, { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: this.redirect(provider) })
    try {
      const response = await this.fetcher((this.config.gitHosts?.[provider]?.apiURL ?? endpoints[provider].api) + '/user', {
        redirect: 'error', signal: AbortSignal.timeout(15_000),
        headers: { Authorization: 'Bearer ' + grant.accessToken, Accept: 'application/json', 'User-Agent': 'NovelTea-Studio' },
      })
      if (!response.ok) throw fail()
      const profile = identitySchema.parse(await response.json())
      if (provider === 'gitlab' && (profile.state !== 'active' || profile.locked)) throw fail()
      return { identity: { id: String(profile.id), name: profile.login ?? profile.username ?? null }, grant }
    } catch { throw fail() }
  }
  refresh(provider: GitProvider, token: string) {
    return this.exchange(provider, { grant_type: 'refresh_token', refresh_token: token, redirect_uri: this.redirect(provider) })
  }
}

const intentSchema = z.object({
  ownerId: z.string(), provider: z.enum(providers), operation: z.enum(['connect', 'reconnect']),
  connectionId: z.string().nullable(), providerAccountId: z.string().nullable(), revision: z.number().int().nullable(),
  verifier: z.string().min(43),
})
const statePrefix = 'studio:git-oauth:v1:'
const stateId = (state: string) => statePrefix + createHash('sha256').update(state).digest('hex')
/** Store only a hash of the opaque browser state. It is consumed atomically
 * before the external code exchange, and never creates Better Auth accounts. */
export class GitOAuthFlow {
  constructor(private readonly db: SharedDatabase<StudioDb>, private readonly connections: GitConnectionService,
    private readonly oauth: IndependentGitOAuth) {}
  async start(ownerId: string, provider: GitProvider, connectionId?: string) {
    this.connections.requireIndependentAuthorization()
    const connection = connectionId ? await this.connections.authorizationIntent(ownerId, connectionId) : null
    if (connection && connection.provider !== provider) throw fail()
    const state = randomBytes(32).toString('base64url'), verifier = randomBytes(48).toString('base64url')
    const url = this.oauth.authorizationURL(provider, state, verifier)
    const value = intentSchema.parse({ ownerId, provider, operation: connection ? 'reconnect' : 'connect',
      connectionId: connection?.id ?? null, providerAccountId: connection?.providerAccountId ?? null,
      revision: connection?.revision ?? null, verifier })
    await this.db.withWriteTransaction([{ kind: 'owner', ownerId, id: ownerId }], async tx => {
      const now = new Date().toISOString()
      await tx.deleteFrom('verifications').where('id', 'like', statePrefix + '%').where('expiresAt', '<=', now).execute()
      await tx.insertInto('verifications').values({ id: stateId(state), identifier: stateId(state), value: JSON.stringify(value),
        createdAt: now, updatedAt: now, expiresAt: new Date(Date.now() + 10 * 60_000).toISOString() }).execute()
    })
    return url
  }
  async callback(ownerId: string, provider: GitProvider, state: string, code: string | null) {
    if (!/^[A-Za-z0-9_-]{43}$/.test(state)) throw fail()
    const intent = await this.db.withWriteTransaction([{ kind: 'owner', ownerId, id: ownerId }], async tx => {
      const record = await tx.selectFrom('verifications').selectAll().where('id', '=', stateId(state)).executeTakeFirst()
      if (!record) throw fail()
      const intent = intentSchema.parse(JSON.parse(record.value))
      if (intent.ownerId !== ownerId || intent.provider !== provider) throw fail()
      const deleted = await tx.deleteFrom('verifications').where('id', '=', record.id).executeTakeFirst()
      if (deleted.numDeletedRows !== 1n || !(Date.parse(record.expiresAt) > Date.now())) return null
      return intent
    })
    if (!intent || !code || code.length > 4096) throw fail()
    if (intent.connectionId) {
      const current = await this.connections.authorizationIntent(ownerId, intent.connectionId)
      if (current.revision !== intent.revision || current.provider !== provider || current.providerAccountId !== intent.providerAccountId) throw fail()
    }
    const { identity, grant } = await this.oauth.authorize(provider, code, intent.verifier)
    if (intent.operation === 'reconnect' && identity.id !== intent.providerAccountId) throw fail()
    return this.connections.authorizeIndependent(ownerId, provider, identity, grant, intent.connectionId ?? undefined, intent.revision ?? undefined)
  }
}
