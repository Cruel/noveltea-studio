import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { getSupportedThinkingLevels, type Credential, type CredentialStore } from '@earendil-works/pi-ai'
import { ModelRuntime } from '@earendil-works/pi-coding-agent'
import { registerBunOAuthFlows } from '@earendil-works/pi-ai/bun-oauth'
import type { SharedDatabase } from '../db/kysely-connection'
import type { StudioDb } from '../db/studio-db'
import { deviceProviders, PiDeviceLogins } from './pi-device-login.server'
import type { PiProviderInfo } from './pi-credentials'
import type { ModelCatalog } from './settings'
import { withOpenAiOAuth401Retry } from './pi-oauth-fetch'

registerBunOAuthFlows()

// These registry entries depend on additional host-specific configuration or
// SDK credential chains; the single-key vault must never enable them.
const hostDependentProviders = new Set(['amazon-bedrock', 'google-vertex', 'azure-openai-responses', 'azure-openai', 'azure', 'cloudflare-ai-gateway', 'cloudflare-workers-ai', 'radius'])
const providerId = /^[a-z][a-z0-9-]{0,63}$/
export function encryptionKey(env: NodeJS.ProcessEnv = process.env) {
  const value = env.NT_PI_CREDENTIAL_KEY ?? ''
  const key = Buffer.from(value, 'base64')
  if (key.length !== 32 || key.toString('base64') !== value)
    throw new Error('NT_PI_CREDENTIAL_KEY must be a base64-encoded 32-byte key')
  return key
}

export function seal(owner: string, provider: string, value: Credential, key: Buffer) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from(owner + '\0' + provider))
  const body = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()])
  return [iv, cipher.getAuthTag(), body].map(part => part.toString('base64')).join('.')
}

export function unseal(owner: string, provider: string, value: string, key: Buffer): Credential {
  try {
    const parts = value.split('.')
    if (parts.length !== 3) throw new Error()
    const [iv, tag, body] = parts.map(part => {
      const bytes = Buffer.from(part, 'base64')
      if (bytes.toString('base64') !== part) throw new Error()
      return bytes
    })
    if (!iv || !tag || !body || iv.length !== 12 || tag.length !== 16) throw new Error()
    const decipher = createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAAD(Buffer.from(owner + '\0' + provider))
    decipher.setAuthTag(tag)
    const result = JSON.parse(Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8')) as Credential
    if (result.type === 'api_key' && typeof result.key === 'string' && result.key.length) return result
    if (result.type === 'oauth' && typeof result.access === 'string' && typeof result.refresh === 'string' &&
      Number.isFinite(result.expires)) return result
    throw new Error()
  } catch { throw new Error('Invalid encrypted Pi credential') }
}

/** One trusted process owns the vault. CAS protects against stale writes even across
 * processes; ciphertext comparison also prevents delete/reinsert revision ABA. */
export class PiVault {
  readonly logins = new PiDeviceLogins()
  private readonly runtimes = new Map<string, Promise<ModelRuntime>>()
  private readonly refreshed = new WeakMap<ModelRuntime, Promise<unknown>>()
  private readonly mutations = new Map<string, Promise<void>>()
  constructor(private readonly db: SharedDatabase<StudioDb>, private readonly key: Buffer = encryptionKey()) {
    if (key.length !== 32) throw new Error('Invalid Pi credential encryption key')
  }

  credentials(ownerId: string): CredentialStore {
    const readRow = (provider: string) => this.db.read.selectFrom('piCredentials').selectAll()
      .where('ownerId', '=', ownerId).where('provider', '=', provider).executeTakeFirst()
    const guard = [{ kind: 'owner' as const, ownerId, id: ownerId }]
    const validate = (provider: string) => { if (!providerId.test(provider)) throw new Error('Invalid Pi provider') }
    const serialize = async <T>(provider: string, work: () => Promise<T>): Promise<T> => {
      const id = JSON.stringify([ownerId, provider])
      const previous = this.mutations.get(id)
      let release!: () => void
      const pending = new Promise<void>(resolve => { release = resolve })
      this.mutations.set(id, pending)
      if (previous) await previous
      try { return await work() }
      finally { release(); if (this.mutations.get(id) === pending) this.mutations.delete(id) }
    }
    return {
      read: async (provider, options) => {
        options?.signal?.throwIfAborted()
        validate(provider)
        const row = await readRow(provider)
        return row ? unseal(ownerId, provider, row.ciphertext, this.key) : undefined
      },
      list: async options => {
        options?.signal?.throwIfAborted()
        const rows = await this.db.read.selectFrom('piCredentials').selectAll().where('ownerId', '=', ownerId).execute()
        return rows.map(row => ({ providerId: row.provider, type: unseal(ownerId, row.provider, row.ciphertext, this.key).type }))
      },
      modify: async (provider, fn, options) => serialize(provider, async () => {
        validate(provider)
        options?.signal?.throwIfAborted()
        const row = await readRow(provider)
        const current = row ? unseal(ownerId, provider, row.ciphertext, this.key) : undefined
        const next = await fn(current)
        options?.signal?.throwIfAborted()
        if (!next) return current
        if (JSON.stringify(next).length > 16384) throw new Error('Pi credential exceeds size limit')
        const ciphertext = seal(ownerId, provider, next, this.key)
        await this.db.withWriteTransaction(guard, async tx => {
          options?.signal?.throwIfAborted()
          const updatedAt = new Date().toISOString()
          const changed = row
            ? (await tx.updateTable('piCredentials').set({ ciphertext, revision: row.revision + 1, updatedAt })
              .where('ownerId', '=', ownerId).where('provider', '=', provider)
              .where('revision', '=', row.revision).where('ciphertext', '=', row.ciphertext).executeTakeFirst()).numUpdatedRows
            : (await tx.insertInto('piCredentials').values({ ownerId, provider, ciphertext, updatedAt })
              .onConflict(c => c.columns(['ownerId', 'provider']).doNothing()).executeTakeFirst()).numInsertedOrUpdatedRows
          if (changed !== 1n) throw new Error('Pi credential changed concurrently; reconnect before retrying')
        })
        this.runtimes.delete(ownerId)
        return next
      }),
      delete: async (provider, options) => serialize(provider, async () => {
        validate(provider)
        await this.db.withWriteTransaction(guard, async tx => {
          options?.signal?.throwIfAborted()
          await tx.deleteFrom('piCredentials').where('ownerId', '=', ownerId).where('provider', '=', provider).execute()
        })
        this.runtimes.delete(ownerId)
      }),
    }
  }

  async runtime(owner: string): Promise<ModelRuntime> {
    const cached = this.runtimes.get(owner)
    if (cached) {
      this.runtimes.delete(owner)
      this.runtimes.set(owner, cached)
      return cached
    }
    const pending = this.buildRuntime(this.credentials(owner))
    this.runtimes.set(owner, pending)
    if (this.runtimes.size > 16) this.runtimes.delete(this.runtimes.keys().next().value!)
    try { return await pending }
    catch (error) {
      if (this.runtimes.get(owner) === pending) this.runtimes.delete(owner)
      throw error
    }
  }

  private async buildRuntime(credentials: CredentialStore) {
    const runtime = await ModelRuntime.create({ credentials, modelsPath: null, allowModelNetwork: false, refreshOnCreate: false })
    for (const provider of runtime.getProviders()) {
      const original = provider.auth.apiKey
      const restricted = { ...provider, auth: { ...provider.auth,
        ...(original ? { apiKey: {
          ...original,
          check: async ({ credential }: Parameters<NonNullable<typeof original.check>>[0]) =>
            credential?.key && !hostDependentProviders.has(provider.id) ? { type: 'api_key' as const, source: 'stored credential' } : undefined,
          resolve: async ({ credential, signal }: Parameters<typeof original.resolve>[0]) =>
            credential?.key && !hostDependentProviders.has(provider.id) ? original.resolve({ credential, signal,
              ctx: { env: async () => undefined, fileExists: async () => false } }) : undefined,
        } } : {}),
      } }
      if (!['openai', 'openai-codex'].includes(provider.id) || !provider.auth.oauth) {
        runtime.registerNativeProvider(restricted)
        continue
      }
      const renew = async (rejected: string) => {
        const existing = await credentials.read(provider.id)
        if (existing?.type !== 'oauth' || existing.access !== rejected) return null
        let rotated = false
        const updated = await credentials.modify(provider.id, async current => {
          if (current?.type !== 'oauth' || current.access !== rejected) return undefined
          const next = await provider.auth.oauth!.refresh(current, AbortSignal.timeout(15000))
          rotated = true
          return next
        })
        return rotated && updated?.type === 'oauth' ? updated.access : null
      }
      runtime.registerNativeProvider({ ...restricted,
        stream: (model, context, options) => provider.stream(model, context, {
          ...options, ...(provider.id === 'openai-codex' ? { transport: 'sse' as const } : {}), fetch: withOpenAiOAuth401Retry(options?.fetch ?? fetch, renew),
        } as typeof options),
        streamSimple: (model, context, options) => provider.streamSimple(model, context, {
          ...options, ...(provider.id === 'openai-codex' ? { transport: 'sse' as const } : {}), fetch: withOpenAiOAuth401Retry(options?.fetch ?? fetch, renew),
        }),
      })
    }
    return runtime
  }

  async providers(owner: string): Promise<PiProviderInfo[]> {
    return (await this.runtime(owner)).getProviders().flatMap(provider => {
      const apiKey = !!provider.auth.apiKey?.login && !hostDependentProviders.has(provider.id)
      const deviceCode = deviceProviders.has(provider.id) && !!provider.auth.oauth
      return apiKey || deviceCode ? [{ id: provider.id, apiKey, deviceCode }] : []
    }).sort((a, b) => a.id.localeCompare(b.id))
  }

  async testKey(owner: string, provider: string) {
    const credentials = this.credentials(owner)
    if ((await credentials.read(provider))?.type !== 'api_key') throw new Error('No saved API key')
    const runtime = await this.runtime(owner)
    const auth = await runtime.getAuth(provider)
    const model = (await runtime.getAvailable(provider)).find(model => model.input.includes('text'))
    if (!model || !auth?.auth.apiKey || auth.source !== 'stored credential') throw new Error('No usable API key model')
    const result = await runtime.completeSimple(model, { messages: [
      { role: 'user', content: 'Reply OK.', timestamp: Date.now() },
    ] }, { signal: AbortSignal.timeout(30000), maxTokens: 16, apiKey: auth.auth.apiKey,
      headers: auth.auth.headers, env: auth.env })
    if (result.stopReason === 'error' || result.stopReason === 'aborted') throw new Error('API key test failed')
  }

  async catalog(owner: string): Promise<ModelCatalog> {
    const models: ModelCatalog['models'] = []
    try {
      const runtime = await this.runtime(owner)
      const connected = await this.credentials(owner).list()
      if (connected.length && process.env.PI_OFFLINE === undefined) {
        let refresh = this.refreshed.get(runtime)
        if (!refresh) {
          refresh = runtime.refresh({ allowNetwork: true, providers: connected.map(c => c.providerId), signal: AbortSignal.timeout(15000) })
            .catch(() => undefined)
          this.refreshed.set(runtime, refresh)
        }
        await refresh
      }
      for (const { providerId } of connected) {
        try {
          const auth = await runtime.getAuth(providerId)
          if (!auth?.auth.apiKey || !['stored credential', 'OAuth'].includes(auth.source ?? '')) continue
          for (const model of await runtime.getAvailable(providerId)) {
            models.push({ provider: model.provider, id: model.id, thinkingLevels: getSupportedThinkingLevels(model) })
          }
        } catch { /* No fallback to a host credential. */ }
      }
    } catch { return { models: [], message: 'Unable to load Pi credentials.' } }
    models.sort((a, b) => (a.provider + '/' + a.id).localeCompare(b.provider + '/' + b.id))
    return { models, message: models.length ? null : 'Connect a Pi credential in Settings to discover available models.' }
  }
}
