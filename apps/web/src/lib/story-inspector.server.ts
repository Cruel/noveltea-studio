import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { promisify } from 'node:util'
import { runNovelteaNarrative, type ThreadKey, type ThreadInspection } from '@noveltea/engine'
import type { StoryRepoManager } from './story-repo.server'
import type { Catalog, StoryDiff, StoryRecord, StoryContext, StoryCheckpoint, StoryHistoryPage } from './story-inspector'
import { StudioClientError } from './session.server'

const exec = promisify(execFile)
const SHA = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/
const MAX_BLOB = 512 * 1024
const MAX_SNAPSHOT = 32 * 1024 * 1024
const safePath = (path: string) => path.length > 0 && path.length <= 1024 && !/[\x00-\x1f\x7f\uFFFD]/.test(path) && !path.includes('\\') &&
  path.split('/').every(p => p && p !== '.' && p !== '..' && !p.startsWith('.'))
const markdownPath = (path: string) => safePath(path) && path.endsWith('.md')

type Entry = { path: string; size: number; oid: string }
type NativeRecord = { path: string; metadata: { id?: string; type?: string; title?: string; status?: string } }
type NativeValidation = {
  success: boolean; catalog?: { records: NativeRecord[] }
  diagnostics: Catalog['diagnostics']
  readiness?: { design?: { stages?: Record<string, { minimum: string }> }; approved?: { stages?: Record<string, { minimum: string }> } }
}
type NativeMetrics = { metrics?: { contentFootprint?: { totalWordCount: number; authoredContent: { id: string; path: string; wordCount: number }[] }; routes?: Catalog['routes'] } }

function gitEnv() {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' }
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_PREFIX', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_EXTERNAL_DIFF']) delete (env as NodeJS.ProcessEnv)[key]
  return env
}

class RevisionReader {
  constructor(readonly cwd: string, readonly subdir: string) {}
  async git(...args: string[]) {
    return (await exec('git', ['--literal-pathspecs', ...args], { cwd: this.cwd, env: gitEnv(), maxBuffer: 16 * 1024 * 1024, timeout: 30_000 })).stdout
  }
  get scope() { return this.subdir || '.' }
  relative(path: string) {
    return this.subdir ? path.startsWith(this.subdir + '/') ? path.slice(this.subdir.length + 1) : '' : path
  }
  async entries(revision: string): Promise<Entry[]> {
    const raw = await this.git('ls-tree', '-r', '-l', '-z', revision, '--', this.scope)
    return raw.split('\0').filter(Boolean).flatMap(line => {
      const tab = line.indexOf('\t')
      const [mode, kind, oid, bytes] = line.slice(0, tab).trim().split(/\s+/)
      const path = this.relative(line.slice(tab + 1))
      return kind === 'blob' && /^100[0-7]{3}$/.test(mode!) && SHA.test(oid!) && markdownPath(path)
        ? [{ path, oid: oid!, size: Number(bytes) }] : []
    })
  }
  async blob(entry: Entry) {
    if (entry.size > MAX_BLOB) throw new StudioClientError(413, 'Story file exceeds the inspector size limit')
    return this.git('cat-file', 'blob', entry.oid)
  }
  async withSnapshot<T>(revision: string, fn: (root: string, entries: Entry[]) => Promise<T>) {
    const entries = await this.entries(revision)
    if (entries.length > 10000 || entries.reduce((sum, e) => sum + e.size, 0) > MAX_SNAPSHOT)
      throw new StudioClientError(413, 'Story exceeds the inspector snapshot limit')
    const root = await mkdtemp(join(tmpdir(), 'studio-inspector-'))
    try {
      // Materialize only regular Git blobs. Never follow repository symlinks,
      // checkout hooks, filters or mutable worktree files.
      for (let i = 0; i < entries.length; i += 16) {
        await Promise.all(entries.slice(i, i + 16).map(async entry => {
          const path = join(root, entry.path)
          await mkdir(dirname(path), { recursive: true })
          await writeFile(path, await this.blob(entry), { flag: 'wx' })
        }))
      }
      return await fn(root, entries)
    } finally { await rm(root, { recursive: true, force: true }) }
  }
  async changed(base: string | null, revision: string) {
    const args = base ? ['diff', '--name-only', '--no-renames', '-z', base, revision] :
      ['diff-tree', '--root', '-r', '--no-commit-id', '--name-only', '--no-renames', '-z', revision]
    return (await this.git(...args, '--', this.scope)).split('\0').map(path => this.relative(path)).filter(safePath)
  }
  async parent(revision: string) {
    const [, parent] = (await this.git('rev-list', '--parents', '-n', '1', revision)).trim().split(' ')
    return parent ?? null
  }
  async history(revision: string, offset: number): Promise<StoryHistoryPage> {
    const pageSize = 100
    const result = await this.git('log', '--first-parent', '--skip=' + offset, '-n', String(pageSize + 1), '--format=%H%x00%s%x00', revision)
    const fields = result.split('\0')
    const commits: StoryHistoryPage['commits'] = []
    for (let i = 0; i + 1 < fields.length; i += 2) {
      const sha = fields[i]!.trim()
      if (SHA.test(sha)) commits.push({ sha, subject: fields[i + 1]! })
    }
    return { commits: commits.slice(0, pageSize), nextOffset: commits.length > pageSize ? offset + pageSize : null }
  }
  async diff(base: string | null, revision: string): Promise<StoryDiff> {
    const paths = await this.changed(base, revision)
    if (paths.length > 10000) throw new StudioClientError(413, 'Story diff exceeds the inspector file limit')
    const files = []
    let bytes = 0
    for (const path of paths) {
      const repoPath = this.subdir ? this.subdir + '/' + path : path
      const args = base ? ['diff', base, revision] : ['show', '--format=', '--root', revision]
      const patch = await this.git(...args, '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--', repoPath)
      bytes += Buffer.byteLength(patch)
      if (bytes > MAX_SNAPSHOT) throw new StudioClientError(413, 'Story diff exceeds the inspector size limit')
      files.push({ path, patch })
    }
    return { revision, base, files }
  }
}

async function native<T>(root: string, subcommand: 'validate' | 'metrics' | 'context', args: string[] = []): Promise<T> {
  const result = await runNovelteaNarrative({ subcommand, args }, { storyRoot: root, maxOutputBytes: 16 * 1024 * 1024 })
  if (result.truncated) throw new Error('Native Story inspector response exceeds the limit')
  const value = JSON.parse(result.stdout)
  if (value.protocolVersion !== 1 || value.exitCode !== result.exitCode || !Array.isArray(value.diagnostics))
    throw new Error('Invalid native Story inspector response')
  return value as T
}
const stages = (view?: { stages?: Record<string, { minimum: string }> }) =>
  Object.fromEntries(Object.entries(view?.stages ?? {}).map(([key, stage]) => [key, stage.minimum]))

/** All revisions come from the authorized Thread, never from a caller's Git ref.
 * Historical selection must be on its first-parent commit lineage. */
export class StoryInspectorService {
  private readonly catalogs = new Map<string, Promise<Omit<Catalog, 'milestoneIds'>>>()
  constructor(private readonly repos: Pick<StoryRepoManager, 'resolveThread'>,
    private readonly inspect: (key: ThreadKey, includeHistory?: boolean) => Promise<ThreadInspection | null>) {}
  private async source(key: ThreadKey) {
    const { thread, story } = await this.repos.resolveThread(key.ownerId, key.threadId)
    const reader = new RevisionReader(thread.worktreePath, story.storySubdir)
    const inspection = await this.inspect(key)
    const commitSha = inspection?.commitSha ?? (await reader.git('rev-parse', '--verify', 'HEAD^{commit}')).trim()
    const draftSha = inspection?.draftSha ?? null
    if (!SHA.test(commitSha) || (draftSha && !SHA.test(draftSha))) throw new Error('Invalid Thread revision')
    return { key, reader, commitSha, draftSha, revision: draftSha ?? commitSha, inspection }
  }
  private async select(source: Awaited<ReturnType<StoryInspectorService['source']>>, revision?: string) {
    const selected = revision ?? source.revision
    if (!SHA.test(selected)) throw new StudioClientError(400, 'Invalid Story revision')
    if (selected === source.draftSha) return { revision: selected, base: source.commitSha }
    if (selected === source.commitSha) return { revision: selected, base: await source.reader.parent(selected) }
    // Rewound and superseded drafts/commits are only authorized by this
    // Thread's durable Checkpoints, not by possession of a Git object ID.
    const history = await this.inspect(source.key, true)
    const draft = history?.checkpoints?.find(c => c.draftSha === selected && c.commitSha && SHA.test(c.commitSha))
    if (draft?.commitSha) return { revision: selected, base: draft.commitSha }
    if (history?.checkpoints?.some(c => c.commitSha === selected))
      return { revision: selected, base: await source.reader.parent(selected) }
    const commits = await source.reader.git('rev-list', '--first-parent', source.commitSha)
    if (!commits.split('\n').includes(selected)) throw new StudioClientError(404, 'Revision is not in this Thread history')
    return { revision: selected, base: await source.reader.parent(selected) }
  }
  async history(key: ThreadKey, commitSha: string, offset: number): Promise<StoryHistoryPage> {
    if (!Number.isSafeInteger(offset) || offset < 0) throw new StudioClientError(400, 'Invalid history offset')
    const source = await this.source(key)
    // The pagination anchor is the authorized current committed revision,
    // not an arbitrary Git object. A new head starts a fresh query.
    if (commitSha !== source.commitSha) throw new StudioClientError(409, 'Thread revision changed; reload history')
    return source.reader.history(commitSha, offset)
  }
  async catalog(key: ThreadKey): Promise<Catalog> {
    const { reader, revision, commitSha, draftSha, inspection } = await this.source(key)
    const cacheKey = JSON.stringify([key.ownerId, key.threadId, commitSha, draftSha])
    let pending = this.catalogs.get(cacheKey)
    if (!pending) {
      pending = this.readCatalog(reader, revision, commitSha, draftSha)
      this.catalogs.set(cacheKey, pending)
      if (this.catalogs.size > 8) this.catalogs.delete(this.catalogs.keys().next().value!)
      void pending.catch(() => { if (this.catalogs.get(cacheKey) === pending) this.catalogs.delete(cacheKey) })
    }
    return { ...await pending, milestoneIds: inspection?.status === 'active' ? inspection.activeUnits.flatMap(u => u.milestone ? [u.milestone.id] : []) : [] }
  }
  private async readCatalog(reader: RevisionReader, revision: string, commitSha: string, draftSha: string | null): Promise<Omit<Catalog, 'milestoneIds'>> {
    return reader.withSnapshot(revision, async (root, entries) => {
      const [validation, metrics, stagedPaths, verifiedPaths] = await Promise.all([
        native<NativeValidation>(root, 'validate', ['--readiness']),
        native<NativeMetrics>(root, 'metrics'),
        draftSha ? reader.changed(commitSha, draftSha) : [],
        reader.parent(commitSha).then(parent => reader.changed(parent, commitSha)),
      ])
      if (!validation.catalog || !Array.isArray(validation.catalog.records)) throw new Error('Native CLI did not return a Story catalog')
      const indexed = new Set(entries.map(e => e.path))
      const content = new Map(metrics.metrics?.contentFootprint?.authoredContent.map(e => [e.path, e.wordCount]) ?? [])
      const records: StoryRecord[] = validation.catalog.records.flatMap(({ path, metadata }) =>
        indexed.has(path) && metadata?.id && metadata.type ? [{ id: metadata.id, type: metadata.type, title: metadata.title ?? metadata.id,
          status: metadata.status ?? 'unknown', path, wordCount: content.get(path) }] : [])
      return { revision, commitSha, draftSha, records, files: entries.map(({ path, size }) => ({ path, size, wordCount: content.get(path) })),
        diagnostics: validation.diagnostics.map(({ code, message, path }) => ({ code, message, ...(path && indexed.has(path) ? { path } : {}) })),
        valid: validation.success, readiness: stages(validation.readiness?.design), approvedReadiness: stages(validation.readiness?.approved),
        totalWordCount: metrics.metrics?.contentFootprint?.totalWordCount ?? null,
        routes: (metrics.metrics?.routes ?? []).map(({ id, wordCount, totalMinutes }) => ({ id, wordCount, totalMinutes })),
        stagedPaths, verifiedPaths }
    })
  }
  async file(key: ThreadKey, path: string, revision?: string) {
    const source = await this.source(key)
    const { revision: selected } = await this.select(source, revision)
    const entry = (await source.reader.entries(selected)).find(e => e.path === path)
    if (!entry) throw new StudioClientError(404, 'Story file not found')
    return { revision: selected, path, markdown: await source.reader.blob(entry) }
  }
  async checkpoints(key: ThreadKey): Promise<StoryCheckpoint[]> {
    await this.repos.resolveThread(key.ownerId, key.threadId)
    const history = await this.inspect(key, true)
    return (history?.checkpoints ?? []).flatMap(c => c.commitSha && SHA.test(c.commitSha) && (!c.draftSha || SHA.test(c.draftSha)) ?
      [{ checkpointId: c.checkpointId, commitSha: c.commitSha, draftSha: c.draftSha, createdAt: c.createdAt }] : [])
  }
  async stagedDiff(key: ThreadKey, checkpointId: string): Promise<StoryDiff> {
    const source = await this.source(key)
    const { inspection, draftSha, commitSha, reader } = source
    if (!inspection || inspection.checkpointId !== checkpointId || !draftSha ||
        !inspection.pendingAuthorPrompt || !('draftSha' in inspection.pendingAuthorPrompt) ||
        inspection.pendingAuthorPrompt.draftSha !== draftSha)
      throw new StudioClientError(409, 'Staged draft changed; reload before inspecting')
    return reader.diff(commitSha, draftSha)
  }
  async diff(key: ThreadKey, revision?: string) {
    const source = await this.source(key)
    const { revision: selected, base } = await this.select(source, revision)
    return source.reader.diff(base, selected)
  }
  async context(key: ThreadKey, id: string, revision?: string) {
    const source = await this.source(key)
    const { revision: selected } = await this.select(source, revision)
    return source.reader.withSnapshot(selected, async root => {
      const validation = await native<NativeValidation>(root, 'validate')
      if (!validation.catalog?.records.some(record => record.metadata?.id === id)) throw new StudioClientError(404, 'Story record not found')
      return native<StoryContext>(root, 'context', ['--kind', 'review', '--id', id, '--scope', 'related'])
    })
  }
}
