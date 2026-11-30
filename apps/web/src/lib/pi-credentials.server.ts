import { getSupportedThinkingLevels, type CredentialStore, type Provider } from '@earendil-works/pi-ai'
import { ModelRuntime } from '@earendil-works/pi-coding-agent'
import { isOwnerPiAuth } from '@noveltea/engine'
import { registerBunOAuthFlows } from '@earendil-works/pi-ai/bun-oauth'
import type { SharedDatabase } from '../db/kysely-connection'
import type { StudioDb } from '../db/migrations/legacy-studio-db'
import { deviceProviders, PiDeviceLogins } from './pi-device-login.server'
import type { PiProviderInfo } from './pi-credentials'
import type { ModelCatalog } from './settings'
import { PiCredentialStore, encryptionKey } from './pi-credential-store.server'
import { withOpenAiOAuth401Retry } from './pi-oauth-fetch'

registerBunOAuthFlows()

// These registry entries depend on additional host-specific configuration or
// SDK credential chains; the single-key vault must never enable them.
const hostDependentProviders = new Set(['amazon-bedrock', 'google-vertex', 'azure-openai-responses', 'azure-openai', 'azure', 'cloudflare-ai-gateway', 'cloudflare-workers-ai', 'radius'])
export class PiVault {
  readonly logins = new PiDeviceLogins()
  private readonly runtimes = new Map<string, Promise<ModelRuntime>>()
  private readonly refreshed = new WeakMap<ModelRuntime, Promise<unknown>>()
  private readonly store: PiCredentialStore

  constructor(db: SharedDatabase<StudioDb>, key: Buffer = encryptionKey()) {
    this.store = new PiCredentialStore(db, key, owner => this.runtimes.delete(owner))
  }

  credentials(owner: string): CredentialStore {
    return this.store.credentials(owner)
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
    const restrictedProviders = runtime.getProviders().map<Provider>(provider => {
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
      if (!['openai', 'openai-codex'].includes(provider.id) || !provider.auth.oauth) return restricted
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
      const retryOptions = <T extends { fetch?: typeof fetch }>(options: T | undefined) => ({
        ...options,
        ...(provider.id === 'openai-codex' ? { transport: 'sse' as const } : {}),
        fetch: withOpenAiOAuth401Retry(options?.fetch ?? fetch, renew),
      })
      return { ...restricted,
        stream: (model, context, options) => provider.stream(model, context, retryOptions(options) as typeof options),
        streamSimple: (model, context, options) => provider.streamSimple(model, context, retryOptions(options)),
      }
    })
    // Pi 1.7 registers each native provider by starting a full catalog refresh.
    // Batch those requests on this private instance, then run one offline
    // refresh only after every owner-auth restriction is installed.
    const refresh = runtime.refresh
    runtime.refresh = async () => ({ aborted: false, errors: new Map() })
    try {
      for (const provider of restrictedProviders) runtime.registerNativeProvider(provider)
    } finally { runtime.refresh = refresh }
    await runtime.refresh({ allowNetwork: false })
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
    if (!model || !isOwnerPiAuth(auth) || auth.source !== 'stored credential') throw new Error('No usable API key model')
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
          if (!isOwnerPiAuth(auth)) continue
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
