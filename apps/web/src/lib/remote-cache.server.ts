import { lstat, readdir, realpath, rm } from 'node:fs/promises'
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
  for (const name of await readdir(path)) total += await diskBytes(join(path, name))
  return total
}
type Git = (cwd: string, ...args: string[]) => Promise<string>
export class RemoteCache {
  private tail: Promise<unknown> = Promise.resolve()
  constructor(private readonly root: string, private readonly store: StudioStore, readonly limits: CacheLimits, private readonly git: Git) {}
  serialize<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.tail.then(operation)
    this.tail = next.catch(() => {})
    return next
  }
  async validateTree(path: string, commit: string, subdir: string) {
    const tree = await this.git(path, 'ls-tree', '-r', '-l', '-z', commit)
    let bytes = 0, blobs = 0, checkoutBytes = 0
    const dirs = new Set<string>()
    for (const entry of tree.split('\0').filter(Boolean)) {
      const match = /^(\d+) (\w+) [a-f0-9]+\s+(\d+|-)\t([\s\S]+)$/.exec(entry)
      if (!match || match[1] === '120000' || match[1] === '160000' || match[4]!.split('/').includes('.gitmodules'))
        throw authError(400, 'Remote repositories may not contain symbolic links or submodules.')
      // Charge the entire checkout against disk quotas, not just the Story.
      checkoutBytes += Math.max(4096, Math.ceil(Number(match[3]) / 4096) * 4096)
      const parts = match[4]!.split('/')
      for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'))
      if (!subdir || match[4]!.startsWith(subdir + '/')) {
        bytes += Number(match[3]); blobs++
      }
    }
    if (bytes > this.limits.storyBytes || blobs > this.limits.storyBlobs)
      throw authError(413, 'Story exceeds size or blob quota.')
    return checkoutBytes + dirs.size * 4096
  }
  async enforce(ownerId: string, protectedPath: string, extraBytes = 0) {
    const root = join(this.root, 'remotes')
    const ownerRoot = join(root, ownerId)
    const overOwner = async () => await diskBytes(ownerRoot) + extraBytes > this.limits.ownerBytes
    const overGlobal = async () => await diskBytes(root) + extraBytes > this.limits.globalBytes
    if (!await overOwner() && !await overGlobal()) return
    const candidates = (await this.store.listRemoteStories()).sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))
    const evict = async (story: typeof candidates[number]) => {
      if (story.repoPath === protectedPath || !/^[a-zA-Z0-9_-]+$/.test(story.ownerId) || !/^[a-zA-Z0-9_-]+$/.test(story.id)) return
      // Retained worktrees (even archived ones) are durable user history.
      if ((await this.store.listThreads(story.ownerId, story.id, true)).length) return
      const expected = join(root, story.ownerId, story.id, 'repo')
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
        await rm(join(root, story.ownerId, story.id), { recursive: true, force: true })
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
