import { z } from 'zod'
import type { GitAuthorizationService } from './git-authorization.server'
import { authError, StudioClientError } from './session.server'

const id = z.string().min(1).max(200)
const provider = z.enum(['github', 'gitlab'])
const input = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('authorize'), provider, connectionId: id.optional() }),
  z.strictObject({ action: z.literal('use-login'), accountId: id }),
  z.strictObject({ action: z.literal('remove-login'), accountId: id }),
  z.strictObject({ action: z.literal('disconnect'), connectionId: id }),
  z.strictObject({ action: z.literal('rebind'), repositoryId: id, connectionId: id }),
])
const headers = { 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' }
async function readInput(request: Request) {
  const reader = request.body?.getReader()
  if (!reader) throw new Error()
  try {
    const chunks: Uint8Array[] = []
    let size = 0
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      if ((size += value.byteLength) > 8192) throw new Error()
      chunks.push(value)
    }
    return input.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))))
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock() }
}
export async function gitAuthorizationResponse(service: GitAuthorizationService, ownerId: string, request: Request) {
  try {
    if (request.method === 'GET') return Response.json(await service.view(ownerId), { headers })
    if (request.method !== 'POST') return authError(405, 'Method not allowed')
    const data = await readInput(request).catch(() => null)
    if (!data) return authError(400, 'Invalid authorization request')
    switch (data.action) {
      case 'authorize': return Response.json({ url: await service.oauth.start(ownerId, data.provider, data.connectionId) }, { headers })
      case 'use-login': await service.useLogin(ownerId, data.accountId); break
      case 'remove-login': await service.removeLogin(ownerId, data.accountId, request.headers); break
      case 'disconnect': await service.connections.disconnect(ownerId, data.connectionId); break
      case 'rebind': await service.rebind(ownerId, data.repositoryId, data.connectionId); break
    }
    return Response.json(await service.view(ownerId), { headers })
  } catch (error) {
    return error instanceof StudioClientError ? authError(error.status, error.message)
      : error instanceof Response ? error : authError(409, 'Unable to complete Git authorization. Retry in Settings.')
  }
}
export async function gitOAuthCallbackResponse(service: GitAuthorizationService, ownerId: string, request: Request, kind: string) {
  const url = new URL(request.url)
  let result = 'failed'
  try {
    const p = provider.parse(kind)
    if (url.searchParams.getAll('state').length !== 1 || url.searchParams.getAll('code').length > 1) throw new Error()
    await service.oauth.callback(ownerId, p, url.searchParams.get('state')!, url.searchParams.has('error') ? null : url.searchParams.get('code'))
    result = 'connected'
  } catch { /* Never reflect provider errors, authorization codes or state. */ }
  return new Response(null, { status: 303, headers: { ...headers, Location: '/settings?section=git&gitResult=' + result } })
}
