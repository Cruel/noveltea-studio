import type { PublicationPreview, PublishRequest } from './publication'

async function request(threadId: string, input?: PublishRequest, signal?: AbortSignal): Promise<PublicationPreview> {
  const response = await fetch('/api/threads/' + encodeURIComponent(threadId) + '/publication', input
    ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) }
    : { signal })
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    throw Object.assign(new Error(typeof body?.error === 'string' ? body.error : 'Publication request failed.'), { status: response.status })
  }
  return response.json()
}
export const getPublicationPreview = (threadId: string, signal?: AbortSignal) => request(threadId, undefined, signal)
export const publishRevision = (threadId: string, input: PublishRequest) => request(threadId, input)
