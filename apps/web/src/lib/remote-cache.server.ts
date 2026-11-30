import { lstat, readdir, realpath, rm, mkdir, open } from 'node:fs/promises'
import { constants } from 'node:fs'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import type { StudioStore } from '../db/studio-store'
import { authError } from './session.server'

export type CacheLimits = { ownerBytes: number; globalBytes: number; storyBytes: number; storyBlobs: number }
export function cacheLimits(env = process.env): CacheLimits {
  function limit(name: string, fallback: number) {
    const raw = env[name]
    const value = raw === undefined ? fallback : Number(raw)
    if (!Number.isSafeInteger(value) || value <= 0) throw new Error('Invalid ' + name)
    return value
  }
  return { ownerBytes: limit('STUDIO_GIT_OWNER_BYTES', 5 * 1024 ** 3), globalBytes: limit('STUDIO_GIT_GLOBAL_BYTES', 20 * 1024 ** 3),
    storyBytes: limit('STUDIO_GIT_STORY_BYTES', 512 * 1024 ** 2), storyBlobs: limit('STUDIO_GIT_STORY_BLOBS', 20000) }
}
export async function diskBytes(path: string): Promise<number> {
  const info = await lstat(path).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'ENOENT') throw e; return undefined })
  if (!info) return 0
  if (!info.isDirectory() || info.isSymbolicLink()) return Math.max(info.size, info.blocks * 512)
  let total = Math.max(info.size, info.blocks * 512)
  for (const name of await readdir(path).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'ENOENT') throw e; return [] })) total += await diskBytes(join(path, name))
  return total
}
type Git = (cwd: string, ...args: string[]) => Promise<string>
type GitStream = (cwd: string, ...args: string[]) => AsyncIterable<Buffer>
export class RemoteCache {
  private tail: Promise<unknown> = Promise.resolve()
  constructor(private readonly root: string, private readonly store: StudioStore, readonly limits: CacheLimits, private readonly git: Git, private readonly gitStream: GitStream) {}
  serialize<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.tail.then(async () => {
      await mkdir(this.root, { recursive: true, mode: 0o700 })
      if (await realpath(this.root) !== this.root) throw new Error('Noncanonical workspace root')
      const file = await open(join(this.root, '.repository.lock'), constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600)
      try {
        const stat = await file.stat()
        if (!stat.isFile() || stat.mode & 0o077) throw new Error('Invalid repository lock')
        await new Promise<void>((resolve, reject) => {
          const child = spawn('flock', ['-w', '120', '3'], { stdio: ['ignore', 'ignore', 'ignore', file.fd] })
          child.on('error', reject)
          child.on('close', code => code === 0 ? resolve() : reject(authError(409, 'Repository storage is busy.')))
        })
        return await operation()
      } finally { await file.close() }
    })
    this.tail = next.catch(() => {})
    return next
  }
  /** Tree metadata only: asking Git for blob sizes before hydration can
   * cause a partial clone to fetch unrelated objects. Inspect only literal
   * Story entries and the ancestor attributes that govern their checkout. */
  async storyEntries(path: string, commit: string, subdir: string, allowAbsent = false) {
    if (!subdir || subdir.split('/').some(p => !p || p === '.' || p === '..' || p.toLowerCase() === '.git' || /[\\\x00-\x1f\x7f]/.test(p)))
      throw authError(400, 'Invalid Story subdirectory.')
    const parse = (raw: string) => raw.split('\0').filter(Boolean).map(entry => {
      const match = /^(\d+) (\w+) ([a-f0-9]+)\t([\s\S]+)$/.exec(entry)
      if (!match) throw authError(400, 'Invalid Git tree entry.')
      return { mode: match[1]!, type: match[2]!, oid: match[3]!, path: match[4]! }
    })
    const parts = subdir.split('/')
    const ancestors = parts.map((_, i) => parts.slice(0, i + 1).join('/'))
    for (const ancestor of ancestors) {
      const entries = parse(await this.git(path, '--literal-pathspecs', 'ls-tree', '-z', '--full-tree', commit, '--', ancestor))
      if (!entries.length && allowAbsent) break
      if (entries.length !== 1 || entries[0]!.mode !== '040000' || entries[0]!.path !== ancestor)
        throw authError(400, 'Story subdirectory does not exist or traverses an unsupported entry.')
    }
    const story = parse(await this.git(path, '--literal-pathspecs', 'ls-tree', '-r', '-z', '--full-tree', commit, '--', subdir))
    const attributes = ['.gitattributes', ...ancestors.slice(0, -1).map(p => p + '/.gitattributes')]
    const inherited = parse(await this.git(path, '--literal-pathspecs', 'ls-tree', '-z', '--full-tree', commit, '--', ...attributes))
    for (const e of [...story, ...inherited]) {
      if (!['100644', '100755'].includes(e.mode) || e.type !== 'blob' ||
          e.path.split('/').some(p => !p || p === '.' || p === '..' || p.toLowerCase() === '.git' || p === '.gitmodules' || /[\\\x00-\x1f\x7f]/.test(p)))
        throw authError(400, 'Story contains an unsupported Git entry.')
    }
    if (story.length > this.limits.storyBlobs) throw authError(413, 'Story exceeds blob quota.')
    return { story, inherited }
  }
  private async indexCheckoutBytes(path: string, commit: string) {
    // Non-cone sparse checkouts use a full index, even for entries whose
    // blobs are not hydrated. Only read tree names at the pinned revision;
    // never query the sizes of unrelated blobs or build a trial index.
    let bytes = 128
    let pendingBytes = 0
    try {
      for await (const chunk of this.gitStream(path, 'ls-tree', '-r', '-t', '-z', '--full-tree', '--name-only', commit)) {
        let offset = 0
        for (let end = chunk.indexOf(0, offset); end !== -1; end = chunk.indexOf(0, offset)) {
          pendingBytes += end - offset
          if (!pendingBytes) throw new Error('Empty Git tree path.')
          // Bound an uncompressed SHA-256 index entry (stat, object ID,
          // flags, pathname, padding) plus extension overhead. Directory
          // names also bound cache-tree records.
          bytes += 128 + pendingBytes
          pendingBytes = 0
          offset = end + 1
        }
        // A name may span chunks. Count bytes, not decoded characters,
        // without keeping even a single pathname in memory.
        pendingBytes += chunk.length - offset
      }
      if (pendingBytes || !Number.isSafeInteger(bytes)) throw new Error('Incomplete Git tree listing.')
    } catch {
      throw authError(409, 'Repository index size cannot be verified.')
    }
    // Git replaces the index atomically via index.lock; reserve space for
    // both allocated copies during checkout, not only the final index.
    return 2 * Math.ceil(bytes / 4096) * 4096
  }

  async validateTree(path: string, commit: string, subdir: string, allowAbsent = false) {
    const { story, inherited } = await this.storyEntries(path, commit, subdir, allowAbsent)
    let bytes = 0, checkoutBytes = 0
    const dirs = new Set<string>()
    // Only this already-hydrated subset may be queried for sizes.
    for (const entry of [...story, ...inherited]) {
      const size = Number(await this.git(path, 'cat-file', '-s', entry.oid))
      if (!Number.isSafeInteger(size) || size < 0) throw authError(409, 'Story object size cannot be verified.')
      if (entry.path.endsWith('/.gitattributes') || entry.path === '.gitattributes') {
        if (size > 1024 * 1024) throw authError(400, 'Git attributes exceed inspection limit.')
      }
      if (!entry.path.startsWith(subdir + '/')) continue
      bytes += size
      if (bytes > this.limits.storyBytes) throw authError(413, 'Story exceeds size quota.')
      if (size <= 1024 && /^version https:\/\/git-lfs\.github\.com\/spec\/v1(?:\r?\n|$)/.test(await this.git(path, 'cat-file', 'blob', entry.oid)))
        throw authError(400, 'Git LFS pointers in Story scope are unsupported.')
      checkoutBytes += Math.max(4096, Math.ceil(size / 4096) * 4096)
      const parts = entry.path.split('/')
      for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'))
    }
    // Resolve the attributes at the pinned commit, not the current index or
    // working tree. Git applies ancestor rules, macros and overrides to each
    // selected path; an unrelated vendor rule is not a Story hazard.
    const hazards = ['filter', 'working-tree-encoding', 'ident']
    const checkoutPaths = story.map(entry => entry.path)
    if (allowAbsent && !story.length) checkoutPaths.push(subdir + '/.gitkeep')
    for (let i = 0; i < checkoutPaths.length; i += 64) {
      const paths = checkoutPaths.slice(i, i + 64)
      const fields = (await this.git(path, 'check-attr', '-z', '--source=' + commit, ...hazards, '--', ...paths)).split('\0')
      if (fields.pop() !== '' || fields.length !== paths.length * hazards.length * 3)
        throw authError(409, 'Git checkout attributes cannot be verified.')
      for (let j = 0; j < fields.length; j += 3) {
        const index = j / 3
        if (fields[j] !== paths[Math.floor(index / hazards.length)] || fields[j + 1] !== hazards[index % hazards.length])
          throw authError(409, 'Git checkout attributes cannot be verified.')
        if (!['unspecified', 'unset'].includes(fields[j + 2]!))
          throw authError(400, 'Unsupported Git checkout filter or encoding in Story scope.')
      }
    }
    return checkoutBytes + dirs.size * 4096 + await this.indexCheckoutBytes(path, commit)
  }
  async transferBudget(ownerId: string) {
    const root = join(this.root, 'remotes')
    const available = Math.min(this.limits.ownerBytes - await diskBytes(join(root, ownerId)),
      this.limits.globalBytes - await diskBytes(root))
    if (available <= 0) throw authError(413, 'Remote Git cache quota exceeded.')
    return available
  }
  async enforce(ownerId: string, protectedPath: string, extraBytes = 0) {
    const root = join(this.root, 'remotes')
    const ownerRoot = join(root, ownerId)
    const overOwner = async () => await diskBytes(ownerRoot) + extraBytes > this.limits.ownerBytes
    const overGlobal = async () => await diskBytes(root) + extraBytes > this.limits.globalBytes
    if (!await overOwner() && !await overGlobal()) return
    const candidates = (await this.store.listRemoteStories(this.root)).sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))
    const evict = async (story: typeof candidates[number]) => {
      if (story.repositoryArchivedAt || story.repoPath === protectedPath || !/^[a-zA-Z0-9_-]+$/.test(story.ownerId) || !/^[a-zA-Z0-9_-]+$/.test(story.id)) return
      if (await this.store.bootstrapIntent(story.ownerId, story.repositoryId)) return
      // Retained worktrees (even archived ones) are durable user history.
      for (const sibling of await this.store.repositoryStories(story.ownerId, story.repositoryId)) {
        if ((await this.store.listThreads(story.ownerId, sibling.id, true)).length || sibling.initializationSha) return
      }
      const expected = join(root, story.ownerId, story.repositoryId, 'repo')
      if (story.repoPath !== expected) return
      try {
        if (await realpath(expected) !== expected) return
        if (await this.git(expected, 'for-each-ref', '--format=%(refname)', 'refs/noveltea')) return
        const branches = await this.git(expected, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads/studio')
        for (const line of branches.split('\n').filter(Boolean)) {
          const [ref, sha] = line.split(' ')
          const remote = await this.git(expected, 'rev-parse', '--verify', 'refs/remotes/origin/' + ref!.slice('refs/heads/'.length)).catch(() => '')
          if (sha !== remote) return
        }
        const worktrees = await this.git(expected, 'worktree', 'list', '--porcelain')
        if (worktrees.split('\n').filter(l => l.startsWith('worktree ')).length !== 1) return
        await rm(join(root, story.ownerId, story.repositoryId), { recursive: true, force: true })
      } catch { /* Unverifiable history is never eligible. */ }
    }
    const quotaError = () => authError(413, 'Remote Git cache quota exceeded; protected Thread history cannot be evicted.')
    // Resolve an owner's limit before evicting any other user's cache.
    for (const story of candidates) {
      if (!await overOwner()) break
      if (story.ownerId === ownerId) await evict(story)
    }
    if (await overOwner()) throw quotaError()
    for (const story of candidates) {
      if (!await overGlobal()) break
      await evict(story)
    }
    if (await overGlobal()) throw quotaError()
  }
}
