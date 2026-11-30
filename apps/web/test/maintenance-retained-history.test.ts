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
