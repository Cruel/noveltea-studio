import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { promisify } from 'node:util'
import { runNovelteaNarrative, type ThreadKey, type ThreadInspection } from '@noveltea/engine'
import type { StoryRepoManager } from './story-repo.server'
import { MAX_STORY_FILES, sceneRequestLimit } from './story-inspector'
import type { StoryScenes, StoryRoute, Catalog, GraphScope, StoryDiff, StoryGraph, StoryGraphEdge, StoryGraphRequest, StoryRecord, StoryContext, StoryCheckpoint, StoryHistoryPage } from './story-inspector'
import { StudioClientError } from './session.server'

const exec = promisify(execFile)
const SHA = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/
const MAX_BLOB = 512 * 1024
const MAX_SNAPSHOT = 32 * 1024 * 1024
const MAX_GRAPH_FILES = 128
const MAX_FILE_INCLUSIONS = 256
const MAX_GRAPH_EDGES = 2048
const safePath = (path: string) => path.length > 0 && path.length <= 1024 && !/[\x00-\x1f\x7f\uFFFD]/.test(path) && !path.includes('\\') &&
  path.split('/').every(p => p && p !== '.' && p !== '..' && !p.startsWith('.'))
const markdownPath = (path: string) => safePath(path) && path.endsWith('.md')
const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)

function isNativeEnvelope(value: unknown, expectedExitCode?: number): value is Record<string, unknown> {
  return isPlainObject(value) && value.protocolVersion === 1 &&
    typeof value.exitCode === 'number' && Number.isSafeInteger(value.exitCode) &&
    (expectedExitCode === undefined || value.exitCode === expectedExitCode) && Array.isArray(value.diagnostics)
}

function abortError(signal?: AbortSignal) {
  if (signal?.reason instanceof Error) return signal.reason
  return new DOMException('Request aborted', 'AbortError')
}

export function validateStoryGraphManifest(
  response: unknown,
  catalog: { contractRevision: string; records: readonly StoryRecord[] },
  selectedId: string,
  scope: GraphScope,
  revision: string,
  expectedExitCode?: number,
): StoryGraph {
  const catalogById = new Map(catalog.records.map(record => [record.id, record]))
  if (!catalogById.has(selectedId)) throw new StudioClientError(404, 'Story record not found')
  if (!isNativeEnvelope(response, expectedExitCode) ||
      typeof response.success !== 'boolean' ||
      (response.success ? response.exitCode !== 0 : response.exitCode !== 1) ||
      !isPlainObject(response.manifest)) {
    throw new StudioClientError(409, 'Native Context Manifest returned an invalid protocol envelope.')
  }
  const manifest = response.manifest
  if (typeof manifest.contractRevision !== 'string' || !manifest.contractRevision ||
      manifest.contractRevision !== catalog.contractRevision) {
    throw new StudioClientError(409, 'Native Context Manifest contract revision does not match the validated Story catalog.')
  }
  if (manifest.scope !== scope || !Array.isArray(manifest.files) || !Array.isArray(manifest.unresolved) ||
      !isPlainObject(manifest.bounded)) {
    throw new StudioClientError(409, 'Native Context Manifest is malformed.')
  }
  if (manifest.bounded.truncated === true) {
    throw new StudioClientError(409, scope === 'related'
      ? 'Native Context Manifest was truncated. Switch to Focused scope or choose another record.'
      : 'Native Context Manifest was truncated. Choose another record to inspect its neighborhood.')
  }
  const maxFiles = manifest.bounded.maxFiles
  if (manifest.bounded.truncated !== false || typeof maxFiles !== 'number' ||
      !Number.isSafeInteger(maxFiles) || maxFiles < 1 || maxFiles > MAX_GRAPH_FILES ||
      manifest.files.length > MAX_GRAPH_FILES || manifest.files.length > maxFiles) {
    throw new StudioClientError(409, 'Native Context Manifest exceeds the supported file bounds.')
  }
  const admitted = new Map<string, StoryRecord>()
  const parsedFiles: { id: string; inclusions: unknown[] }[] = []
  for (const rawFile of manifest.files) {
    if (!isPlainObject(rawFile) || typeof rawFile.id !== 'string' || typeof rawFile.path !== 'string' ||
        !markdownPath(rawFile.path) || !Array.isArray(rawFile.inclusions) || rawFile.inclusions.length > MAX_FILE_INCLUSIONS) {
      throw new StudioClientError(409, 'Native Context Manifest contains an invalid or noncanonical Story record.')
    }
    const canonical = catalogById.get(rawFile.id)
    if (!canonical || canonical.path !== rawFile.path || admitted.has(rawFile.id)) {
      throw new StudioClientError(409, 'Native Context Manifest contains an invalid or noncanonical Story record.')
    }
    admitted.set(rawFile.id, canonical)
    parsedFiles.push({ id: rawFile.id, inclusions: rawFile.inclusions })
  }
  if (!admitted.has(selectedId)) {
    throw new StudioClientError(409, 'Native Context Manifest omitted the requested Story record.')
  }
  const edges = new Map<string, StoryGraphEdge>()
  for (const file of parsedFiles) {
    for (const rawInclusion of file.inclusions) {
      if (!isPlainObject(rawInclusion) || typeof rawInclusion.code !== 'string' ||
          !/^[a-z][a-z0-9-]*$/.test(rawInclusion.code) ||
          typeof rawInclusion.sourceId !== 'string' || typeof rawInclusion.targetId !== 'string') {
        throw new StudioClientError(409, 'Native Context Manifest has invalid relationship evidence.')
      }
      if (rawInclusion.sourceId === rawInclusion.targetId) continue
      if (!admitted.has(rawInclusion.sourceId) || !admitted.has(rawInclusion.targetId)) continue
      const edgeKey = JSON.stringify([rawInclusion.sourceId, rawInclusion.targetId, rawInclusion.code])
      if (!edges.has(edgeKey)) {
        if (edges.size >= MAX_GRAPH_EDGES) {
          throw new StudioClientError(413, 'Story relationship evidence exceeds the 2048-edge graph limit.')
        }
        edges.set(edgeKey, { source: rawInclusion.sourceId, target: rawInclusion.targetId, code: rawInclusion.code })
      }
    }
  }
  return { revision, selectedId, scope, maxFiles, records: [...admitted.values()], edges: [...edges.values()] }
}

type Entry = { path: string; size: number; oid: string }
type NativeRecord = { path: string; metadata: Partial<Pick<StoryRecord,
  'id' | 'type' | 'title' | 'status' | 'arcs' | 'events' | 'fulfillment' | 'participants' | 'consequences'>> & { steps?: unknown } }
type NativeChronology = { id: string; path: string; chronologyLayer: number | null }
type NativeRoute = Omit<StoryRoute, 'choiceOutcomes'> & {
  state: { predicate: { kind: string; choice_point?: string }; value: unknown }[]
}
type NativeValidation = {
  success: boolean; catalog?: { contractRevision?: string; records: NativeRecord[]; coverage?: { eventProgress?: NativeChronology[] } }
  diagnostics: Catalog['diagnostics']
  readiness?: { design?: { stages?: Record<string, { minimum: string }> }; approved?: { stages?: Record<string, { minimum: string }> } }
}
type NativeMetrics = { metrics?: {
  contentFootprint?: { totalWordCount: number; authoredContent: (NativeChronology & { path: string; wordCount: number; events: string[] })[] }
  milestones?: NativeChronology[]; routes?: NativeRoute[]
} }

function gitEnv() {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1' }
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_PREFIX', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_EXTERNAL_DIFF']) delete (env as NodeJS.ProcessEnv)[key]
  return env
}

class RevisionReader {
  constructor(readonly cwd: string, readonly subdir: string) {}
  async gitWithSignal(signal: AbortSignal | undefined, ...args: string[]) {
    if (signal?.aborted) throw abortError(signal)
    return (await exec('git', ['--literal-pathspecs', ...args], { cwd: this.cwd, env: gitEnv(), maxBuffer: 16 * 1024 * 1024, timeout: 30_000, signal })).stdout
  }
  async git(...args: string[]) {
    return this.gitWithSignal(undefined, ...args)
  }
  get scope() { return this.subdir || '.' }
  relative(path: string) {
    return this.subdir ? path.startsWith(this.subdir + '/') ? path.slice(this.subdir.length + 1) : '' : path
  }
  async entries(revision: string, signal?: AbortSignal): Promise<Entry[]> {
    const raw = await this.gitWithSignal(signal, 'ls-tree', '-r', '-l', '-z', revision, '--', this.scope)
    return raw.split('\0').filter(Boolean).flatMap(line => {
      const tab = line.indexOf('\t')
      const [mode, kind, oid, bytes] = line.slice(0, tab).trim().split(/\s+/)
      const path = this.relative(line.slice(tab + 1))
      return kind === 'blob' && /^100[0-7]{3}$/.test(mode!) && SHA.test(oid!) && markdownPath(path)
        ? [{ path, oid: oid!, size: Number(bytes) }] : []
    })
  }
  async blob(entry: Entry, signal?: AbortSignal) {
    if (entry.size > MAX_BLOB) throw new StudioClientError(413, 'Story file exceeds the inspector size limit')
    return this.gitWithSignal(signal, 'cat-file', 'blob', entry.oid)
  }
  async scenes(revision: string, paths: string[]): Promise<StoryScenes> {
    const indexed = new Map((await this.entries(revision)).map(entry => [entry.path, entry]))
    const entries = paths.map(path => {
      const entry = indexed.get(path)
      if (!entry) throw new StudioClientError(404, 'Story file not found')
      if (entry.size > MAX_BLOB) throw new StudioClientError(413, 'Story file exceeds the inspector size limit')
      return entry
    })
    const bytes = entries.reduce((sum, entry) => sum + entry.size, 0)
    if (bytes > MAX_SNAPSHOT) throw new StudioClientError(413, 'Story exceeds the inspector snapshot limit')
    if (!entries.length) return { revision, scenes: [] }
    // Only verified object IDs enter the batch protocol. Git's byte-counted
    // framing handles arbitrary Markdown (including newlines and NULs).
    const output = await new Promise<Buffer>((resolve, reject) => {
      const child = execFile('git', ['cat-file', '--batch'], {
        cwd: this.cwd, env: gitEnv(), encoding: 'buffer', timeout: 30_000,
        maxBuffer: bytes + entries.length * 128,
      }, (error, stdout) => error ? reject(error) : resolve(stdout))
      child.stdin!.on('error', reject)
      child.stdin!.end(entries.map(entry => entry.oid).join('\n') + '\n')
    })
    let offset = 0
    const scenes = entries.map(entry => {
      const end = output.indexOf(10, offset)
      if (end < 0 || output.toString('ascii', offset, end) !== entry.oid + ' blob ' + entry.size ||
          output[end + 1 + entry.size] !== 10)
        throw new StudioClientError(409, 'Invalid Story blob response')
      const markdown = output.toString('utf8', end + 1, end + 1 + entry.size)
      offset = end + 2 + entry.size
      return { path: entry.path, markdown }
    })
    if (offset !== output.length) throw new StudioClientError(409, 'Invalid Story blob response')
    return { revision, scenes }
  }
  async withSnapshot<T>(revision: string, fn: (root: string, entries: Entry[]) => Promise<T>, signal?: AbortSignal) {
    const entries = await this.entries(revision, signal)
    if (entries.length > MAX_STORY_FILES || entries.reduce((sum, e) => sum + e.size, 0) > MAX_SNAPSHOT)
      throw new StudioClientError(413, 'Story exceeds the inspector snapshot limit')
    const root = await mkdtemp(join(tmpdir(), 'studio-inspector-'))
    try {
      // Materialize only regular Git blobs. Never follow repository symlinks,
      // checkout hooks, filters or mutable worktree files.
      for (let i = 0; i < entries.length; i += 16) {
        if (signal?.aborted) throw abortError(signal)
        await Promise.all(entries.slice(i, i + 16).map(async entry => {
          const path = join(root, entry.path)
          await mkdir(dirname(path), { recursive: true })
          await writeFile(path, await this.blob(entry, signal), { flag: 'wx' })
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

async function native<T>(root: string, subcommand: 'validate' | 'metrics' | 'context', args: string[] = [], signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) throw abortError(signal)
  const result = await runNovelteaNarrative({ subcommand, args }, { storyRoot: root, maxOutputBytes: 16 * 1024 * 1024, signal })
  if (result.truncated) throw new Error('Native Story inspector response exceeds the limit')
  const value = JSON.parse(result.stdout)
  if (!isNativeEnvelope(value, result.exitCode))
    throw new Error('Invalid native Story inspector response')
  return value as T
}
const stages = (view?: { stages?: Record<string, { minimum: string }> }) =>
  Object.fromEntries(Object.entries(view?.stages ?? {}).map(([key, stage]) => [key, stage.minimum]))
const stringArray = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === 'string')
const fulfillmentLinks = (value: unknown): value is { any_of: string[][] } =>
  isPlainObject(value) && Array.isArray(value.any_of) && value.any_of.every(stringArray)
const canonicalRecords = (records: readonly NativeRecord[], indexed: ReadonlySet<string>, wordCounts?: ReadonlyMap<string, number>): StoryRecord[] =>
  records.flatMap(({ path, metadata }) =>
    indexed.has(path) && metadata?.id && metadata.type
      ? [{ id: metadata.id, type: metadata.type, title: metadata.title ?? metadata.id, status: metadata.status ?? 'unknown', path,
        ...(stringArray(metadata.arcs) ? { arcs: metadata.arcs } : {}),
        ...(stringArray(metadata.events) ? { events: metadata.events } : {}),
        ...(fulfillmentLinks(metadata.fulfillment) ? { fulfillment: { any_of: metadata.fulfillment.any_of } } : {}),
        ...(stringArray(metadata.participants) ? { participants: metadata.participants } : {}),
        ...(stringArray(metadata.consequences) ? { consequences: metadata.consequences } : {}),
        ...(metadata.type === 'event' && Array.isArray(metadata.steps) ? { hasBranchAlternatives: metadata.steps.some(step =>
          isPlainObject(step) && Array.isArray(step.branches) && step.branches.length > 1) } : {}),
        ...(wordCounts ? { wordCount: wordCounts.get(path) } : {}) }]
      : [])

// Reorder only the slots occupied by each native chronological record type.
// Other record types keep their existing catalog order; no progression is
// inferred from metadata or from layers in Studio.
function chronologicalRecords(records: StoryRecord[], validation: NativeValidation, metrics: NativeMetrics): StoryRecord[] {
  const sequences = [
    ['event', validation.catalog?.coverage?.eventProgress],
    ['milestone', metrics.metrics?.milestones],
    ['authored-content', metrics.metrics?.contentFootprint?.authoredContent],
  ] as const
  for (const [type, sequence] of sequences) {
    const nativeOrder = new Map((sequence ?? []).map((item, index) => [item.path, { item, index }]))
    const ordered = records.filter(record => record.type === type).map(record => {
      const native = nativeOrder.get(record.path)
      return native?.item.id === record.id
        ? { record: { ...record, chronologyLayer: native.item.chronologyLayer }, index: native.index }
        : { record, index: Infinity }
    }).sort((a, b) => a.index - b.index)
    let index = 0
    records = records.map(record => record.type === type ? ordered[index++]!.record : record)
  }
  return records
}

function projectRoutes(routes: NativeRoute[], records: StoryRecord[]): StoryRoute[] {
  const titles = new Map(records.filter(record => record.type === 'choice-point').map(record => [record.id, record.title]))
  return routes.map(({ id, wordCount, totalMinutes, completedEvents, chosenBranches, milestones, authoredContentIds, state }) => ({
    id, wordCount, totalMinutes, completedEvents, chosenBranches, authoredContentIds,
    milestones: milestones.map(({ milestoneId, alternative, events }) => ({ milestoneId, alternative, events })),
    choiceOutcomes: state.flatMap(({ predicate, value }) => {
      if (predicate.kind !== 'outcome' || !predicate.choice_point || typeof value !== 'string') return []
      const title = titles.get(predicate.choice_point) ?? predicate.choice_point
      return [{ choicePointId: predicate.choice_point, title, outcome: value, summary: title + ': ' + value.replace(/[-_]+/g, ' ') }]
    }),
  }))
}

type GraphCacheEntry = { promise: Promise<StoryGraph>; controller: AbortController; waiters: number; settled: boolean }

/** All revisions come from the authorized Thread, never from a caller's Git ref.
 * Historical selection must be on its first-parent commit lineage. */
export class StoryInspectorService {
  private readonly catalogs = new Map<string, Promise<Omit<Catalog, 'milestoneIds'>>>()
  private readonly graphs = new Map<string, GraphCacheEntry>()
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
    if (selected === source.draftSha) return { revision: selected, base: source.commitSha, isDraft: true }
    if (selected === source.commitSha) return { revision: selected, base: await source.reader.parent(selected) }
    // Rewound and superseded drafts/commits are only authorized by this
    // Thread's durable Checkpoints, not by possession of a Git object ID.
    const history = await this.inspect(source.key, true)
    const draft = history?.checkpoints?.find(c => c.draftSha === selected && c.commitSha && SHA.test(c.commitSha))
    if (draft?.commitSha) return { revision: selected, base: draft.commitSha, isDraft: true }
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
  async catalog(key: ThreadKey, requestedRevision?: string): Promise<Catalog> {
    const source = await this.source(key)
    const { reader, inspection } = source
    const selected = requestedRevision ? await this.select(source, requestedRevision) : undefined
    const revision = selected?.revision ?? source.revision
    const commitSha = selected ? (selected.isDraft ? selected.base! : selected.revision) : source.commitSha
    const draftSha = selected ? (selected.isDraft ? selected.revision : null) : source.draftSha
    const cacheKey = JSON.stringify([key.ownerId, key.threadId, commitSha, draftSha])
    let pending = this.catalogs.get(cacheKey)
    if (!pending) {
      pending = this.readCatalog(reader, revision, commitSha, draftSha)
      this.catalogs.set(cacheKey, pending)
      if (this.catalogs.size > 8) this.catalogs.delete(this.catalogs.keys().next().value!)
      void pending.catch(() => { if (this.catalogs.get(cacheKey) === pending) this.catalogs.delete(cacheKey) })
    }
    return { ...await pending, milestoneIds: revision === source.revision && inspection?.status === 'active' ? inspection.activeUnits.flatMap(u => u.milestone ? [u.milestone.id] : []) : [] }
  }
  private async readCatalog(reader: RevisionReader, revision: string, commitSha: string, draftSha: string | null): Promise<Omit<Catalog, 'milestoneIds'>> {
    return reader.withSnapshot(revision, async (root, entries) => {
      const [validation, metrics, stagedPaths, verifiedPaths] = await Promise.all([
        native<NativeValidation>(root, 'validate', ['--full', '--readiness']),
        native<NativeMetrics>(root, 'metrics', ['--full']),
        draftSha ? reader.changed(commitSha, draftSha) : [],
        reader.parent(commitSha).then(parent => reader.changed(parent, commitSha)),
      ])
      if (!validation.catalog || !Array.isArray(validation.catalog.records)) throw new Error('Native CLI did not return a Story catalog')
      const indexed = new Set(entries.map(e => e.path))
      const content = new Map(metrics.metrics?.contentFootprint?.authoredContent.map(e => [e.path, e.wordCount]) ?? [])
      const records = chronologicalRecords(canonicalRecords(validation.catalog.records, indexed, content), validation, metrics)
      return { revision, commitSha, draftSha, records, files: entries.map(({ path, size }) => ({ path, size, wordCount: content.get(path) })),
        diagnostics: validation.diagnostics.map(({ code, message, path }) => ({ code, message, ...(path && indexed.has(path) ? { path } : {}) })),
        valid: validation.success, readiness: stages(validation.readiness?.design), approvedReadiness: stages(validation.readiness?.approved),
        totalWordCount: metrics.metrics?.contentFootprint?.totalWordCount ?? null,
        routes: projectRoutes(metrics.metrics?.routes ?? [], records),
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
  async scenes(key: ThreadKey, paths: string[], revision?: string): Promise<StoryScenes> {
    const limit = sceneRequestLimit(paths)
    if (limit) throw new StudioClientError(413, limit)
    if (paths.some(path => !path.length || path.length > 1024)) throw new StudioClientError(400, 'Invalid Story file path')
    const source = await this.source(key)
    const { revision: selected } = await this.select(source, revision)
    if (paths.some(path => !markdownPath(path))) throw new StudioClientError(404, 'Story file not found')
    try { return await source.reader.scenes(selected, paths) }
    catch (error) {
      if (error instanceof StudioClientError) throw error
      throw new StudioClientError(409, 'Story scenes could not be read from this revision.')
    }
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
      const validation = await native<NativeValidation>(root, 'validate', ['--full'])
      if (!validation.catalog?.records.some(record => record.metadata?.id === id)) throw new StudioClientError(404, 'Story record not found')
      return native<StoryContext>(root, 'context', ['--kind', 'review', '--id', id, '--scope', 'related'])
    })
  }
  async graph(key: ThreadKey, input: StoryGraphRequest, signal?: AbortSignal): Promise<StoryGraph> {
    if (signal?.aborted) throw abortError(signal)
    const id = input.id
    const scope: GraphScope = input.scope ?? 'focused'
    if (typeof id !== 'string' || id.length < 1 || id.length > 256) throw new StudioClientError(400, 'Invalid Story record ID')
    if (scope !== 'focused' && scope !== 'related') throw new StudioClientError(400, 'Invalid Story graph scope')
    const source = await this.source(key)
    const { revision: selected } = await this.select(source, input.revision)
    if (signal?.aborted) throw abortError(signal)
    const cacheKey = JSON.stringify([key.ownerId, key.threadId, selected, id, scope])
    let entry = this.graphs.get(cacheKey)
    if (entry) {
      // Refresh insertion order for bounded LRU eviction.
      this.graphs.delete(cacheKey)
      this.graphs.set(cacheKey, entry)
    } else {
      const controller = new AbortController()
      const created: GraphCacheEntry = {
        controller, waiters: 0, settled: false,
        promise: this.readGraph(source.reader, selected, id, scope, controller.signal),
      }
      entry = created
      this.graphs.set(cacheKey, created)
      // Never evict in-flight work: another caller must still join it.
      // Trim settled entries after the operation completes.
      this.trimGraphCache()
      void created.promise.then(
        () => { created.settled = true; this.trimGraphCache() },
        () => { if (this.graphs.get(cacheKey) === created) this.graphs.delete(cacheKey) },
      )
    }
    const active = entry
    active.waiters++
    if (!signal) {
      try { return await active.promise }
      finally { active.waiters-- }
    }
    return new Promise<StoryGraph>((resolve, reject) => {
      let finished = false
      const release = () => {
        if (finished) return false
        finished = true
        signal.removeEventListener('abort', onAbort)
        active.waiters--
        return true
      }
      const onAbort = () => {
        if (!release()) return
        if (!active.settled && active.waiters <= 0) {
          active.controller.abort(abortError(signal))
          if (this.graphs.get(cacheKey) === active) this.graphs.delete(cacheKey)
        }
        reject(abortError(signal))
      }
      if (signal.aborted) { onAbort(); return }
      signal.addEventListener('abort', onAbort, { once: true })
      active.promise.then(
        value => { if (release()) resolve(value) },
        error => { if (release()) reject(error) },
      )
    })
  }
  private trimGraphCache() {
    for (const [key, entry] of this.graphs) {
      if (this.graphs.size <= 64) break
      if (entry.settled) this.graphs.delete(key)
    }
  }
  private async readGraph(reader: RevisionReader, revision: string, id: string, scope: GraphScope, signal?: AbortSignal): Promise<StoryGraph> {
    return reader.withSnapshot(revision, async (root, entries) => {
      if (signal?.aborted) throw abortError(signal)
      const valResult = await runNovelteaNarrative({ subcommand: 'validate', args: ['--full'] }, { storyRoot: root, maxOutputBytes: 16 * 1024 * 1024, signal })
      if (valResult.truncated) throw new StudioClientError(409, 'Native Story validation exceeded output limit.')
      let validation: NativeValidation
      try { validation = JSON.parse(valResult.stdout) as NativeValidation }
      catch { throw new StudioClientError(409, 'Native CLI did not return a valid Story catalog.') }
      if (!isNativeEnvelope(validation, valResult.exitCode) ||
          !validation.catalog || typeof validation.catalog.contractRevision !== 'string' ||
          !validation.catalog.contractRevision || !Array.isArray(validation.catalog.records)) {
        throw new StudioClientError(409, 'Native CLI did not return a valid Story catalog.')
      }
      const indexed = new Set(entries.map(e => e.path))
      const records = canonicalRecords(validation.catalog.records, indexed)
      if (!records.some(record => record.id === id)) throw new StudioClientError(404, 'Story record not found')
      const result = await runNovelteaNarrative(
        { subcommand: 'context', args: ['--kind', 'review', '--id', id, '--scope', scope] },
        { storyRoot: root, maxOutputBytes: 16 * 1024 * 1024, signal },
      )
      if (result.truncated) throw new StudioClientError(409, 'Native Context Manifest exceeded output limit.')
      let parsed: unknown
      try { parsed = JSON.parse(result.stdout) }
      catch { throw new StudioClientError(409, 'Native Context Manifest returned an invalid protocol envelope.') }
      return validateStoryGraphManifest(parsed, { contractRevision: validation.catalog.contractRevision, records }, id, scope, revision, result.exitCode)
    }, signal)
  }
}
