import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { piSessionPathSegment } from '@noveltea/engine'
import { retainedHistory } from '../src/db/maintenance/retained-history'
import type { CatalogPlan } from '../src/db/migrations/catalog-plan'

test('Pi verifier resolves hashed logical identities and rejects a boundary from another session', async () => {
  const data = await mkdtemp(join(tmpdir(), 'studio-pi-history-'))
  const root = { ownerId: 'owner', threadId: 'thread', oldRoot: '/old/story', newRoot: '/new/story' }
  const catalog = { evidence: { threads: [] } } as unknown as CatalogPlan
  async function transcript(logicalId: string, boundary: string) {
    const dir = join(data, 'pi-sessions', ...[root.ownerId, root.threadId, logicalId].map(piSessionPathSegment))
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'session.jsonl'), JSON.stringify({ type: 'session', cwd: join(dir, '..') }) + '\n' +
      JSON.stringify({ type: 'custom', customType: 'noveltea-planner-boundary', data: boundary }) + '\n')
    return dir
  }
  try {
    const first = await transcript('planner-one', 'one')
    await transcript('planner-two', 'two')
    const state = (boundaryId: string) => ({ plannerSessionId: 'planner-one', plannerContext: { boundaryId } })
    const observer = retainedHistory(catalog, data).observe
    observer(root, 'plannerSessionId', 'planner-one')
    observer(root, 'plannerContext', { boundaryId: 'one' })
    observer(root, '__retained_state__', state('one'))
    assert.throws(() => observer(root, '__retained_state__', state('two')), /does not belong/)
    assert.throws(() => observer(root, 'writerSessionId', 'missing'), /missing retained Pi session/)
    await writeFile(join(first, 'second.jsonl'), '{}')
    assert.throws(() => retainedHistory(catalog, data).observe(root, 'plannerSessionId', 'planner-one'), /ambiguous active Pi session/)
  } finally { await rm(data, { recursive: true, force: true }) }
})

test('offline Pi normalization preserves flat transcripts by exact logical identity and refuses ambiguity', async () => {
  const { stagePiLayout, expectedPiLayout, verifyPiLayout } = await import('../src/db/maintenance/pi-layout')
  const { readFile, stat } = await import('node:fs/promises')
  const data = await mkdtemp(join(tmpdir(), 'studio-pi-layout-'))
  const stage = join(data, 'stage')
  const ownerId = 'owner', threadId = 'thread', id = 'fa5d4a7c-3c5a-4d71-9467-7d621231cbcf'
  const relative = join('pi-sessions', ...[ownerId, threadId].map(piSessionPathSegment))
  const base = join(data, relative)
  const name = '2026-11-30T00-00-00_' + id + '.jsonl'
  const bytes = JSON.stringify({ type: 'session', version: 3, id, cwd: base }) + '\n' +
    JSON.stringify({ type: 'message', message: { content: 'Keep private bytes' } }) + '\n'
  try {
    await mkdir(base, { recursive: true }); await mkdir(stage)
    await writeFile(join(base, name), bytes, { mode: 0o600 })
    const expected = expectedPiLayout(data)
    assert.ok(expected)
    assert.equal(stagePiLayout(data, stage), expected)
    verifyPiLayout(stage, expected)
    const destination = join(stage, relative, piSessionPathSegment(id), name)
    assert.equal(await readFile(destination, 'utf8'), bytes)
    assert.equal((await stat(destination)).mode & 0o777, 0o600)
    assert.equal(await readFile(join(base, name), 'utf8'), bytes)
    const root = { ownerId, threadId, oldRoot: '/old/story', newRoot: '/new/story' }
    const observer = retainedHistory({ evidence: { threads: [] } } as unknown as CatalogPlan, stage).observe
    observer(root, 'writerSessionId', id)
    assert.throws(() => observer(root, '__retained_state__', { plannerSessionId: id, plannerContext: { boundaryId: 'missing' } }), /does not belong/)
    await writeFile(destination, bytes + '\n')
    assert.throws(() => verifyPiLayout(stage, expected), /differs/)
    await mkdir(join(base, piSessionPathSegment(id)))
    assert.throws(() => expectedPiLayout(data), /ambiguous/)
  } finally { await rm(data, { recursive: true, force: true }) }
})
