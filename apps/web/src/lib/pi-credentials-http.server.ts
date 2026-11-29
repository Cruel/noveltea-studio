import { z } from 'zod'
import type { PiVault } from './pi-credentials.server'

const provider = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/)
const action = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('save'), provider, key: z.string().min(1).max(8192).refine(key => !!key.trim()) }),
  z.strictObject({ action: z.literal('test'), provider }),
  z.strictObject({ action: z.literal('remove'), provider }),
  z.strictObject({ action: z.literal('connect'), provider }),
  z.strictObject({ action: z.literal('cancel') }),
])
const reply = (value: unknown, status = 200) => Response.json(value, { status, headers: { 'Cache-Control': 'private, no-store' } })

async function input(request: Request) {
  const reader = request.body?.getReader()
  if (!reader) throw new Error()
  let total = 0
  const chunks: Uint8Array[] = []
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > 16384) throw new Error()
      chunks.push(value)
    }
    return action.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))))
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock() }
}

/** ownerId is exclusively derived from the authenticated request by the route. */
export async function piCredentialsResponse(vault: PiVault, ownerId: string, request: Request) {
  const credentials = vault.credentials(ownerId)
  const view = async () => ({
    providers: await vault.providers(ownerId),
    connected: await credentials.list(),
    oauth: vault.logins.view(ownerId),
  })
  try {
    if (request.method === 'GET') return reply(await view())
    if (request.method !== 'POST') return reply({ error: 'Method not allowed' }, 405)
    const data = await input(request).catch(() => null)
    if (!data) return reply({ error: 'Invalid credential request' }, 400)
    if (data.action === 'cancel') vault.logins.cancel(ownerId)
    else if (data.action === 'remove') {
      vault.logins.cancel(ownerId, data.provider)
      await credentials.delete(data.provider)
    } else {
      const provider = (await vault.providers(ownerId)).find(p => p.id === data.provider)
      if (data.action === 'connect') {
        if (!provider?.deviceCode) return reply({ error: 'Unsupported device-code provider' }, 422)
        const oauth = (await vault.runtime(ownerId)).getProvider(data.provider)?.auth.oauth
        if (!oauth) return reply({ error: 'Provider is unavailable' }, 422)
        vault.logins.start(ownerId, data.provider, oauth, credentials)
      } else if (data.action === 'save') {
        if (!provider?.apiKey) return reply({ error: 'Unsupported API-key provider' }, 422)
        vault.logins.cancel(ownerId, data.provider)
        await credentials.modify(data.provider, async () => ({ type: 'api_key', key: data.key.trim() }))
      } else {
        await vault.testKey(ownerId, data.provider)
      }
    }
    return reply(await view())
  } catch {
    return reply({ error: 'Unable to complete credential action. Check provider access and retry.' }, 409)
  }
}
