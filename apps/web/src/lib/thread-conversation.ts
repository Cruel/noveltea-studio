import { z } from 'zod'
import type { ThreadMessages } from '../db/studio-db'

// The reply and execution summary share one durable, idempotent settlement row.
// Project a separate conversational message without changing the storage
// generation's constrained message kinds or duplicating a checkpoint response.
const replySchema = z.object({ status: z.literal('completed'),
  assistantResponse: z.object({ id: z.string().min(1), body: z.string().trim().min(1) }),
})

export function projectConversation(messages: readonly ThreadMessages[]): ThreadMessages[] {
  const seen = new Set<string>()
  return messages.flatMap(message => {
    if (message.kind !== 'turn_summary' || !message.payloadJson) return [message]
    try {
      const reply = replySchema.safeParse(JSON.parse(message.payloadJson))
      if (!reply.success) return [message]
      const { id, body } = reply.data.assistantResponse
      if (seen.has(id)) return [message]
      seen.add(id)
      return [message, { ...message, id, body, kind: 'assistant_message', payloadJson: null, commitSha: null }]
    } catch {
      return [message]
    }
  })
}

// Keep a bounded recent suffix of author-facing conversation, never tool
// transcripts, execution metadata, or old system instructions. The current
// objective is sent separately and is not included in this history.
export function priorConversation(messages: readonly ThreadMessages[]) {
  const result: { role: 'author' | 'assistant'; content: string }[] = []
  let remaining = 32_000
  for (const message of projectConversation(messages).reverse()) {
    const role = message.kind === 'assistant_message' ? 'assistant'
      : ['author_prompt', 'author_response'].includes(message.kind) ? 'author' : null
    if (!role || !message.body.trim()) continue
    if (!remaining || result.length === 40) break
    const content = message.body.length <= remaining
      ? message.body
      : message.body.slice(0, Math.max(0, remaining - 1)) + '…'
    result.push({ role, content })
    remaining -= content.length
  }
  return result.reverse()
}
