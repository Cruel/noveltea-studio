import type { CreativeMode, ThreadView } from './turn-service'

const url = (threadId: string) => '/api/threads/' + encodeURIComponent(threadId) + '/turn'
async function check(response: Response) {
  if (!response.ok) throw new Error((await response.text()) || 'Thread request failed')
  return response
}

export async function getThreadView(threadId: string): Promise<ThreadView> {
  return (await check(await fetch(url(threadId)))).json()
}
export async function postTurn(threadId: string, input: { objective: string; mode: CreativeMode }) {
  await check(await fetch(url(threadId), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) }))
}
