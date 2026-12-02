import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import type { Selectable, Transaction } from 'kysely'
import type { SharedDatabase, WriteGuard } from '../db/kysely-connection'
import type { GitConnections, StudioDb } from '../db/studio-db'
import type { GitProvider } from './auth-config'
import type { GitConnectionView } from './git-connections'
import { StudioClientError } from './session.server'
import { GitHostAuthorizationError, type GitHostingProvider } from './git-hosting.server'
import type { LoginAuthority } from './login-authority.server'

type Row = Selectable<GitConnections>
type Identity = Pick<Row, 'id' | 'ownerId' | 'provider' | 'providerAccountId'>
type Credentials = { accessToken: string; refreshToken: string | null; scope: string | null; tokenType: string | null }
export type GitGrant = Credentials & { accessExpiresAt: string | null; refreshExpiresAt: string | null }
export type GitIdentity = { id: string; name: string | null }
type Refresh = (provider: GitProvider, token: string) => Promise<GitGrant>
type LoginToken = (ownerId: string, accountId: string, provider: GitProvider) => Promise<string>
const timestamp = () => new Date().toISOString()
const expires = (value: string | null) => value !== null && !(Date.parse(value) > Date.now())
const error = (message: string, status = 409) => new StudioClientError(status, message)
const reconnect = () => error('Git authorization is unavailable. Reauthorize the same Git identity.')
const guards = (ownerId: string, id?: string): WriteGuard[] => [
  { kind: 'owner', ownerId, id: ownerId }, ...(id ? [{ kind: 'connection' as const, ownerId, id }] : []),
]
const cleared = { ciphertext: null, accessExpiresAt: null, refreshExpiresAt: null, refreshLeaseId: null, refreshLeaseExpiresAt: null }
function revision(row: Row) {
  if (row.revision >= 2147483647) throw error('Git connection revision exhausted; contact the operator.')
  return row.revision + 1
}
function aad(row: Identity) {
  return Buffer.from(JSON.stringify(['v1', row.ownerId, row.provider, row.providerAccountId, row.id]))
}
function validateCredentials(value: unknown): Credentials {
  if (typeof value !== 'object' || !value) throw reconnect()
  const c = value as Credentials
  if (typeof c.accessToken !== 'string' || !c.accessToken || c.accessToken.length > 16384 ||
    (c.refreshToken !== null && (typeof c.refreshToken !== 'string' || !c.refreshToken || c.refreshToken.length > 16384)) ||
    (c.scope !== null && typeof c.scope !== 'string') || (c.tokenType !== null && typeof c.tokenType !== 'string'))
    throw reconnect()
  return { accessToken: c.accessToken, refreshToken: c.refreshToken, scope: c.scope, tokenType: c.tokenType }
}
function validateGrant(grant: GitGrant) {
  validateCredentials(grant)
  for (const date of [grant.accessExpiresAt, grant.refreshExpiresAt])
    if (date !== null && (!Number.isFinite(Date.parse(date)) || new Date(date).toISOString() !== date)) throw reconnect()
  if (expires(grant.accessExpiresAt) && (!grant.refreshToken || expires(grant.refreshExpiresAt))) throw reconnect()
}
export function gitCredentialKey(env: NodeJS.ProcessEnv = process.env) {
  const raw = env.NT_GIT_CREDENTIAL_KEY ?? ''
  const key = Buffer.from(raw, 'base64')
  if (key.length !== 32 || key.toString('base64') !== raw)
    throw error('Independent Git authorization requires a valid NT_GIT_CREDENTIAL_KEY.', 503)
  return key
}
function seal(row: Identity, grant: GitGrant, key: Buffer) {
  validateGrant(grant)
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(aad(row))
  const body = Buffer.concat([cipher.update(JSON.stringify(validateCredentials(grant))), cipher.final()])
  return ['v1', ...[iv, cipher.getAuthTag(), body].map(b => b.toString('base64'))].join('.')
}
function unseal(row: Row, key: Buffer) {
  try {
    const [version, ...parts] = row.ciphertext!.split('.')
    if (version !== 'v1' || parts.length !== 3) throw new Error()
    const [iv, tag, body] = parts.map(part => {
      const bytes = Buffer.from(part, 'base64')
      if (bytes.toString('base64') !== part) throw new Error()
      return bytes
    })
    if (iv!.length !== 12 || tag!.length !== 16) throw new Error()
    const decipher = createDecipheriv('aes-256-gcm', key, iv!)
    decipher.setAAD(aad(row)); decipher.setAuthTag(tag!)
    return validateCredentials(JSON.parse(Buffer.concat([decipher.update(body!), decipher.final()]).toString()))
  } catch { throw error('Unable to decrypt Git authorization. Check the configured credential key.', 503) }
}
function view(row: Row): GitConnectionView {
  return {
    id: row.id, provider: row.provider as GitProvider, providerAccountId: row.providerAccountId,
    displayIdentity: row.displayIdentity, authorizationSource: row.authorizationSource as GitConnectionView['authorizationSource'],
    state: row.state as GitConnectionView['state'], loginAccountId: row.loginAccountId,
  }
}

/** Web-only authorization authority. All mutations use owner/connection guards;
 * network effects happen after the lease transaction, never in replayable work. */
export class GitConnectionService {
  constructor(private readonly db: SharedDatabase<StudioDb>, private readonly key: Buffer | undefined,
    private readonly refresh: Refresh, private readonly loginToken?: LoginToken, private readonly loginAuthority?: LoginAuthority) {
    if (key && key.length !== 32) throw error('Invalid Git credential key.', 503)
  }
  requireIndependentAuthorization() { this.credentialKey() }
  private credentialKey() {
    if (!this.key) throw error('Independent Git authorization is not configured.', 503)
    return this.key
  }
  private query(ownerId: string, id: string, db = this.db.read) {
    return db.selectFrom('gitConnections').selectAll().where('ownerId', '=', ownerId).where('id', '=', id)
  }
  private async row(ownerId: string, id: string, db = this.db.read) {
    const row = await this.query(ownerId, id, db).executeTakeFirst()
    if (!row) throw error('Git connection not found.', 404)
    return row
  }
  async list(ownerId: string) {
    return (await this.db.read.selectFrom('gitConnections').selectAll().where('ownerId', '=', ownerId)
      .orderBy('createdAt').orderBy('id').execute()).map(view)
  }
  async get(ownerId: string, id: string) { return view(await this.row(ownerId, id)) }
  async intent(ownerId: string, id: string) {
    const row = await this.row(ownerId, id)
    return { ...view(row), revision: row.revision }
  }
  async authorizationIntent(ownerId: string, id: string) {
    const row = await this.row(ownerId, id)
    if (row.ciphertext) unseal(row, this.credentialKey())
    if (row.refreshLeaseId && !expires(row.refreshLeaseExpiresAt))
      throw error('Git authorization is refreshing. Retry shortly.', 503)
    return { ...view(row), revision: row.revision }
  }
  async authorizeIndependent(ownerId: string, provider: GitProvider, identity: GitIdentity, grant: GitGrant,
    expectedId?: string, expectedRevision?: number) {
    const key = this.credentialKey()
    if (!identity.id || identity.id.length > 200 || !['github', 'gitlab'].includes(provider)) throw reconnect()
    return this.db.withWriteTransaction(guards(ownerId, expectedId), async tx => {
      const existing = await tx.selectFrom('gitConnections').selectAll().where('ownerId', '=', ownerId)
        .where('provider', '=', provider).where('providerAccountId', '=', identity.id).executeTakeFirst()
      if (expectedId ? existing?.id !== expectedId || (expectedRevision !== undefined && existing.revision !== expectedRevision) : existing)
        throw error('Git identity does not match the requested authorization, or the connection has changed. Start again.')
      if (existing?.ciphertext) unseal(existing, key)
      const time = timestamp()
      const id = existing?.id ?? randomUUID()
      const values = {
        ...cleared, loginAccountId: null, authorizationSource: 'independent', state: 'connected',
        displayIdentity: identity.name?.slice(0, 200) ?? null,
        ciphertext: seal({ id, ownerId, provider, providerAccountId: identity.id }, grant, key),
        accessExpiresAt: grant.accessExpiresAt, refreshExpiresAt: grant.refreshExpiresAt, updatedAt: time,
      }
      const row = existing
        ? await tx.updateTable('gitConnections').set({ ...values, revision: revision(existing) })
          .where('id', '=', id).where('ownerId', '=', ownerId).returningAll().executeTakeFirstOrThrow()
        : await tx.insertInto('gitConnections').values({ ...values, id, ownerId, provider, providerAccountId: identity.id, createdAt: time })
          .returningAll().executeTakeFirstOrThrow()
      return view(row)
    })
  }
  async authorizeLogin(ownerId: string, loginAccountId: string, onlyIfMissing = false) {
    return this.db.withWriteTransaction(guards(ownerId), async tx => {
      const account = await tx.selectFrom('accounts').select(['id', 'providerId', 'accountId', 'accessTokenExpiresAt', 'refreshTokenExpiresAt',
        'accessToken', 'refreshToken', 'updatedAt']).where('userId', '=', ownerId).where('id', '=', loginAccountId).executeTakeFirst()
      if (!account || !['github', 'gitlab'].includes(account.providerId)) throw error('Login method not found.', 404)
      const existing = await tx.selectFrom('gitConnections').selectAll().where('ownerId', '=', ownerId)
        .where('provider', '=', account.providerId).where('providerAccountId', '=', account.accountId).executeTakeFirst()
      // Automatic provisioning must never replace an existing grant or undo a disconnect.
      if (existing && onlyIfMissing) return view(existing)
      if (existing?.authorizationSource === 'independent') throw error('This identity already has independent Git authorization.')
      if (existing && existing.state !== 'connected' && account.updatedAt <= existing.updatedAt)
        throw error('Renew the login authorization with the provider before using it for Git.')
      const state = (account.accessToken && !expires(account.accessTokenExpiresAt)) ||
        (account.refreshToken && !expires(account.refreshTokenExpiresAt)) ? 'connected' : 'reauthorize'
      const updatedAt = timestamp()
      const values = { ...cleared, authorizationSource: 'login', loginAccountId: account.id, state, updatedAt }
      const row = existing
        ? await tx.updateTable('gitConnections').set({ ...values, revision: revision(existing) })
          .where('id', '=', existing.id).where('ownerId', '=', ownerId).returningAll().executeTakeFirstOrThrow()
        : await tx.insertInto('gitConnections').values({ ...values, id: randomUUID(), ownerId, provider: account.providerId,
          providerAccountId: account.accountId, displayIdentity: null, createdAt: updatedAt }).returningAll().executeTakeFirstOrThrow()
      return view(row)
    })
  }
  async disconnect(ownerId: string, id: string) {
    await this.db.withWriteTransaction(guards(ownerId, id), async tx => {
      const row = await this.row(ownerId, id, tx)
      if (row.ciphertext) unseal(row, this.credentialKey())
      await tx.updateTable('gitConnections').set({ ...cleared, state: 'disconnected', updatedAt: timestamp(), revision: revision(row) })
        .where('ownerId', '=', ownerId).where('id', '=', id).execute()
    })
  }
  private async invalidate(tx: Transaction<StudioDb>, row: Row) {
    await tx.updateTable('gitConnections').set({ ...cleared, state: 'reauthorize', updatedAt: timestamp(), revision: revision(row) })
      .where('ownerId', '=', row.ownerId).where('id', '=', row.id).where('revision', '=', row.revision).execute()
  }
  private async finishRefresh(row: Row, grant?: GitGrant) {
    return this.db.withWriteTransaction(guards(row.ownerId, row.id), async tx => {
      const current = await this.row(row.ownerId, row.id, tx)
      if (current.revision !== row.revision || current.refreshLeaseId !== row.refreshLeaseId ||
          current.state !== 'connected' || current.authorizationSource !== 'independent') return false
      if (!grant || expires(current.refreshLeaseExpiresAt)) {
        await this.invalidate(tx, current)
        return false
      }
      await tx.updateTable('gitConnections').set({
        ...cleared, ciphertext: seal(current, grant, this.credentialKey()), accessExpiresAt: grant.accessExpiresAt,
        refreshExpiresAt: grant.refreshExpiresAt, revision: revision(current), updatedAt: timestamp(),
      }).where('ownerId', '=', current.ownerId).where('id', '=', current.id).where('revision', '=', current.revision).execute()
      return true
    })
  }
  async access(ownerId: string, id: string): Promise<{ token: string; connection: GitConnectionView; revision: number }> {
    const result = await this.db.withWriteTransaction(guards(ownerId, id), async tx => {
      const row = await this.row(ownerId, id, tx)
      if (row.state !== 'connected') throw reconnect()
      if (row.authorizationSource === 'login') return { kind: 'login' as const, row }
      // A missing/wrong key never mutates the credential row.
      const credentials = unseal(row, this.credentialKey())
      if (row.refreshLeaseId) {
        if (!expires(row.refreshLeaseExpiresAt)) throw error('Git authorization is refreshing. Retry shortly.', 503)
        await this.invalidate(tx, row)
        return { kind: 'invalid' as const }
      }
      if (!expires(row.accessExpiresAt)) return { kind: 'token' as const, row, token: credentials.accessToken }
      if (!credentials.refreshToken || expires(row.refreshExpiresAt)) {
        await this.invalidate(tx, row)
        return { kind: 'invalid' as const }
      }
      // Reserve two revisions before any external effect (claim and finish).
      if (row.revision >= 2147483646) throw error('Git connection revision exhausted; contact the operator.')
      const claimed = await tx.updateTable('gitConnections').set({ refreshLeaseId: randomUUID(),
        refreshLeaseExpiresAt: new Date(Date.now() + 60_000).toISOString(), revision: revision(row), updatedAt: timestamp() })
        .where('ownerId', '=', ownerId).where('id', '=', id).where('revision', '=', row.revision)
        .returningAll().executeTakeFirstOrThrow()
      return { kind: 'refresh' as const, row: claimed, credentials }
    })
    if (result.kind === 'invalid') throw reconnect()
    const { row } = result
    if (result.kind === 'token') return { token: result.token, connection: view(row), revision: row.revision }
    if (result.kind === 'login') {
      if (!this.loginToken || !row.loginAccountId || !this.loginAuthority) throw reconnect()
      return this.loginAuthority.run(async () => {
        // Serialize with sign-in/link/unlink before reading the exact account.
        // If Better Auth might refresh, durably mark the connection uncertain
        // BEFORE calling it. A process crash cannot replay that rotating token.
        const prepared = await this.db.withWriteTransaction(guards(ownerId, id), async tx => {
          const current = await this.row(ownerId, id, tx)
          if (current.revision !== row.revision || current.state !== 'connected' || current.loginAccountId !== row.loginAccountId)
            throw reconnect()
          const account = await tx.selectFrom('accounts').select(['accessTokenExpiresAt', 'refreshTokenExpiresAt', 'refreshToken'])
            .where('userId', '=', ownerId).where('id', '=', row.loginAccountId!)
            .where('providerId', '=', row.provider).where('accountId', '=', row.providerAccountId).executeTakeFirst()
          if (!account) throw reconnect()
          // Better Auth refreshes within five seconds; claim conservatively
          // earlier so execution delay cannot leave an unrecorded refresh.
          const mightRefresh = account.accessTokenExpiresAt !== null &&
            !(Date.parse(account.accessTokenExpiresAt) > Date.now() + 60_000)
          if (!mightRefresh) return { current, mightRefresh, unusable: false }
          await this.invalidate(tx, current)
          return { current: { ...current, revision: revision(current), state: 'reauthorize' }, mightRefresh,
            unusable: !account.refreshToken || expires(account.refreshTokenExpiresAt) }
        })
        if (prepared.unusable) throw reconnect()
        let token: string
        try { token = await this.loginToken!(ownerId, row.loginAccountId!, row.provider as GitProvider) }
        catch {
          if (!prepared.mightRefresh) await this.db.withWriteTransaction(guards(ownerId, id), async tx => {
            const current = await this.row(ownerId, id, tx)
            if (current.revision === row.revision && current.state === 'connected') await this.invalidate(tx, current)
          })
          throw reconnect()
        }
        const current = await this.db.withWriteTransaction(guards(ownerId, id), async tx => {
          const current = await this.row(ownerId, id, tx)
          if (current.revision !== prepared.current.revision || current.loginAccountId !== row.loginAccountId ||
            current.state !== prepared.current.state) throw reconnect()
          if (!prepared.mightRefresh) return current
          return tx.updateTable('gitConnections').set({ state: 'connected', revision: revision(current), updatedAt: timestamp() })
            .where('ownerId', '=', ownerId).where('id', '=', id).returningAll().executeTakeFirstOrThrow()
        })
        return { token, connection: view(current), revision: current.revision }
      })
    }
    let grant: GitGrant
    try {
      grant = await this.refresh(row.provider as GitProvider, result.credentials.refreshToken!)
      // OAuth permits omission of the refresh token on refresh; preserve only
      // the existing grant's token, never a Better Auth token.
      grant = { ...grant, refreshToken: grant.refreshToken ?? result.credentials.refreshToken,
        refreshExpiresAt: grant.refreshToken ? grant.refreshExpiresAt : row.refreshExpiresAt,
        scope: grant.scope ?? result.credentials.scope, tokenType: grant.tokenType ?? result.credentials.tokenType }
      validateGrant(grant)
      if (expires(grant.accessExpiresAt)) throw reconnect()
    } catch {
      await this.finishRefresh(row)
      throw reconnect()
    }
    if (!await this.finishRefresh(row, grant)) throw reconnect()
    return { token: grant.accessToken, connection: view(row), revision: revision(row) }
  }
  async token(ownerId: string, id: string) { return (await this.access(ownerId, id)).token }
  async markReauthorize(ownerId: string, id: string, expectedRevision: number) {
    await this.db.withWriteTransaction(guards(ownerId, id), async tx => {
      const row = await this.row(ownerId, id, tx)
      if (row.revision === expectedRevision && row.state === 'connected') await this.invalidate(tx, row)
    })
  }
  async rebind(ownerId: string, repositoryId: string, connectionId: string, providerFor: (kind: GitProvider) => GitHostingProvider) {
    const repository = await this.db.read.selectFrom('repositories').selectAll().where('ownerId', '=', ownerId)
      .where('id', '=', repositoryId).executeTakeFirst()
    if (!repository || repository.archivedAt || repository.sourceKind !== 'remote' || !repository.remoteRepoId) throw error('Remote Repository not found.', 404)
    const candidate = await this.get(ownerId, connectionId)
    if (candidate.provider !== repository.provider) throw error('Git provider does not match the Repository.')
    const access = await this.access(ownerId, connectionId)
    let remote
    try { remote = await providerFor(candidate.provider).getRepository(access.token, repository.remoteRepoId) }
    catch (e) {
      if (e instanceof GitHostAuthorizationError) await this.markReauthorize(ownerId, connectionId, access.revision)
      throw e
    }
    if (!remote || remote.id !== repository.remoteRepoId) throw error('The selected identity does not have access to this Repository.')
    await this.db.withWriteTransaction([...guards(ownerId, connectionId), { kind: 'repository', ownerId, id: repositoryId }], async tx => {
      const current = await this.row(ownerId, connectionId, tx)
      if (current.state !== 'connected' || current.revision !== access.revision) throw reconnect()
      const changed = await tx.updateTable('repositories').set({ connectionId, bindingState: 'bound', remoteFullName: remote.fullName, defaultBranch: remote.defaultBranch || null, updatedAt: timestamp() })
        .where('ownerId', '=', ownerId).where('id', '=', repositoryId).where('archivedAt', 'is', null).where('provider', '=', candidate.provider)
        .where('remoteRepoId', '=', remote.id).where('connectionId', repository.connectionId === null ? 'is' : '=', repository.connectionId)
        .executeTakeFirst()
      if (changed.numUpdatedRows !== 1n) throw error('Repository binding changed. Retry after reviewing it.')
    })
  }
}
