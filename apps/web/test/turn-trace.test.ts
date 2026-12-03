import { test } from 'node:test'
import assert from 'node:assert/strict'
import { newTrace, projectTrace, settleTrace, readTrace } from '../src/lib/turn-trace'

const key = { ownerId: 'owner', threadId: 'thread' }
test('Trace retains chronological occurrences and bounds untrusted display data', () => {
  let trace = newTrace('segment', 'start')
  for (let i = 0; i < 100; i++) trace = projectTrace(trace, {
    ...key, type: 'node_started', node: 'independent_review', lens: 'continuity',
  })
  trace = projectTrace(trace, { ...key, type: 'draft_snapshotted', draftSha: 'a'.repeat(40),
    changedPaths: ['/home/private/secret', '../secret', 'characters/mara.md'] })
  trace = settleTrace(trace, { status: 'paused', checkpointId: 'checkpoint', commitSha: 'b'.repeat(40),
    usage: { calls: 2, tokens: 30, elapsedMs: 1, costUsd: 0.01 } })
  assert.ok(trace.steps.length <= 64)
  assert.ok(new TextEncoder().encode(JSON.stringify(trace)).length <= 16384)
  assert.ok(trace.omittedSteps > 0 && trace.truncated)
  assert.equal(new Set(trace.steps.map(s => s.seq)).size, trace.steps.length)
  assert.deepEqual(trace.steps.find(s => s.kind === 'draft')?.paths, ['characters/mara.md'])
  assert.doesNotMatch(JSON.stringify(trace), /private|\.\.\/secret/)
  assert.deepEqual(readTrace(JSON.stringify({ trace })), trace)
  assert.equal(readTrace('{"trace":{"steps":[null]}}'), undefined)
})

test('compaction preserves the most recent boundaries even without node chatter', () => {
  let trace = newTrace('segment', 'start')
  trace = projectTrace(trace, { ...key, type: 'checkpoint_committed', commitSha: 'a'.repeat(40), changedPaths: ['characters/mara.md'] })
  for (let i = 0; i < 100; i++) trace = projectTrace(trace, { ...key, type: 'review_completed', reviewRound: i, feedback: [] })
  assert.ok(trace.steps.some(step => step.kind === 'checkpoint'))
  assert.ok(trace.steps.some(step => step.title.endsWith('Round 99')))
  assert.equal(trace.steps[0]?.kind, 'start')
  assert.equal(trace.steps.length, 64)
})

test('Trace distinguishes concurrent review lenses, bounds multibyte payloads and redacts credential-like fields', () => {
  let trace = newTrace('segment', 'start')
  for (const lens of ['continuity', 'fairness', 'voice'] as const)
    trace = projectTrace(trace, { ...key, type: 'node_started', node: 'independent_review', lens })
  trace = projectTrace(trace, { ...key, type: 'node_completed', node: 'independent_review', lens: 'fairness', outcome: 'completed' })
  assert.equal(trace.steps.find(step => step.node === 'independent_review:continuity')?.status, 'running')
  assert.equal(trace.steps.find(step => step.node === 'independent_review:fairness')?.status, 'completed')
  for (let i = 0; i < 20; i++) {
    trace = projectTrace(trace, { ...key, type: 'review_lens_completed', lens: 'voice', feedback: {
      verdict: 'revise', summary: 'Bearer private-token at /home/private/provider.log',
      blockers: Array.from({ length: 6 }, () => '文'.repeat(400)), suggestions: Array.from({ length: 6 }, () => '語'.repeat(400)) } })
  }
  const payload = JSON.stringify({ status: 'paused', usage: trace.usage, rescueRef: null, trace: settleTrace(trace, {
    status: 'paused', checkpointId: 'checkpoint', commitSha: 'c'.repeat(40), usage: trace.usage }) })
  assert.ok(new TextEncoder().encode(payload).length <= 16 * 1024)
  assert.doesNotMatch(payload, /private-token|\/home\/private/)
  assert.ok(trace.truncated)
  assert.ok(trace.omittedSteps > 0)
})

test('settled Trace persists structured outcomes rather than arbitrary model text', () => {
  const secret = 'opaque-dummy-value'
  let trace = newTrace('segment', 'start')
  trace = projectTrace(trace, { ...key, type: 'review_lens_completed', lens: 'voice', feedback: {
    verdict: 'revise', summary: JSON.stringify({ api_key: secret }),
    blockers: ['A blocker ' + secret], suggestions: ['A suggestion ' + secret],
  } })
  assert.match(trace.steps.at(-1)!.details![0]!, /credential redacted/)
  assert.doesNotMatch(trace.steps.at(-1)!.details![0]!, /opaque-dummy-value/)
  const settled = settleTrace(trace, { status: 'completed', checkpointId: 'checkpoint', commitSha: 'a'.repeat(40), usage: trace.usage })
  assert.doesNotMatch(JSON.stringify(settled), /opaque-dummy-value/)
  assert.ok(settled.steps.some(step => step.title === 'Editorial narrative craft: Revise'))
  assert.match(JSON.stringify(settled), /1 blocker/)
  assert.match(JSON.stringify(settled), /1 suggestion/)
})

test('Trace keeps an exact cumulative token partition across progress, stale frames and settlement', () => {
  const first = { calls: 1, tokens: 100, costUsd: 0.01, elapsedMs: 5,
    tokenBreakdown: { input: 10, cacheRead: 80, cacheWrite: 5, output: 5 } }
  const next = { calls: 2, tokens: 220, costUsd: 0.02, elapsedMs: 10,
    tokenBreakdown: { input: 30, cacheRead: 170, cacheWrite: 5, output: 15 } }
  let trace = newTrace('partition', 'start')
  for (const total of [first, next, first]) {
    trace = projectTrace(trace, { ...key, type: 'usage_updated', total, delta: first })
  }
  assert.deepEqual(trace.usage, next)
  trace = settleTrace(trace, { status: 'completed', checkpointId: 'checkpoint', commitSha: 'a'.repeat(40), usage: next })
  assert.deepEqual(readTrace(JSON.stringify({ trace }))?.usage, next)
  const legacy = { calls: 3, tokens: 300, costUsd: 0.03, elapsedMs: 15 }
  trace = projectTrace(trace, { ...key, type: 'usage_updated', total: legacy, delta: legacy })
  assert.equal(trace.usage.tokens, 300)
  assert.equal(trace.usage.tokenBreakdown, undefined)
})
