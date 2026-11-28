import type { StoryDiff } from './story-inspector'
import type { CreativeMode, ThreadView } from './turn-service'

const url = (threadId: string) => '/api/threads/' + encodeURIComponent(threadId) + '/turn'
async function check(response: Response) {
  if (!response.ok) throw Object.assign(new Error((await response.text()) || 'Thread request failed'), { status: response.status })
  return response
}

export async function getThreadView(threadId: string, includeHistory = false, signal?: AbortSignal): Promise<ThreadView> {
  return (await check(await fetch(url(threadId) + (includeHistory ? '?history=1' : ''), { signal }))).json()
}
export type TurnRequest = { objective: string; mode: CreativeMode }
  | { action: 'steer'; message: string }
  | { action: 'pause' | 'cancel' }

export async function postTurn(threadId: string, input: TurnRequest) {
  await check(await fetch(url(threadId), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) }))
}

export async function postResume(threadId: string, input: { checkpointId: string; rewind?: boolean; response?: import('@noveltea/engine').ResumeTurnInput['response'] }) {
  await check(await fetch(url(threadId), { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) }))
}
export async function getStagedDiff(threadId: string, checkpointId: string): Promise<StoryDiff> {
  return (await check(await fetch(url(threadId) + '?stagedDiff=' + encodeURIComponent(checkpointId)))).json()
}

export async function postFork(threadId: string, checkpointId: string, title: string): Promise<{ threadId: string }> {
  return (await check(await fetch(url(threadId), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'fork', checkpointId, title }) }))).json()
}
