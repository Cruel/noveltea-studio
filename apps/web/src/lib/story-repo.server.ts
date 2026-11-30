import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, realpath, rm, rmdir, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import type { Selectable } from 'kysely'
import type { Stories as StoriesTable, Threads } from '../db/migrations/legacy-studio-db'
import { RemoteCache, cacheLimits, diskBytes, type CacheLimits } from './remote-cache.server'
import { GitHosting, assertRemoteAccess, resolveRemoteAccess, type RemoteAccess, type RemoteRepository } from './git-hosting.server'
import { remoteGit } from './remote-git.server'
import { authError, StudioClientError } from './session.server'
import type { GitProvider } from './auth-config'
import type { StudioStore, StoryInput, ThreadInput } from '../db/studio-store'

type Stories = Selectable<StoriesTable>
const exec = promisify(execFile)
async function git(cwd: string, ...args: string[]) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
  for (const name of [...Object.keys(env).filter(key => /^GIT_(CONFIG|TRACE)/.test(key) && !['GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL'].includes(key)), 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) {
    delete (env as NodeJS.ProcessEnv)[name]
  }
  return (await exec('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, env, maxBuffer: 32 * 1024 * 1024 })).stdout.trim()
}

function segment(value: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(value)) throw new Error('Invalid Studio path identifier')
  return value
}

function title(value: string) {
  const result = value.trim()
  if (!result || result.length > 200) throw new StudioClientError(400, 'Title must contain 1–200 characters')
  return result
}

export type CreateStory = { title: string } & (
  { sourceKind: 'managed' } |
  { sourceKind: 'local'; repoPath: string; storySubdir?: string } |
  { sourceKind: GitProvider; remoteRepoId: string; storySubdir: string }
)

export class StoryRepoManager {
  private readonly dataDir: string
  private readonly legacyDataDir: string
  private readonly cache: RemoteCache
  private readonly sandbox: boolean
  constructor(private readonly store: StudioStore, dataDir: string, private readonly authMode: 'local' | 'oauth' = 'local',
    private readonly hosting = new GitHosting({}, async () => { throw authError(409, 'Connect your Git account.') }),
    options: { workspaceDir?: string; sandbox?: boolean; limits?: CacheLimits } = {}) {
    this.legacyDataDir = resolve(dataDir)
    this.dataDir = resolve(options.workspaceDir ?? dataDir)
    this.cache = new RemoteCache(this.dataDir, store, options.limits ?? cacheLimits(), git)
    this.sandbox = options.sandbox ?? process.env.NT_REQUIRE_SANDBOX_TOOLS === '1'
  }

  private ownerPath(kind: 'repos' | 'worktrees', ownerId: string, id: string) {
    return join(this.dataDir, kind === 'repos' ? 'managed' : 'worktrees', segment(ownerId), segment(id))
  }

  private remotePath(ownerId: string, storyId: string) {
    return join(this.dataDir, 'remotes', segment(ownerId), segment(storyId), 'repo')
  }

  private worktreePath(ownerId: string, story: StoryInput | Stories, id: string) {
    if (story.sourceKind === 'github' || story.sourceKind === 'gitlab')
      return join(this.remotePath(ownerId, story.id), '..', 'worktrees', segment(id))
    return story.sourceKind === 'managed'
      ? join(this.ownerPath('repos', ownerId, story.id), 'worktrees', segment(id))
      : this.ownerPath('worktrees', ownerId, id)
  }

  private managedRepo(ownerId: string, id: string) {
    return join(this.ownerPath('repos', ownerId, id), 'repo')
  }

  private subdir(input: string) {
    if (input.includes('\0') || input.includes('\\') || isAbsolute(input) || input.split('/').some(p => p === '..' || p.toLowerCase() === '.git' || p === '.'))
      throw authError(400, 'Invalid Story subdirectory')
    const normalized = input.split('/').filter(Boolean).join('/')
    if (!normalized && (this.sandbox || this.authMode !== 'local'))
      throw authError(400, 'A non-empty Story subdirectory is required.')
    return normalized
  }

  private async clone(ownerId: string, path: string, kind: GitProvider, remoteRepoId: string, subdir: string, access?: RemoteAccess) {
    const { repo, cloneURL, token } = assertRemoteAccess(access ?? await resolveRemoteAccess(this.hosting, ownerId, kind, remoteRepoId), kind, remoteRepoId)
    await this.cache.enforce(ownerId, path)
    await this.prepareParent(path)
    await mkdir(path, { mode: 0o700 })
    try {
      await remoteGit(resolve(path, '..'), kind, token, 'clone', '--no-checkout', '--no-recurse-submodules', '--branch', repo.defaultBranch, '--', cloneURL, path)
      await this.validateRemote(path, repo, subdir)
      await this.cache.enforce(ownerId, path)
      return repo
    } catch (error) {
      await rm(path, { recursive: true, force: true })
      // Rejected attachments have no Story row; don't leave quota-charged
      // UUID directories behind on every invalid subdirectory or failed clone.
      await rmdir(resolve(path, '..')).catch((e: NodeJS.ErrnoException) => {
        if (!['ENOENT', 'ENOTEMPTY'].includes(e.code ?? '')) throw e
      })
      throw error
    }
  }

  private async validateRemote(path: string, repo: RemoteRepository, subdir: string) {
    const ref = 'refs/remotes/origin/' + repo.defaultBranch
    const commit = await git(path, 'rev-parse', '--verify', ref + '^{commit}')
    const checkoutBytes = await this.cache.validateTree(path, commit, subdir)
    if (subdir && await git(path, 'cat-file', '-t', commit + ':' + subdir).catch(() => '') !== 'tree')
      throw authError(400, 'Story subdirectory does not exist in the repository.')
    return { commit, checkoutBytes }
  }

  private async refreshRemote(ownerId: string, story: Stories, kind: GitProvider, access?: RemoteAccess) {
    const { repo, cloneURL, token } = assertRemoteAccess(access ?? await resolveRemoteAccess(this.hosting, ownerId, kind, story.remoteRepoId!), kind, story.remoteRepoId!)
    if (repo.fullName !== story.remoteFullName || repo.defaultBranch !== story.defaultBranch)
      throw authError(409, 'Repository identity or default branch changed. Reconnect the Story.')
    // Fetch into an isolated object store first, using the existing objects as
    // read-only alternates. Rejected updates cannot move persistent refs or
    // leave their oversized packs in the shared repository.
    const incoming = join(resolve(story.repoPath, '..'), 'incoming-' + randomUUID())
    const ref = 'refs/remotes/origin/' + repo.defaultBranch
    await this.prepareParent(incoming)
    await mkdir(incoming, { mode: 0o700 })
    try {
      await git(incoming, 'init', '--bare')
      const objects = await git(story.repoPath, 'rev-parse', '--path-format=absolute', '--git-path', 'objects')
      await writeFile(join(incoming, 'objects', 'info', 'alternates'), objects + '\n')
      await remoteGit(incoming, kind, token, 'fetch', '--no-tags', '--no-auto-maintenance', '--no-recurse-submodules',
        '--', cloneURL, '+refs/heads/' + repo.defaultBranch + ':' + ref)
      const { checkoutBytes } = await this.validateRemote(incoming, repo, story.storySubdir)
      // While importing, both the staged pack and its copy can coexist.
      await this.cache.enforce(ownerId, story.repoPath, Math.max(await diskBytes(join(incoming, 'objects')), checkoutBytes))
      await git(story.repoPath, 'fetch', '--no-tags', '--no-auto-maintenance', '--no-recurse-submodules', '--', incoming, '+' + ref + ':' + ref)
    } finally {
      await rm(incoming, { recursive: true, force: true })
    }
  }

  private async prepareParent(path: string) {
    const parent = resolve(path, '..')
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 })
    let current = await realpath(this.dataDir)
    if (current !== this.dataDir) throw new Error('Studio workspace root must not traverse symbolic links')
    for (const part of relative(this.dataDir, parent).split(sep)) {
      current = join(current, segment(part))
      await mkdir(current, { mode: 0o700 }).catch(error => {
        if (error.code !== 'EEXIST') throw error
      })
      const info = await lstat(current)
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Studio storage path must not traverse symbolic links')
    }
  }

  async createStory(ownerId: string, input: CreateStory, access?: RemoteAccess) {
    if (this.authMode === 'oauth' && input.sourceKind === 'local') throw new Response('Local repositories are disabled in OAuth mode', { status: 403 })
    return this.cache.serialize(() => this.createStoryLocked(ownerId, input, access))
  }

  private async createStoryLocked(ownerId: string, input: CreateStory, access?: RemoteAccess) {
    const id = randomUUID()
    const storyTitle = title(input.title)
    const remote = input.sourceKind === 'github' || input.sourceKind === 'gitlab' ? input : undefined
    const repoPath = input.sourceKind === 'managed' ? this.managedRepo(ownerId, id)
      : input.sourceKind === 'local' ? await this.localRepo(input.repoPath) : this.remotePath(ownerId, id)
    const storySubdir = input.sourceKind === 'managed' ? 'story' : input.sourceKind === 'local'
      ? await this.localSubdir(repoPath, input.storySubdir ?? '') : this.subdir(input.storySubdir)
    if (input.sourceKind === 'local' && this.sandbox && !storySubdir) throw authError(400, 'A non-empty Story subdirectory is required.')
    const story: StoryInput = { id, title: storyTitle, sourceKind: input.sourceKind, repoPath, storySubdir }
    let createdRepo = false
    let initial: ThreadInput | undefined
    try {
      if (input.sourceKind === 'managed') {
        await this.prepareParent(repoPath)
        await mkdir(repoPath, { mode: 0o700 })
        createdRepo = true
        await git(repoPath, 'init', '-b', 'main')
        await mkdir(join(repoPath, storySubdir))
        await writeFile(join(repoPath, storySubdir, '.gitkeep'), '')
        await git(repoPath, 'add', '--', storySubdir)
        await git(repoPath, '-c', 'user.name=NovelTea Studio', '-c', 'user.email=studio@local.invalid',
          '-c', 'commit.gpgsign=false', 'commit', '-m', 'Initialize Story')
      } else if (remote) {
        const repo = await this.clone(ownerId, repoPath, remote.sourceKind, remote.remoteRepoId, storySubdir, access)
        createdRepo = true
        Object.assign(story, { remoteRepoId: repo.id, remoteFullName: repo.fullName, defaultBranch: repo.defaultBranch })
      }
      initial = await this.attach(ownerId, story, 'Main')
      if (remote) await this.cache.enforce(ownerId, repoPath)
      return await this.store.createStory(ownerId, story, initial)
    } catch (error) {
      if (initial) await this.rollbackAttachment(story, initial)
      if (createdRepo) await rm(resolve(repoPath, '..'), { recursive: true, force: true })
      throw error
    }
  }

  private async localRepo(input: string) {
    if (!isAbsolute(input)) throw new Error('Use an absolute local repository path')
    const path = await realpath(input)
    const root = await realpath(await git(path, 'rev-parse', '--show-toplevel'))
    if (root !== path) throw new Error('Select the Git repository root and enter the Story subdirectory separately')
    await git(root, 'rev-parse', '--verify', 'HEAD^{commit}')
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 })
    const dataRoot = await realpath(this.dataDir)
    const common = await realpath(await git(root, 'rev-parse', '--path-format=absolute', '--git-common-dir'))
    const legacyRoot = await realpath(this.legacyDataDir).catch(() => this.legacyDataDir)
    if ([root, common].some(path => [dataRoot, legacyRoot].some(base => path === base || path.startsWith(base + sep)))) {
      throw new Error('Studio-owned repositories and worktrees cannot be connected as local Stories')
    }
    return root
  }

  private async localSubdir(repoPath: string, input: string) {
    if (!input || input === '.') return ''
    if (isAbsolute(input) || input.split(/[\\/]/).some(p => p === '..' || p === '.git')) throw new Error('Invalid Story subdirectory')
    const path = resolve(repoPath, input)
    const subdir = relative(repoPath, path).split(sep).join('/')
    if (!subdir) return ''
    if (await realpath(path) !== path || !(await lstat(path)).isDirectory()) throw new Error('Story subdirectory must be a real directory')
    if (await git(repoPath, 'cat-file', '-t', 'HEAD:' + subdir) !== 'tree') throw new Error('Story subdirectory must exist in the committed repository')
    return subdir
  }

  private async attach(ownerId: string, story: StoryInput | Stories, name: string): Promise<ThreadInput> {
    const id = randomUUID()
    const branchName = 'studio/' + id
    const worktreePath = this.worktreePath(ownerId, story, id)
    await this.prepareParent(worktreePath)
    const remote = story.sourceKind === 'github' || story.sourceKind === 'gitlab'
    let commit: string
    if (remote) {
      const validated = await this.validateRemote(story.repoPath, { id: story.remoteRepoId!, fullName: story.remoteFullName!, defaultBranch: story.defaultBranch! }, story.storySubdir)
      await this.cache.enforce(ownerId, story.repoPath, validated.checkoutBytes)
      commit = validated.commit
    } else commit = await git(story.repoPath, 'rev-parse', '--verify', 'HEAD^{commit}')
    if (story.storySubdir && await git(story.repoPath, 'cat-file', '-t', commit + ':' + story.storySubdir) !== 'tree') {
      throw new StudioClientError(409, 'Story subdirectory does not exist at the repository HEAD')
    }
    await git(story.repoPath, 'worktree', 'add', '-b', branchName, worktreePath, commit)
    return { id, storyId: story.id, title: title(name), branchName, worktreePath, baseSha: commit }
  }

  private async rollbackAttachment(story: StoryInput | Stories, thread: ThreadInput) {
    await git(story.repoPath, 'worktree', 'remove', thread.worktreePath)
    await git(story.repoPath, 'branch', '-D', thread.branchName)
  }

  async createThread(ownerId: string, storyId: string, name: string, access?: RemoteAccess) {
    return this.cache.serialize(() => this.createThreadLocked(ownerId, storyId, name, access))
  }

  private async createThreadLocked(ownerId: string, storyId: string, name: string, access?: RemoteAccess) {
    const story = await this.store.getStory(ownerId, storyId)
    const threadTitle = title(name)
    this.assertStoryAllowed(story)
    const remote = story.sourceKind === 'github' || story.sourceKind === 'gitlab'
    let restored = false
    let thread: ThreadInput | undefined
    try {
      if (remote) {
        const kind = story.sourceKind as GitProvider
        const exists = await lstat(story.repoPath).then(() => true, e => { if (e.code === 'ENOENT') return false; throw e })
        if (!exists) {
          if ((await this.store.listThreads(ownerId, story.id, true)).length)
            throw authError(409, 'Remote cache is missing but Thread history exists; restore the workspace before continuing.')
          const repo = await this.clone(ownerId, story.repoPath, kind, story.remoteRepoId!, story.storySubdir, access)
          restored = true
          if (repo.fullName !== story.remoteFullName || repo.defaultBranch !== story.defaultBranch)
            throw authError(409, 'Repository identity or default branch changed. Reconnect the Story.')
        } else {
          if (await realpath(story.repoPath) !== story.repoPath || !(await lstat(story.repoPath)).isDirectory())
            throw new Error('Remote repository path mismatch')
          await this.refreshRemote(ownerId, story, kind, access)
        }
        await this.cache.enforce(ownerId, story.repoPath)
      }
      if (story.sourceKind === 'managed' && await realpath(story.repoPath) !== story.repoPath)
        throw new Error('Managed repository path mismatch')
      thread = await this.attach(ownerId, story, threadTitle)
      if (remote) await this.cache.enforce(ownerId, story.repoPath)
      return await this.store.createThread(ownerId, thread)
    } catch (error) {
      if (thread) await this.rollbackAttachment(story, thread)
      if (restored) await rm(resolve(story.repoPath, '..'), { recursive: true, force: true })
      throw error
    }
  }

  serializeAttachments<T>(operation: () => Promise<T>) {
    return this.cache.serialize(operation)
  }

  async admitFork(ownerId: string, storyId: string, revision: { commitSha: string; draftSha: string | null }) {
    const story = await this.store.getStory(ownerId, storyId)
    if (story.sourceKind !== 'github' && story.sourceKind !== 'gitlab') return
    await this.cache.validateTree(story.repoPath, revision.draftSha ?? revision.commitSha, story.storySubdir)
    await this.cache.enforce(ownerId, story.repoPath)
  }

  async prepareFork(ownerId: string, sourceThreadId: string, name: string) {
    const { story } = await this.resolveThread(ownerId, sourceThreadId)
    const id = randomUUID()
    const worktreePath = this.worktreePath(ownerId, story, id)
    await this.prepareParent(worktreePath)
    return { id, storyId: story.id, title: title(name), branchName: 'studio/' + id,
      worktreePath, storyRoot: join(worktreePath, story.storySubdir) }
  }

  async renameThread(ownerId: string, id: string, name: string) {
    return this.store.renameThread(ownerId, id, title(name))
  }

  async archiveThread(ownerId: string, id: string) {
    return this.store.archiveThread(ownerId, id)
  }

  async resolveThread(ownerId: string, id: string) {
    const thread = await this.store.getThread(ownerId, id)
    const story = await this.store.getStory(ownerId, thread.storyId)
    this.assertStoryAllowed(story)
    this.assertThreadPath(ownerId, story, thread)
    await this.assertAttached(story, thread)
    const root = await realpath(thread.worktreePath)
    const storyRoot = join(root, story.storySubdir)
    if (await realpath(storyRoot) !== storyRoot || !(await lstat(storyRoot)).isDirectory()) throw new Error('Thread Story root mismatch')
    return { thread, story, storyRoot }
  }

  private assertStoryAllowed(story: Stories) {
    if (this.sandbox && !story.storySubdir) throw authError(400, 'A non-empty Story subdirectory is required.')
    const legacy = this.authMode === 'local' && !this.sandbox && story.repoPath === join(this.legacyDataDir, 'repos', segment(story.ownerId), segment(story.id))
    if (story.sourceKind === 'managed' && story.repoPath !== this.managedRepo(story.ownerId, story.id) && !legacy)
      throw new Error('Managed repository identity mismatch')
    if ((story.sourceKind === 'github' || story.sourceKind === 'gitlab') && story.repoPath !== this.remotePath(story.ownerId, story.id))
      throw new Error('Remote repository identity mismatch')
    if (this.authMode === 'oauth' && story.sourceKind === 'local') throw new Response('Local repositories are disabled in OAuth mode', { status: 403 })
  }

  private assertThreadPath(ownerId: string, story: Stories, thread: Threads) {
    const legacy = this.authMode === 'local' && !this.sandbox && (story.sourceKind === 'local' || story.sourceKind === 'managed') &&
      thread.worktreePath === join(this.legacyDataDir, 'worktrees', segment(ownerId), segment(thread.id))
    if ((!legacy && thread.worktreePath !== this.worktreePath(ownerId, story, thread.id)) || thread.branchName !== 'studio/' + thread.id) {
      throw new Error('Thread storage identity mismatch')
    }
  }

  private async assertAttached(story: Stories, thread: Threads) {
    const root = await realpath(thread.worktreePath)
    const base = thread.worktreePath.startsWith(join(this.legacyDataDir, 'worktrees') + sep) ? this.legacyDataDir : this.dataDir
    const expected = join(await realpath(base), relative(base, thread.worktreePath))
    if (root !== expected) throw new Error('Thread worktree path traverses a symbolic link')
    if (root !== await realpath(await git(root, 'rev-parse', '--show-toplevel'))) throw new Error('Thread worktree root mismatch')
    if (await git(root, 'symbolic-ref', '--short', 'HEAD') !== thread.branchName) throw new Error('Thread branch mismatch')
    const common = async (path: string) => realpath(await git(path, 'rev-parse', '--path-format=absolute', '--git-common-dir'))
    if (await common(root) !== await common(story.repoPath)) throw new Error('Thread repository mismatch')

  }

  async removeThreadWorktree(ownerId: string, id: string) {
    return this.cache.serialize(() => this.removeThreadWorktreeLocked(ownerId, id))
  }

  private async removeThreadWorktreeLocked(ownerId: string, id: string) {
    const thread = await this.store.getThread(ownerId, id)
    const story = await this.store.getStory(ownerId, thread.storyId)
    this.assertStoryAllowed(story)
    this.assertThreadPath(ownerId, story, thread)
    // Never force-delete uncommitted work. Git retains the branch and committed history.
    // If subsequent checkpoint or DB cleanup fails, retrying can finish it.
    const exists = await lstat(thread.worktreePath).then(() => true, error => {
      if (error.code === 'ENOENT') return false
      throw error
    })
    if (exists) {
      await this.assertAttached(story, thread)
      try { await git(story.repoPath, 'worktree', 'remove', thread.worktreePath) }
      catch { throw new StudioClientError(409, 'Thread worktree has uncommitted changes; resolve or cancel them before deleting') }
    } else {
      const registered = await git(story.repoPath, 'worktree', 'list', '--porcelain', '-z')
      if (registered.split('\0').includes('worktree ' + thread.worktreePath)) {
        throw new StudioClientError(409, 'Thread worktree is missing but still registered with Git; repair it before deleting')
      }
    }
  }
}
