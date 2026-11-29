import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

type Action = { name: string; args?: Record<string, unknown>; before?: () => Promise<void>; after?: () => Promise<void> }

/** A real OpenAI-compatible SSE endpoint, configured via normal local Pi models.json.
 * Each queued action starts a role invocation, followed by a terminal response
 * after the actual Pi tool result. No Studio route or execution seam is replaced. */
export async function localModelFixture(agentDir: string) {
  const actions: Action[] = []
  const failures: string[] = []
  let sequence = 0
  const terminalGates = new Map<string, () => Promise<void>>()
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.url, '/v1/chat/completions')
      assert.equal(req.headers.authorization, 'Bearer studio-fixture')
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      const body = JSON.parse(Buffer.concat(chunks).toString())
      const last = body.messages.at(-1)
      const id = 'chatcmpl-fixture-' + ++sequence
      let action: Action | undefined
      if (last?.role === 'tool') {
        if (/^error|invalid arguments|required property/i.test(String(last.content))) failures.push('Tool result: ' + JSON.stringify(last).slice(0, 1000))
        const after = terminalGates.get(last.tool_call_id)
        terminalGates.delete(last.tool_call_id)
        await after?.()
      } else {
        action = actions.shift()
        assert.ok(action, 'Unexpected model invocation: ' + last?.role)
        assert.ok(body.tools.some((tool: { function: { name: string } }) => tool.function.name === action!.name), 'Missing requested tool ' + action.name)
        await action.before?.()
      }
      if (res.destroyed) return
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
      const frame = (delta: object, finish_reason: string | null = null) => res.write('data: ' + JSON.stringify({
        id, object: 'chat.completion.chunk', created: 1, model: 'scripted', choices: [{ index: 0, delta, finish_reason }],
      }) + '\n\n')
      frame({ role: 'assistant' })
      if (action) {
        if (action.after) terminalGates.set('call_' + sequence, action.after)
        frame({ tool_calls: [{ index: 0, id: 'call_' + sequence, type: 'function', function: { name: action.name, arguments: JSON.stringify(action.args ?? {}) } }] })
        frame({}, 'tool_calls')
      } else {
        frame({ content: 'Done.' })
        frame({}, 'stop')
      }
      res.end('data: [DONE]\n\n')
    } catch (error) {
      failures.push(String(error))
      if (!res.headersSent) res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'Unexpected fixture request' } }))
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  await mkdir(agentDir, { recursive: true })
  await writeFile(join(agentDir, 'models.json'), JSON.stringify({ providers: {
    'studio-fixture': { baseUrl: 'http://127.0.0.1:' + address.port + '/v1', api: 'openai-completions', apiKey: 'studio-fixture',
      models: [{ id: 'scripted', name: 'Scripted fixture', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 8192 }] },
  } }))
  return { actions, failures, async close() { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) } }
}
