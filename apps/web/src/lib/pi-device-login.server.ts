import type { AuthPrompt, AuthEvent, OAuthAuth, ProviderAuthInteraction } from '@earendil-works/pi-ai'
import type { CredentialStore } from '@earendil-works/pi-ai'
import type { DeviceLogin } from './pi-credentials'

// Kimi, Meta, and xAI initiate device authorization directly without a prompt.
export const deviceProviders = new Set(['openai-codex', 'github-copilot', 'kimi-coding', 'meta', 'radius', 'xai'])
const active = (flow: DeviceLogin) => flow.status === 'starting' || flow.status === 'pending'

/** Only known device-code selection IDs are allowed. No manual codes, arbitrary
 * text, callback links, or provider-supplied error messages cross the boundary. */
export function deviceOnlySelection(provider: string, prompt: AuthPrompt): string {
  if (provider === 'github-copilot' && prompt.type === 'text' && prompt.placeholder === 'company.ghe.com') return ''
  const required = provider === 'openai-codex' ? 'device_code' : provider === 'radius' ? 'device-code' : null
  if (prompt.type === 'select' && required && prompt.options.some(option => option.id === required)) return required
  throw new Error('Only device-code authorization is supported')
}

type Flow = { view: DeviceLogin; abort: AbortController; expires: number }
export class PiDeviceLogins {
  private readonly flows = new Map<string, Flow>()

  view(owner: string): DeviceLogin | null {
    const flow = this.flows.get(owner)
    if (!flow) return null
    if (Date.now() >= flow.expires) { this.cancel(owner); return null }
    return { ...flow.view }
  }

  cancel(owner: string, provider?: string) {
    const flow = this.flows.get(owner)
    if (!flow || (provider && flow.view.provider !== provider)) return
    flow.abort.abort()
    this.flows.delete(owner)
  }

  start(owner: string, provider: string, oauth: OAuthAuth, credentials: CredentialStore) {
    if (!deviceProviders.has(provider)) throw new Error('Unsupported device-code provider')
    for (const [id, flow] of this.flows) if (Date.now() >= flow.expires) this.cancel(id)
    const existing = this.flows.get(owner)
    if (existing && active(existing.view)) throw new Error('A device login is already active')
    if (this.flows.size >= 128 && !existing) throw new Error('Too many device logins')
    const abort = new AbortController()
    const flow: Flow = { view: { provider, status: 'starting' }, abort, expires: Date.now() + 15 * 60_000 }
    this.flows.set(owner, flow)
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(15 * 60_000)])
    const fail = () => {
      flow.view = { provider, status: 'failed' }
      abort.abort()
    }
    const notify = (event: AuthEvent) => {
      if (signal.aborted) return
      if (event.type === 'auth_url') { fail(); return }
      if (event.type !== 'device_code') return
      try {
        const url = new URL(event.verificationUri)
        if (url.protocol !== 'https:' || url.username || url.password ||
            /^(localhost|127\.|0\.|\[)/i.test(url.hostname) || !event.userCode || event.userCode.length > 128) throw new Error()
        flow.view = { provider, status: 'pending', device: { verificationUri: url.href, userCode: event.userCode } }
      } catch { fail() }
    }
    const interaction: ProviderAuthInteraction = {
      signal, notify,
      async prompt(prompt) {
        try { signal.throwIfAborted(); return deviceOnlySelection(provider, prompt) }
        catch { fail(); throw new Error('Only device-code authorization is supported') }
      },
    }
    void (async () => {
      try {
        const value = await oauth.login(interaction, { agentName: 'NovelTea Studio' })
        signal.throwIfAborted()
        if (flow.view.status !== 'pending' || this.flows.get(owner) !== flow) throw new Error()
        await credentials.modify(provider, async () => { signal.throwIfAborted(); return value }, { signal })
        signal.throwIfAborted()
        flow.view = { provider, status: 'connected' }
      } catch { fail() }
    })()
    return this.view(owner)
  }
}
