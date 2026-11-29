import { z } from 'zod'
import type { ThreadKey } from '@noveltea/engine'
import type { PublicationService } from './publication.server'
import { commitShaSchema } from './publication-git.server'
import { authError } from './session.server'

const input = z.strictObject({ commitSha: commitShaSchema, confirmProtectedCanon: z.boolean() })
export async function threadPublicationResponse(service: Pick<PublicationService, 'preview' | 'publish'>, key: ThreadKey, request: Request) {
  try {
    if (request.method === 'GET') return Response.json(await service.preview(key), { headers: { 'Cache-Control': 'no-store' } })
    const parsed = input.safeParse(await request.json().catch(() => null))
    if (!parsed.success) return authError(400, 'Invalid Publication request.')
    return Response.json(await service.publish(key, parsed.data), { headers: { 'Cache-Control': 'no-store' } })
  } catch (error) {
    if (error instanceof Response) return error
    // Never return raw Git, native CLI, provider or credential details.
    return authError(500, 'Publication could not be verified. Refresh and retry.')
  }
}
