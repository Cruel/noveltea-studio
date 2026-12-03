import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { piSessionPathSegment } from '@noveltea/engine'
import type { Kysely } from 'kysely'
import type { CatalogPlan } from '../migrations/catalog-plan'
import type { ThreadRootMapping } from './checkpoints'
import { verifyRetainedCommit, verifyRetainedRef } from './git-storage'

function fail(reason: string): never { throw new Error('Checkpoint cutover: ' + reason) }
type Dict = Record<string, unknown>
const object = (v: unknown): Dict => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) fail('malformed retained state')
  return v as Dict
}
const segment = (v: unknown) => {
  if (typeof v !== 'string' || !v) fail('invalid retained identity')
  return piSessionPathSegment(v)
}
export function retainedHistory(catalog: CatalogPlan, data: string) {
  const paths = new Map(catalog.evidence.threads.map(t => [t.id, t.sourceWorktreePath]))
  const verified = new Set<string>()
  const sessions = new Map<string, Dict[][]>()
  function once(key: string, check: () => void) {
    if (verified.has(key)) return
    check(); verified.add(key)
  }
  function commit(thread: string, sha: unknown) {
    if (sha == null) return
    const repo = paths.get(thread)
    if (!repo || typeof sha !== 'string') fail('invalid retained commit identity')
    once(JSON.stringify([thread, 'commit', sha]), () => verifyRetainedCommit(repo, sha))
  }
  function ref(thread: string, value: unknown, historical = false) {
    if (value == null) return
    const repo = paths.get(thread)
    if (!repo || typeof value !== 'string') fail('invalid retained ref identity')
    once(JSON.stringify([thread, 'ref', value, historical]), () => verifyRetainedRef(repo, value, historical))
  }
  function session(root: ThreadRootMapping, id: unknown) {
    if (id == null) return []
    return transcriptsAt(join(data, 'pi-sessions', segment(root.ownerId), segment(root.threadId), segment(id)))
  }
  function transcriptsAt(path: string) {
    const known = sessions.get(path)
    if (known) return known
    if (!existsSync(path) || realpathSync(path) !== path || !lstatSync(path).isDirectory()) fail('missing retained Pi session')
    function files(dir: string) {
      if (!existsSync(dir)) return []
      if (realpathSync(dir) !== dir) fail('aliased Pi session directory')
      return readdirSync(dir).filter(n => n.endsWith('.jsonl')).map(n => join(dir, n))
    }
    const active = files(path)
    if (active.length > 1) fail('ambiguous active Pi session')
    const transcripts = [...active, ...files(join(path, 'invalidated'))].map(file => {
      if (!lstatSync(file).isFile()) fail('invalid Pi transcript')
      const entries = readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => object(JSON.parse(line)))
      if (!entries.length || entries[0]!.type !== 'session') fail('invalid Pi session header')
      return entries
    })
    if (!transcripts.length) fail('empty retained Pi session')
    sessions.set(path, transcripts)
    return transcripts
  }
  function reviewer(root: ThreadRootMapping, value: unknown) {
    const r = object(value)
    commit(root.threadId, r.lastReviewedSha)
    session(root, r.sessionId)
  }
  return {
    async sql(db: Kysely<any>) {
      for (const t of await db.selectFrom('threads').select(['id','baseSha','forkedFromCommitSha','branchName']).execute()) {
        commit(t.id, t.baseSha); commit(t.id, t.forkedFromCommitSha); ref(t.id, 'refs/heads/' + t.branchName)
      }
      for (const m of await db.selectFrom('threadMessages').select(['threadId','commitSha']).execute()) commit(m.threadId, m.commitSha)
      for (const p of await db.selectFrom('publications').select(['threadId','headSha']).execute()) commit(p.threadId, p.headSha)
    },
    observe(root: ThreadRootMapping, channel: string, value: unknown) {
      if (channel === '__retained_state__') {
        const state = object(value)
        if (state.plannerSessionId && state.plannerContext) {
          const c = object(state.plannerContext)
          const entries = session(root, state.plannerSessionId)
          if (!entries.some(transcript => transcript.some(e => e.type === 'custom' && e.customType === 'noveltea-planner-boundary' && e.data === c.boundaryId)))
            fail('planner boundary does not belong to retained logical session')
        }
        return
      }
      if (['commitSha','turnBaseSha','draftSha','approvedProtectedDraftSha','approvedFoundationDraftSha','foundationEditorialClearedSha'].includes(channel)) commit(root.threadId, value)
      else if (['branchRef','rescueRef'].includes(channel)) ref(root.threadId, value)
      else if (channel === 'draftRefs') {
        if (!Array.isArray(value)) fail('malformed draft refs')
        for (const v of value) ref(root.threadId, v, true)
      } else if (channel === 'plannerSessionId' || channel === 'writerSessionId') session(root, value)
      else if (channel === 'plannerContext' && value != null) {
        const c = object(value)
        commit(root.threadId, c.commitSha); commit(root.threadId, c.draftSha)
        const base = join(data, 'pi-sessions', segment(root.ownerId), segment(root.threadId))
        if (!existsSync(base) || realpathSync(base) !== base) fail('missing planner session directory')
        const anchor = c.boundaryId
        const found = readdirSync(base).some(id => {
          const directory = join(base, id)
          if (!lstatSync(directory).isDirectory() || !/^[a-zA-Z0-9_-]+$/.test(id)) return false
          return transcriptsAt(directory).some(entries => entries.some(e => e.type === 'custom' && e.customType === 'noveltea-planner-boundary' && e.data === anchor))
        })
        if (!found) fail('missing retained planner boundary')
      } else if (channel === 'reviewEvidenceLedger' && Array.isArray(value)) {
        for (const receipt of value) commit(root.threadId, object(receipt).revision)
      } else if (channel === 'reviewerSessionIds' && value != null) {
        for (const r of Object.values(object(value))) if (r != null) reviewer(root, r)
      } else if (channel === 'lensResults' && Array.isArray(value)) {
        for (const item of value) {
          const r = object(item)
          if (r.reviewerSession) reviewer(root, r.reviewerSession)
          ref(root.threadId, r.rescueRef)
        }
      }
    },
  }
}
