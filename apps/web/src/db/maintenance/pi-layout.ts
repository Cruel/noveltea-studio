// Offline-only legacy Pi layout normalization. No transcript content is rewritten.
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { piSessionPathSegment } from '@noveltea/engine'
import { manifestDigest } from '../migrations/catalog-plan'
import { copyEntry } from './backup'
import { fileManifest } from './git-storage'

function fail(reason: string): never { throw new Error('Maintenance Pi layout: ' + reason) }
type Entry = ReturnType<typeof fileManifest>[number]
const segment = /^[a-zA-Z0-9_-]+-[a-f0-9]{12}$/
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/

function plan(data: string) {
  const root = join(data, 'pi-sessions')
  if (!existsSync(root)) return null
  if (!lstatSync(root).isDirectory()) fail('invalid session root')
  const entries = fileManifest(root)
  const indexed = new Map(entries.map(e => [e.path, e]))
  const moves: { from: string; to: string; directory: string }[] = []
  for (const entry of entries) {
    const parts = entry.path.split('/')
    if (parts.length !== 3 || !parts[2]!.endsWith('.jsonl')) continue
    if (!segment.test(parts[0]!) || !segment.test(parts[1]!) || entry.kind !== 'file' ||
      indexed.get(parts[0]!)?.kind !== 'directory' || indexed.get(parts.slice(0, 2).join('/'))?.kind !== 'directory' ||
      lstatSync(join(root, entry.path)).nlink !== 1) fail('unsafe flat session')
    let header: { type?: unknown; version?: unknown; id?: unknown }
    try { header = JSON.parse(readFileSync(join(root, entry.path), 'utf8').split('\n', 1)[0]!) }
    catch { fail('malformed flat session header') }
    if (!header || header.type !== 'session' || header.version !== 3 || typeof header.id !== 'string' ||
        !uuid.test(header.id) || !parts[2]!.endsWith('_' + header.id + '.jsonl'))
      fail('flat session identity differs from its header')
    const directory = [...parts.slice(0, 2), piSessionPathSegment(header.id)].join('/')
    if (indexed.has(directory)) fail('ambiguous legacy and current logical session')
    const to = directory + '/' + parts[2]
    moves.push({ from: entry.path, to, directory })
    indexed.delete(entry.path)
    indexed.set(directory, { path: directory, mode: 0o700, kind: 'directory', data: '' })
    indexed.set(to, { ...entry, path: to })
  }
  // fileManifest walks directory entries depth-first in lexical name order.
  const ordered: Entry[] = []
  const children = new Map<string, Entry[]>()
  for (const entry of indexed.values()) {
    const parent = entry.path.slice(0, Math.max(0, entry.path.lastIndexOf('/')))
    const list = children.get(parent) ?? []
    list.push(entry); children.set(parent, list)
  }
  function walk(parent: string) {
    for (const entry of (children.get(parent) ?? []).sort((a,b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)) {
      ordered.push(entry)
      if (entry.kind === 'directory') walk(entry.path)
    }
  }
  walk('')
  return { moves, digest: manifestDigest({ mode: lstatSync(root).mode, files: ordered }) }
}

export function expectedPiLayout(data: string): string | null {
  const result = plan(data)
  return result?.moves.length ? result.digest : null
}

export function verifyPiLayout(data: string, digest: string) {
  const root = join(data, 'pi-sessions')
  if (!existsSync(root) || !lstatSync(root).isDirectory() ||
    manifestDigest({ mode: lstatSync(root).mode, files: fileManifest(root) }) !== digest)
    fail('normalized session tree differs from verified source mapping')
}

export function stagePiLayout(data: string, stage: string): string | null {
  const result = plan(data)
  if (!result?.moves.length) return null
  const target = join(stage, 'pi-sessions')
  copyEntry(join(data, 'pi-sessions'), target)
  for (const move of result.moves) {
    mkdirSync(join(target, move.directory), { mode: 0o700 })
    renameSync(join(target, move.from), join(target, move.to))
  }
  verifyPiLayout(stage, result.digest)
  return result.digest
}
