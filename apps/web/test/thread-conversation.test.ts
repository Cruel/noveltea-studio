import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ThreadMessages } from '../src/db/studio-db'
import { priorConversation, projectConversation } from '../src/lib/thread-conversation'

const message = (id: string, kind: string, body: string, payloadJson: string | null = null): ThreadMessages =>
  ({ id, kind, body, payloadJson, ownerId: 'owner', threadId: 'thread', commitSha: null, createdAt: '2026-12-08T00:00:00.000Z' })

test('projection keeps old and malformed summaries, ignores incomplete replies and deduplicates settlement retries', () => {
  const reply = { id: 'reply-id', body: '**An answer**' }
  const rows = [
    message('old', 'turn_summary', 'Turn completed', '{}'),
    message('bad', 'turn_summary', 'Turn completed', '{invalid'),
    message('paused', 'turn_summary', 'Turn paused', JSON.stringify({ status: 'paused', assistantResponse: reply })),
    message('prompt', 'author_prompt', 'A question'),
    message('summary', 'turn_summary', 'Turn completed', JSON.stringify({ status: 'completed', assistantResponse: reply })),
    message('retry', 'turn_summary', 'Turn completed', JSON.stringify({ status: 'completed', assistantResponse: reply })),
  ]
  assert.deepEqual(projectConversation(rows).map(row => row.id), ['old', 'bad', 'paused', 'prompt', 'summary', 'reply-id', 'retry'])
  assert.deepEqual(priorConversation(rows), [{ role: 'author', content: 'A question' }, { role: 'assistant', content: reply.body }])
})

test('prior conversation is bounded to a recent suffix and excludes internal notices', () => {
  const rows = Array.from({ length: 50 }, (_, i) => message(String(i), 'author_prompt', 'Prompt ' + i))
  assert.equal(priorConversation(rows).length, 40)
  assert.equal(priorConversation(rows)[0]?.content, 'Prompt 10')
  const bounded = priorConversation([...rows, message('big', 'author_prompt', 'x'.repeat(40_000)),
    message('notice', 'system_notice', 'not dialogue')])
  assert.equal(bounded.length, 1)
  assert.equal(bounded[0]?.content.length, 32_000)
  assert.ok(bounded[0]?.content.endsWith('…'))
})
