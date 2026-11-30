import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, realpath, rm, rmdir, writeFile, readFile, readdir, copyFile, rename, open } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import { sparseStoryPattern, piSessionPathSegment, SandboxClient } from '@noveltea/engine'
import { candidateRoot, gitObjectId, importSelection } from './story-discovery'
import { validateImportedStory, type ImportDiagnostic } from './publication-git.server'
import type { Threads } from '../db/studio-db'
import { RemoteCache, cacheLimits, diskBytes, type CacheLimits } from './remote-cache.server'
import { GitHosting, defaultGitProvider, assertRemoteAccess, resolveRemoteAccess, type RemoteAccess, type RemoteRepository } from './git-hosting.server'
import { bootstrapRepository, type BootstrapConsent } from './repository-bootstrap.server'
import { partialRemoteGit, requirePartialClone, remoteGit } from './remote-git.server'
import { authError, StudioClientError } from './session.server'
import type { GitProvider } from './auth-config'
import { assertNonoverlap, type StudioStore, type StoryInput, type ThreadInput, type RuntimeStory } from '../db/studio-store'

type Stories = RuntimeStory
const exec = promisify(execFile)
function gitEnv() {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1' }
  for (const name of [...Object.keys(env).filter(key => /^GIT_(CONFIG|TRACE)/.test(key) && !['GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL'].includes(key)), 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) {
    delete (env as NodeJS.ProcessEnv)[name]
  }
  return env
}

async function gitOutput(cwd: string, ...args: string[]) {
  return (await exec('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, env: gitEnv(), maxBuffer: 32 * 1024 * 1024 })).stdout
}

// Stream raw Git output under the same offline, sanitized environment as
// buffered repository commands. Reap the subprocess even if iteration stops.
async function* gitStream(cwd: string, ...args: string[]): AsyncGenerator<Buffer> {
  const child = spawn('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, env: gitEnv(), stdio: ['ignore', 'pipe', 'ignore'] })
  const closed = new Promise<boolean>(resolve => {
    child.once('error', () => resolve(false))
    child.once('close', code => resolve(code === 0))
  })
  try {
    for await (const chunk of child.stdout) yield chunk as Buffer
    if (!await closed) throw new Error('Git streaming command failed.')
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await closed
  }
}

async function git(cwd: string, ...args: string[]) {
  const output = await gitOutput(cwd, ...args)
  return output.endsWith('\0') ? output : output.trim()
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

export type CreateStory = { title: string; initialize?: boolean } & (
  { sourceKind: 'managed'; repositoryId?: string; storySubdir?: string } |
  { sourceKind: 'local'; repoPath: string; storySubdir?: string; repositoryId?: string; importLocal?: boolean } |
  { sourceKind: GitProvider; remoteRepoId: string; connectionId?: string; storySubdir: string; repositoryId?: string; importPin?: { commit: string; branch: string }; bootstrap?: BootstrapConsent }
)

// A single transient intent under the existing cross-process repository lock.
// No new persistent catalog fields; never infer ownership from orphan refs alone.
const initializationIntent = z.strictObject({
  ownerId: z.string().regex(/^[a-zA-Z0-9_-]+$/), repositoryId: z.uuid(),
  storyId: z.uuid(), threadId: z.uuid(), sourceKind: z.enum(['managed', 'local', 'github', 'gitlab']),
  newStore: z.boolean(),
})
type InitializationIntent = z.infer<typeof initializationIntent>

export class StoryRepoManager {
  private readonly dataDir: string
  private readonly legacyDataDir: string
  private readonly cache: RemoteCache
  private readonly sandbox: boolean
  private readonly sandboxClient?: SandboxClient
  constructor(private readonly store: StudioStore, dataDir: string, private readonly authMode: 'local' | 'oauth' = 'local',
    private readonly hosting = new GitHosting({}, async () => { throw authError(409, 'Connect your Git account.') }),
    options: { workspaceDir?: string; sandbox?: boolean; limits?: CacheLimits } = {}) {
    this.legacyDataDir = resolve(dataDir)
    this.dataDir = resolve(options.workspaceDir ?? dataDir)
    this.cache = new RemoteCache(this.dataDir, store, options.limits ?? cacheLimits(), git, gitStream)
    this.sandbox = options.sandbox ?? process.env.NT_REQUIRE_SANDBOX_TOOLS === '1'
    if (process.env.NT_REQUIRE_SANDBOX_TOOLS === '1')
      this.sandboxClient = new SandboxClient(process.env.NT_SANDBOX_SOCKET ?? '', process.env.NT_SANDBOX_TOKEN_FILE ?? '')
  }

  private ownerPath(kind: 'repos' | 'worktrees', ownerId: string, id: string) {
    return join(this.dataDir, kind === 'repos' ? 'managed' : 'worktrees', segment(ownerId), segment(id))
  }

  private remotePath(ownerId: string, storyId: string) {
    return join(this.dataDir, 'remotes', segment(ownerId), segment(storyId), 'repo')
  }

  private worktreePath(ownerId: string, story: StoryInput | Stories, id: string) {
    if (story.sourceKind === 'github' || story.sourceKind === 'gitlab')
      return join(this.remotePath(ownerId, story.repositoryId ?? story.id), '..', 'worktrees', segment(id))
    return story.sourceKind === 'managed'
      ? join(this.ownerPath('repos', ownerId, story.repositoryId ?? story.id), 'worktrees', segment(id))
      : this.ownerPath('worktrees', ownerId, id)
  }

  private managedRepo(ownerId: string, id: string) {
    return join(this.ownerPath('repos', ownerId, id), 'repo')
  }

  private subdir(input: string) {
    if (input.includes('\0') || input.includes('\\') || isAbsolute(input) || input.split('/').some(p => p === '..' || p.toLowerCase() === '.git' || p === '.'))
      throw authError(400, 'Invalid Story subdirectory')
    const normalized = input
    if (input.split('/').some(p => !p || /[\x00-\x1f\x7f]/.test(p) || (this.sandbox && (p.startsWith('.') || /[,=]/.test(p)))))
      throw authError(400, 'Invalid Story subdirectory')
    if (!normalized)
      throw authError(400, 'A non-empty Story subdirectory is required.')
    return normalized
  }

  private async clone(ownerId: string, path: string, kind: GitProvider, remoteRepoId: string, subdir: string, access?: RemoteAccess, protectedPath = path, pinnedCommit?: string, allowAbsent = false) {
    const { repo, cloneURL, token } = await assertRemoteAccess(access ?? await resolveRemoteAccess(this.hosting, this.store, ownerId, kind, remoteRepoId), this.store, ownerId, kind, remoteRepoId)
    if (!repo.defaultBranch) throw authError(409, 'Repository has no default branch. Initialize it first.')
    await this.cache.enforce(ownerId, protectedPath)
    await this.prepareParent(path)
    await mkdir(path, { mode: 0o700 })
    try {
      await requirePartialClone(resolve(path, '..'), kind, token, cloneURL)
      const check = () => this.cache.enforce(ownerId, protectedPath)
      await partialRemoteGit(resolve(path, '..'), kind, token, check, await this.cache.transferBudget(ownerId), 'clone', '--no-checkout', '--no-recurse-submodules',
        '--filter=blob:none', '--depth=1', '--single-branch', '--no-tags', '--branch', repo.defaultBranch, '--', cloneURL, path)
      const objects = await git(path, 'cat-file', '--batch-all-objects', '--batch-check=%(objecttype)')
      if (objects.split('\n').includes('blob')) throw authError(409, 'Remote Git server returned blobs despite blobless filtering.')
      const commit = await git(path, 'rev-parse', '--verify', 'refs/remotes/origin/' + repo.defaultBranch + '^{commit}')
      if (pinnedCommit) {
        if (commit !== pinnedCommit) throw authError(409, 'Default-branch revision changed during acquisition. Refresh Story discovery.')
        const { story } = await this.cache.storyEntries(path, commit, subdir)
        if (!story.some(entry => candidateRoot(entry.path, entry.mode, entry.type) === subdir))
          throw authError(400, 'Selected directory contains no detected Story records.')
      }
      await this.hydrateStory(ownerId, path, kind, token, commit, subdir, protectedPath, allowAbsent)
      await this.validateRemote(path, repo, subdir, allowAbsent)
      await this.cache.enforce(ownerId, protectedPath)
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

  private async hydrateStory(ownerId: string, path: string, kind: GitProvider, token: string, commit: string, subdir: string, protectedPath: string, allowAbsent = false) {
    const { story, inherited } = await this.cache.storyEntries(path, commit, subdir, allowAbsent)
    const oids = [...new Set([...story, ...inherited].map(e => e.oid))]
    // Fetch explicit promised blobs only, under the same quota and ephemeral
    // authorization as acquisition. Never let checkout initiate lazy transport.
    for (let i = 0; i < oids.length; i += 64) {
      await partialRemoteGit(path, kind, token, () => this.cache.enforce(ownerId, protectedPath), await this.cache.transferBudget(ownerId),
        '-c', 'fetch.negotiationAlgorithm=noop', 'fetch', '--no-tags', '--no-write-fetch-head', '--no-auto-maintenance', '--no-recurse-submodules',
        '--filter=blob:none', '--', 'origin', ...oids.slice(i, i + 64))
    }
  }

  private async validateRemote(path: string, repo: RemoteRepository, subdir: string, allowAbsent = false) {
    const ref = 'refs/remotes/origin/' + repo.defaultBranch
    const commit = await git(path, 'rev-parse', '--verify', ref + '^{commit}')
    const checkoutBytes = await this.cache.validateTree(path, commit, subdir, allowAbsent)
    if (!allowAbsent && subdir && await git(path, 'cat-file', '-t', commit + ':' + subdir).catch(() => '') !== 'tree')
      throw authError(400, 'Story subdirectory does not exist in the repository.')
    return { commit, checkoutBytes }
  }

  private async refreshRemote(ownerId: string, story: Stories, kind: GitProvider, access?: RemoteAccess, pinnedCommit?: string, allowAbsent = false) {
    const authorized = await assertRemoteAccess(access ?? await resolveRemoteAccess(this.hosting, this.store, ownerId, kind, story.remoteRepoId!, story.connectionId), this.store, ownerId, kind, story.remoteRepoId!, story.connectionId)
    const { repo, cloneURL, token } = authorized
    if (!repo.defaultBranch) throw authError(409, 'Repository has no default branch. Initialize it first.')
    // Stage an independently verified shallow acquisition. Copy only packs
    // after scoped validation and quota admission; no local fetch traverses
    // promised objects or moves a live Thread's refs.
    const incoming = join(resolve(story.repoPath, '..'), 'incoming-' + randomUUID())
    const ref = 'refs/remotes/origin/' + repo.defaultBranch
    try {
      await this.clone(ownerId, incoming, kind, story.remoteRepoId!, story.storySubdir, authorized, story.repoPath, pinnedCommit, allowAbsent)
      const { commit, checkoutBytes } = await this.validateRemote(incoming, repo, story.storySubdir, allowAbsent)
      const oldTip = await git(story.repoPath, 'rev-parse', '--verify', ref + '^{commit}').catch(() => '')
      if (oldTip && oldTip !== commit) {
        const reachable = () => git(incoming, 'merge-base', '--is-ancestor', oldTip, commit).then(() => true, () => false)
        const directParents = (await git(incoming, 'cat-file', 'commit', commit)).split('\n').filter(line => /^parent [a-f0-9]+$/.test(line)).map(line => line.slice(7))
        if (!directParents.includes(oldTip)) {
          for (const deepen of [8, 32, 128, 512]) {
            if (await reachable() || await git(incoming, 'rev-parse', '--is-shallow-repository') === 'false') break
            await partialRemoteGit(incoming, kind, token, () => this.cache.enforce(ownerId, story.repoPath),
              await this.cache.transferBudget(ownerId), 'fetch', '--no-tags', '--no-auto-maintenance', '--no-recurse-submodules',
              '--filter=blob:none', '--deepen=' + deepen, '--', 'origin', 'refs/heads/' + repo.defaultBranch)
            if (await git(incoming, 'rev-parse', 'FETCH_HEAD') !== commit) throw authError(409, 'Remote default changed during refresh; retry.')
          }
        }
      }
      const from = await git(incoming, 'rev-parse', '--path-format=absolute', '--git-path', 'objects')
      const to = await git(story.repoPath, 'rev-parse', '--path-format=absolute', '--git-path', 'objects')
      if (await git(incoming, 'rev-parse', '--show-object-format') !== await git(story.repoPath, 'rev-parse', '--show-object-format'))
        throw authError(409, 'Remote repository object format changed.')
      await this.cache.enforce(ownerId, story.repoPath, await diskBytes(from) + checkoutBytes)
      const packDir = join(to, 'pack')
      const files = await readdir(join(from, 'pack'))
      // The initial clone and explicit hydration use pack files. Reject
      // unexpected objects rather than copying arbitrary repository files.
      if (files.some(name => !/^pack-[a-f0-9]{40,64}\.(pack|idx|promisor|rev)$/.test(name)))
        throw authError(409, 'Unexpected staged Git pack layout.')
      const undo: (() => Promise<unknown>)[] = []
      const shallow = await git(story.repoPath, 'rev-parse', '--path-format=absolute', '--git-path', 'shallow')
      const priorShallow = await readFile(shallow, 'utf8').catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return null; throw error })
      // Every successful live mutation records its inverse immediately.
      // The final atomic ref update is the commit point of this refresh.
      const setConfig = async (key: string, value: string) => {
        const prior = await gitOutput(story.repoPath, 'config', '--local', '--null', '--get-all', key)
          .then(raw => raw.split('\0').slice(0, -1), (error: { code?: number }) => {
            if (error.code !== 1) throw error
            return []
          })
        if (prior.length === 1 && prior[0] === value) return
        await git(story.repoPath, 'config', '--local', '--replace-all', key, value)
        undo.push(async () => {
          if (!prior.length) {
            await git(story.repoPath, 'config', '--local', '--unset-all', key)
          } else {
            await git(story.repoPath, 'config', '--local', '--replace-all', key, prior[0]!)
            for (const previous of prior.slice(1)) await git(story.repoPath, 'config', '--local', '--add', key, previous)
          }
        })
      }
      try {
        for (const file of files.sort((a, b) => Number(a.endsWith('.idx')) - Number(b.endsWith('.idx')))) {
          const destination = join(packDir, file)
          if (await lstat(destination).then(() => true, (error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return false; throw error })) continue
          const temporary = destination + '.incoming-' + randomUUID()
          try {
            await copyFile(join(from, 'pack', file), temporary)
            await rename(temporary, destination)
            undo.push(() => rm(destination, { force: true }))
          } finally { await rm(temporary, { force: true }) }
        }
        // Only real missing parents justify shallow markers. Preserve old
        // boundaries and introduce those from the staged history if needed.
        const stagedShallow = await git(incoming, 'rev-parse', '--path-format=absolute', '--git-path', 'shallow')
        const stagedRoots = (await readFile(stagedShallow, 'utf8').catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return ''; throw error })).split('\n').filter(Boolean)
        const roots = new Set((priorShallow ?? '').split('\n').filter(Boolean))
        for (const candidate of stagedRoots) {
          const parents = (await git(story.repoPath, 'cat-file', 'commit', candidate)).split('\n').filter(line => /^parent [a-f0-9]+$/.test(line)).map(line => line.slice(7))
          for (const parent of parents) {
            if (!await git(story.repoPath, 'cat-file', '-e', parent + '^{commit}').then(() => true, () => false)) { roots.add(candidate); break }
          }
        }
        const nextShallow = [...roots].sort().join('\n') + '\n'
        if (roots.size && nextShallow !== priorShallow) {
          const temporary = shallow + '.incoming-' + randomUUID()
          try {
            await writeFile(temporary, nextShallow, { flag: 'wx' })
            await rename(temporary, shallow)
            undo.push(() => priorShallow === null ? rm(shallow, { force: true }) : writeFile(shallow, priorShallow))
          }
          finally { await rm(temporary, { force: true }) }
        }
        await setConfig('remote.origin.promisor', 'true')
        await setConfig('remote.origin.partialclonefilter', 'blob:none')
        await this.cache.validateTree(story.repoPath, commit, story.storySubdir, allowAbsent)
        await setConfig('remote.origin.url', cloneURL)
        await git(story.repoPath, 'update-ref', ref, commit, oldTip)
      } catch (error) {
        const failures: unknown[] = []
        for (const rollback of undo.reverse()) {
          try { await rollback() } catch (failure) { failures.push(failure) }
        }
        if (failures.length) throw new AggregateError([error, ...failures], 'Remote refresh rollback failed.')
        throw error
      }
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

  private get initializationJournal() { return join(this.dataDir, '.story-initialization.json') }

  private async syncWorkspace() {
    const dir = await open(this.dataDir, 'r')
    try { await dir.sync() } finally { await dir.close() }
  }

  private async recordInitialization(intent: InitializationIntent) {
    const path = this.initializationJournal
    const temp = path + '.tmp'
    await rm(temp, { force: true })
    const file = await open(temp, 'wx', 0o600)
    try { await file.writeFile(JSON.stringify(intent)); await file.sync() }
    finally { await file.close() }
    await rename(temp, path)
    await this.syncWorkspace()
  }

  private async clearInitialization() {
    await rm(this.initializationJournal, { force: true })
    await this.syncWorkspace()
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    return this.cache.serialize(async () => {
      await this.recoverInitialization()
      return operation()
    })
  }

  private async recoverInitialization() {
    const path = this.initializationJournal
    const info = await lstat(path).catch(e => { if (e.code === 'ENOENT') return null; throw e })
    if (!info) return
    if (!info.isFile() || info.isSymbolicLink() || info.mode & 0o077 || info.size > 4096)
      throw new StudioClientError(409, 'Unsafe Story initialization journal. Inspect workspace storage.')
    const { ownerId, repositoryId, storyId, threadId, sourceKind, newStore } =
      initializationIntent.parse(JSON.parse(await readFile(path, 'utf8')))
    const repository = await this.store.getRepository(ownerId, repositoryId)
    const stories = await this.store.repositoryStories(ownerId, repositoryId)
    if (stories.some(story => story.id === storyId)) {
      // Story + Main Thread were inserted atomically. Do not roll back a
      // committed transaction even when its response was lost.
      await this.clearInitialization()
      return
    }
    if (repository && (repository.sourceKind !== (sourceKind === 'github' || sourceKind === 'gitlab' ? 'remote' : sourceKind) ||
        (repository.sourceKind === 'remote' && repository.provider !== sourceKind)))
      throw new StudioClientError(409, 'Interrupted initialization repository identity changed.')
    const repoPath = sourceKind === 'managed' ? this.managedRepo(ownerId, repositoryId)
      : sourceKind === 'local' ? repository?.localRepoPath : this.remotePath(ownerId, repositoryId)
    if (!repoPath) throw new StudioClientError(409, 'Interrupted local initialization repository is unavailable.')
    const worktree = this.worktreePath(ownerId, { id: storyId, repositoryId, sourceKind, repoPath, title: '', storySubdir: '' }, threadId)
    const branch = 'refs/heads/studio/' + threadId
    const ref = 'refs/noveltea/initializations/' + storyId
    const exists = async (p: string) => !!await lstat(p).catch(e => { if (e.code === 'ENOENT') return null; throw e })
    const canonical = async (p: string) => {
      if (await realpath(p) !== p || !(await lstat(p)).isDirectory())
        throw new StudioClientError(409, 'Interrupted initialization storage is redirected or unsafe.')
    }
    if (await exists(repoPath)) {
      await canonical(repoPath)
      const canRemove = newStore && sourceKind !== 'local' && !stories.length &&
        !(await this.store.bootstrapIntent(ownerId, repositoryId))
      if (canRemove) {
        // A fresh, unregistered checkout may have died during git init or
        // clone itself. Only remove the exact newly allocated checkout.
        if (await exists(worktree)) {
          await canonical(worktree)
          await rm(worktree, { recursive: true })
        }
        await rm(repoPath, { recursive: true })
        // Remove empty scaffolding without touching unrelated directory entries.
        for (const dir of [resolve(worktree, '..'), resolve(repoPath, '..')])
          await rmdir(dir).catch(e => { if (!['ENOENT', 'ENOTEMPTY'].includes(e.code)) throw e })
      } else {
        if (sourceKind === 'local') {
          if (await this.localRepo(repoPath) !== repoPath ||
              await realpath(await git(repoPath, 'rev-parse', '--path-format=absolute', '--git-common-dir')) !== repository?.localCommonDir)
            throw new StudioClientError(409, 'Interrupted local initialization repository identity changed.')
        } else await this.assertOwnedRepo(repoPath)
        const registrations = (await git(repoPath, 'worktree', 'list', '--porcelain', '-z')).split('\0\0')
        const attached = registrations.find(entry => entry.split('\0').includes('worktree ' + worktree))
        if (attached) {
          if (!attached.split('\0').includes('branch ' + branch))
            throw new StudioClientError(409, 'Interrupted initialization worktree identity changed.')
          if (await exists(worktree)) await canonical(worktree)
          await git(repoPath, 'worktree', 'remove', '--force', '--force', worktree)
        } else if (await exists(worktree)) {
          await canonical(worktree)
          // git worktree add may have been interrupted before registration.
          if (await exists(join(worktree, '.git')))
            throw new StudioClientError(409, 'Interrupted initialization has an unregistered Git worktree.')
          await rm(worktree, { recursive: true })
        }
        for (const name of [branch, ref]) {
          const value = (await git(repoPath, 'for-each-ref', '--format=%(refname) %(objectname)', name))
            .split('\n').find(line => line.startsWith(name + ' '))?.slice(name.length + 1)
          if (value) await git(repoPath, 'update-ref', '-d', name, value)
        }
      }
    } else if (await exists(worktree)) {
      throw new StudioClientError(409, 'Interrupted initialization worktree exists without its repository.')
    }
    await this.clearInitialization()
  }

  async createStory(ownerId: string, input: CreateStory, access?: RemoteAccess, providerFor = defaultGitProvider) {
    if (this.authMode === 'oauth' && input.sourceKind === 'local') throw new Response('Local repositories are disabled in OAuth mode', { status: 403 })
    return this.serialize(() => this.createStoryLocked(ownerId, input, access, providerFor))
  }

  private async createStoryLocked(ownerId: string, input: CreateStory, access: RemoteAccess | undefined, providerFor: typeof defaultGitProvider): Promise<Stories & { importDiagnostics?: ImportDiagnostic[] }> {
    const id = randomUUID()
    const storyTitle = title(input.title)
    const initializing = input.initialize === true || input.sourceKind === 'managed'
    const remote = input.sourceKind === 'github' || input.sourceKind === 'gitlab' ? input : undefined
    const localPath = input.sourceKind === 'local' ? await this.localRepo(input.repoPath) : undefined
    if (localPath && input.sourceKind === 'local' && localPath !== input.repoPath) throw authError(409, 'Local repository path changed.')
    const existing = input.sourceKind === 'managed' && input.repositoryId
      ? await this.store.getRepository(ownerId, input.repositoryId)
      : await this.store.findRepository(ownerId, { sourceKind: input.sourceKind, ...(remote ? { remoteRepoId: remote.remoteRepoId } : {}), repoPath: localPath })
    if (input.repositoryId && existing?.id !== input.repositoryId) throw authError(404, 'Registered Repository not found.')
    if (input.sourceKind === 'managed' && input.repositoryId && existing?.sourceKind !== 'managed')
      throw authError(404, 'Managed Repository not found.')
    if (existing && localPath) {
      if (existing.localRepoPath !== localPath || existing.localCommonDir !== await realpath(await git(localPath, 'rev-parse', '--path-format=absolute', '--git-common-dir')))
        throw authError(409, 'Local repository identity changed.')
    }
    if ((remote || input.sourceKind === 'local') && initializing && !existing) throw authError(404, 'Register the Repository before creating a Story.')
    if (remote?.importPin && initializing) throw authError(400, 'Import and initialization are separate operations.')
    const repositoryId = existing?.id ?? randomUUID()
    if (existing?.archivedAt) throw authError(409, 'Repository is archived.')
    if (existing && remote?.connectionId !== undefined && remote.connectionId !== existing.connectionId)
      throw authError(409, 'Repository uses a different Git identity. Rebind it explicitly in Settings.')
    const repoPath = input.sourceKind === 'managed' ? this.managedRepo(ownerId, repositoryId)
      : input.sourceKind === 'local' ? localPath! : this.remotePath(ownerId, repositoryId)
    if (input.sourceKind === 'local' && input.importLocal && input.storySubdir) this.subdir(input.storySubdir)
    const storySubdir = input.sourceKind === 'managed' ? this.subdir(input.storySubdir ?? 'story') : input.sourceKind === 'local'
      ? initializing ? this.subdir(input.storySubdir ?? '') : await this.localSubdir(repoPath, input.storySubdir ?? '') : this.subdir(input.storySubdir)
    if (input.sourceKind === 'local' && this.sandbox && !storySubdir) throw authError(400, 'A non-empty Story subdirectory is required.')
    const siblings = await this.store.repositoryStories(ownerId, repositoryId)
    if (remote?.importPin) {
      if (!existing || !gitObjectId.test(remote.importPin.commit) || !importSelection(repositoryId, remote.importPin.commit, remote.importPin.branch, storySubdir))
        throw authError(400, 'Select a supported Story in a registered Repository.')
      const registered = siblings.find(row => row.storySubdir === storySubdir)
      if (registered) return this.store.getStory(ownerId, registered.id, this.dataDir)
    }
    try { assertNonoverlap(storySubdir, siblings.map(row => row.storySubdir)) }
    catch (error) {
      if (remote?.importPin || initializing) throw authError(409, 'Story directory overlaps a registered Story in this Repository.')
      throw error
    }
    const story: StoryInput = { id, repositoryId, title: storyTitle, sourceKind: input.sourceKind, repoPath, storySubdir,
      ...(localPath ? { localCommonDir: await realpath(await git(localPath, 'rev-parse', '--path-format=absolute', '--git-common-dir')) } : {}) }
    let intent: InitializationIntent | undefined
    const beginInitialization = async (newStore: boolean) => {
      if (intent) return
      const pending: InitializationIntent = { ownerId, repositoryId, storyId: id, threadId: randomUUID(), sourceKind: input.sourceKind, newStore }
      await this.recordInitialization(pending)
      intent = pending
    }
    let createdRepo = false
    let initial: ThreadInput | undefined
    try {
      if (input.sourceKind === 'managed' && !existing) {
        await this.prepareParent(repoPath)
        await beginInitialization(true)
        await mkdir(repoPath, { mode: 0o700 })
        createdRepo = true
        await git(repoPath, 'init', '-b', 'main')
        await git(repoPath, '-c', 'user.name=NovelTea Studio', '-c', 'user.email=studio@local.invalid',
          '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'Initialize Repository')
      } else if (remote) {
        const authorized = await assertRemoteAccess(access ?? await resolveRemoteAccess(this.hosting, this.store, ownerId, remote.sourceKind, remote.remoteRepoId, existing ? existing.connectionId : remote.connectionId, remote.importPin), this.store, ownerId, remote.sourceKind, remote.remoteRepoId, existing ? existing.connectionId : remote.connectionId)
        if (initializing) {
          const bootstrapPath = repoPath
          await this.prepareParent(bootstrapPath)
          if (await lstat(bootstrapPath).then(() => true, e => { if (e.code === 'ENOENT') return false; throw e }))
            await this.assertOwnedRepo(bootstrapPath)
          const provider = access ? providerFor(authorized.kind) : (await this.hosting.access(ownerId, authorized.kind, authorized.connectionId)).provider
          const repo = await bootstrapRepository({ store: this.store, repositoryId, access: authorized, provider,
            consent: remote.bootstrap, path: bootstrapPath, git, prepare: async () => {
              const info = await lstat(bootstrapPath).catch(e => { if (e.code === 'ENOENT') return null; throw e })
              if (info && (!info.isDirectory() || info.isSymbolicLink() || await realpath(bootstrapPath) !== bootstrapPath))
                throw authError(409, 'Unsafe bootstrap storage.')
              if (!info) {
                await beginInitialization(true)
                await mkdir(bootstrapPath, { mode: 0o700 })
                await git(bootstrapPath, 'init', '-b', 'main')
                await git(bootstrapPath, 'remote', 'add', 'origin', authorized.cloneURL)
              }
              if (await git(bootstrapPath, 'rev-parse', '--show-toplevel') !== bootstrapPath)
                throw authError(409, 'Bootstrap storage identity changed.')
              if (await this.hasRetainedHistory(ownerId, repositoryId))
                throw authError(409, 'Repository has retained Story history but no remote refs. Restore it on the Git host.')
              await this.cache.enforce(ownerId, repoPath)
            } })
          await this.store.refreshRepository(ownerId, repositoryId, authorized.connectionId, authorized.kind, repo)
          authorized.repo = repo
        }
        const { repo } = authorized
        if (remote.importPin && repo.defaultBranch !== remote.importPin.branch)
          throw authError(409, 'Default branch changed. Refresh Story discovery and select again.')
        Object.assign(story, { connectionId: authorized.connectionId, remoteRepoId: repo.id, remoteFullName: repo.fullName, defaultBranch: repo.defaultBranch })
        if (existing && await lstat(repoPath).then(() => true, () => false)) {
          await this.refreshRemote(ownerId, { ...story, ownerId, remoteRepoId: repo.id, remoteFullName: existing.remoteFullName, defaultBranch: existing.defaultBranch } as Stories, remote.sourceKind, authorized, remote.importPin?.commit, initializing)
          // Bootstrap starts with an unborn primary checkout. Once acquisition
          // succeeds, establish its local HEAD without materializing any files.
          if (!await git(repoPath, 'rev-parse', '--verify', 'HEAD^{commit}').then(() => true, () => false)) {
            const base = await git(repoPath, 'rev-parse', '--verify', 'refs/remotes/origin/' + repo.defaultBranch + '^{commit}')
            await git(repoPath, 'symbolic-ref', 'HEAD', 'refs/heads/' + repo.defaultBranch)
            await git(repoPath, 'update-ref', 'HEAD', base)
          }
        } else {
          if (existing && await this.hasRetainedHistory(ownerId, repositoryId)) throw authError(409, 'Repository storage missing with retained history.')
          if (initializing) await beginInitialization(true)
          await this.clone(ownerId, repoPath, remote.sourceKind, remote.remoteRepoId, storySubdir, authorized, repoPath, remote.importPin?.commit, initializing)
          createdRepo = true
        }
      }
      if (input.sourceKind === 'managed' && existing) await this.assertOwnedRepo(repoPath)
      if (initializing) {
        const base = remote ? (await this.validateRemote(repoPath, { id: story.remoteRepoId!, fullName: story.remoteFullName!, defaultBranch: story.defaultBranch! }, storySubdir, true)).commit
          : await git(repoPath, 'rev-parse', '--verify', 'HEAD^{commit}')
        await this.assertEmptyDirectory(story, base)
        await beginInitialization(false)
        initial = await this.attach(ownerId, story, 'Main', { commit: base, base, allowAbsent: true, target: remote ? story.defaultBranch! : undefined }, intent!.threadId)
        const root = join(initial.worktreePath, storySubdir)
        await mkdir(root, { recursive: true })
        if (await realpath(root) !== root) throw authError(409, 'Story directory aliases another filesystem path.')
        await writeFile(join(root, '.gitkeep'), '', { flag: 'wx' })
        await git(initial.worktreePath, 'add', '-f', '--', storySubdir + '/.gitkeep')
        await git(initial.worktreePath, '-c', 'user.name=NovelTea Studio', '-c', 'user.email=studio@local.invalid',
          '-c', 'commit.gpgsign=false', 'commit', '-m', 'Initialize Story')
        const sha = await git(initial.worktreePath, 'rev-parse', 'HEAD')
        if (await git(initial.worktreePath, 'diff-tree', '--no-commit-id', '--name-only', '-r', '-z', base, sha) !== storySubdir + '/.gitkeep\0' ||
            await git(initial.worktreePath, 'cat-file', '-s', sha + ':' + storySubdir + '/.gitkeep') !== '0')
          throw authError(409, 'Initialization did not produce exactly the expected empty Story marker.')
        await git(repoPath, 'update-ref', 'refs/noveltea/initializations/' + id, sha)
        Object.assign(story, { initializationSha: sha, initializationBaseSha: remote ? base : null,
          initializationTargetBranch: remote ? story.defaultBranch : null })
        if (!remote) initial.baseSha = sha
      } else {
        if (input.sourceKind === 'local' && input.importLocal) {
          const entries = await git(repoPath, '--literal-pathspecs', 'ls-tree', '-r', '-z', '--full-tree', 'HEAD', '--', storySubdir || '.')
          if (!this.hasCanonicalRecords(entries, storySubdir))
            throw authError(400, 'Selected directory does not contain canonical Story Markdown records.')
        }
        initial = await this.attach(ownerId, story, 'Main')
      }
      if (remote) await this.cache.enforce(ownerId, repoPath)
      let importDiagnostics: ImportDiagnostic[] | undefined
      if (remote?.importPin) {
        if (initial.baseSha !== remote.importPin.commit) throw authError(409, 'Selected revision changed during import. Refresh Story discovery.')
        importDiagnostics = await validateImportedStory({
          worktreePath: initial.worktreePath, storyRoot: join(initial.worktreePath, storySubdir),
          baseSha: remote.importPin.commit, remoteBranch: initial.branchName,
        }, remote.importPin.commit)
      }
      const saved = await this.store.createStory(ownerId, story, initial, this.dataDir)
      if (intent) await this.clearInitialization()
      return { ...saved, ...(importDiagnostics ? { importDiagnostics } : {}) }
    } catch (error) {
      if (intent) {
        await this.recoverInitialization()
        throw error
      }
      if (initial) await this.rollbackAttachment(story, initial)
      if (story.initializationSha) await git(repoPath, 'update-ref', '-d', 'refs/noveltea/initializations/' + id, story.initializationSha)
      if (createdRepo) {
        if (remote) { await rm(repoPath, { recursive: true, force: true }); await rmdir(resolve(repoPath, '..')).catch(() => {}) }
        else await rm(resolve(repoPath, '..'), { recursive: true, force: true })
      }
      throw error
    }
  }

  async registerLocalRepository(ownerId: string, input: string) {
    if (this.authMode !== 'local') throw authError(403, 'Local repositories are disabled in OAuth mode.')
    try {
      const path = await this.localRepo(input)
      if (path !== input) throw authError(400, 'Select the canonical absolute Git repository path.')
      return await this.store.registerLocal(ownerId, path, await realpath(await git(path, 'rev-parse', '--path-format=absolute', '--git-common-dir')))
    } catch (error) {
      if (error instanceof Response || error instanceof StudioClientError) throw error
      throw authError(400, 'Select an existing canonical Git repository root with a committed HEAD.')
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

  private hasCanonicalRecords(entries: string, subdir: string) {
    return entries.split('\0').some(entry => {
      const match = /^(\d+) (\w+) [a-f0-9]+\t([\s\S]+)$/.exec(entry)
      return match && candidateRoot(match[3]!, match[1]!, match[2]!) === subdir
    })
  }

  private async assertEmptyDirectory(story: StoryInput | Stories, commit: string) {
    const { repoPath, storySubdir } = story
    const parts = storySubdir.split('/')
    for (let i = 1; i <= parts.length; i++) {
      const path = parts.slice(0, i).join('/')
      const entry = await git(repoPath, '--literal-pathspecs', 'ls-tree', '-z', '--full-tree', commit, '--', path)
      if (entry && !entry.startsWith('040000 tree ')) throw authError(409, 'Story directory traverses an existing Git file or unsupported entry.')
    }
    const entries = await git(repoPath, '--literal-pathspecs', 'ls-tree', '-r', '-z', '--full-tree', commit, '--', storySubdir)
    if (entries) {
      if (this.hasCanonicalRecords(entries, storySubdir)) throw authError(409, 'Canonical Story records already exist here. Use Import instead of Create.')
      throw authError(409, 'Story directory already contains unrelated files. Select an empty directory.')
    }
    if (story.sourceKind === 'local' || story.sourceKind === 'managed') {
      for (let i = 1; i <= parts.length; i++) {
        const path = join(repoPath, ...parts.slice(0, i))
        const info = await lstat(path).catch(e => { if (e.code === 'ENOENT') return null; throw e })
        if (!info) break
        if (!info.isDirectory() || info.isSymbolicLink() || await realpath(path) !== path)
          throw authError(409, 'Story directory traverses an unsafe local path.')
        if (i === parts.length && (await readdir(path)).length)
          throw authError(409, 'Story directory contains local files. Select an empty directory.')
      }
    }
  }

  private async attach(ownerId: string, story: StoryInput | Stories, name: string,
    baseline?: { commit: string; base: string; target?: string; allowAbsent?: boolean }, id: string = randomUUID()): Promise<ThreadInput> {
    const branchName = 'studio/' + id
    const worktreePath = this.worktreePath(ownerId, story, id)
    await this.prepareParent(worktreePath)
    const remote = story.sourceKind === 'github' || story.sourceKind === 'gitlab'
    let commit: string
    if (remote) {
      const validated = baseline
        ? { commit: baseline.commit, checkoutBytes: await this.cache.validateTree(story.repoPath, baseline.commit, story.storySubdir, baseline.allowAbsent) }
        : await this.validateRemote(story.repoPath, { id: story.remoteRepoId!, fullName: story.remoteFullName!, defaultBranch: story.defaultBranch! }, story.storySubdir)
      await this.cache.enforce(ownerId, story.repoPath, validated.checkoutBytes)
      commit = validated.commit
    } else commit = baseline?.commit ?? await git(story.repoPath, 'rev-parse', '--verify', 'HEAD^{commit}')
    if (!baseline?.allowAbsent && story.storySubdir && await git(story.repoPath, 'cat-file', '-t', commit + ':' + story.storySubdir) !== 'tree') {
      throw new StudioClientError(409, 'Story subdirectory does not exist at the repository HEAD')
    }
    if (remote) {
      await git(story.repoPath, 'worktree', 'add', '--no-checkout', '-b', branchName, worktreePath, commit)
      try {
        await git(worktreePath, 'sparse-checkout', 'set', '--no-cone', '--', sparseStoryPattern(story.storySubdir))
        await git(worktreePath, 'reset', '--hard', commit)
      } catch (error) {
        await git(story.repoPath, 'worktree', 'remove', '--force', worktreePath).catch(() => {})
        await git(story.repoPath, 'branch', '-D', branchName).catch(() => {})
        throw error
      }
    } else await git(story.repoPath, 'worktree', 'add', '-b', branchName, worktreePath, commit)
    return { id, storyId: story.id, title: title(name), branchName, worktreePath, baseSha: baseline?.base ?? commit, ...(remote ? { publicationTargetBranch: baseline?.target ?? story.defaultBranch!, publicationTargetState: 'pinned' } : {}) }
  }

  private async rollbackAttachment(story: StoryInput | Stories, thread: ThreadInput) {
    await git(story.repoPath, 'worktree', 'remove', '--force', thread.worktreePath)
    await git(story.repoPath, 'branch', '-D', thread.branchName)
  }

  async createThread(ownerId: string, storyId: string, name: string, access?: RemoteAccess | null) {
    return this.serialize(() => this.createThreadLocked(ownerId, storyId, name, access))
  }

  private async hasRetainedHistory(ownerId: string, repositoryId: string) {
    for (const sibling of await this.store.repositoryStories(ownerId, repositoryId)) {
      if (sibling.initializationSha || (await this.store.listThreads(ownerId, sibling.id, true)).length) return true
    }
    return false
  }

  private async createThreadLocked(ownerId: string, storyId: string, name: string, access?: RemoteAccess | null) {
    const story = await this.store.getStory(ownerId, storyId, this.dataDir)
    const threadTitle = title(name)
    this.assertStoryAllowed(story)
    if (story.archivedAt || story.repositoryArchivedAt) throw authError(409, 'Story or Repository is archived.')
    const remote = story.sourceKind === 'github' || story.sourceKind === 'gitlab'
    let restored = false
    let thread: ThreadInput | undefined
    try {
      if (remote) {
        const kind = story.sourceKind as GitProvider
        const exists = await lstat(story.repoPath).then(() => true, e => { if (e.code === 'ENOENT') return false; throw e })
        if (!exists) {
          if (await this.hasRetainedHistory(ownerId, story.repositoryId))
            throw authError(409, 'Remote cache is missing but Thread history exists; restore the workspace before continuing.')
          const authorized = await assertRemoteAccess(access ?? await resolveRemoteAccess(this.hosting, this.store, ownerId, kind, story.remoteRepoId!, story.connectionId), this.store, ownerId, kind, story.remoteRepoId!, story.connectionId)
          const repo = await this.clone(ownerId, story.repoPath, kind, story.remoteRepoId!, story.storySubdir, authorized)
          restored = true
          Object.assign(story, { remoteFullName: repo.fullName, defaultBranch: repo.defaultBranch })
        } else {
          await this.assertOwnedRepo(story.repoPath)
          let authorized = access === null ? null : access ?? await resolveRemoteAccess(this.hosting, this.store, ownerId, kind, story.remoteRepoId!, story.connectionId)
            .catch(error => {
              if (!story.initializationSha || !(error instanceof Response || error instanceof StudioClientError) || ![401, 403, 404, 409, 429, 502, 503].includes(error.status)) throw error
              return null
            })
          if (authorized) {
            await assertRemoteAccess(authorized, this.store, ownerId, kind, story.remoteRepoId!, story.connectionId)
            // An unavailable transport can use the retained unpublished baseline;
            // structural, quota and integrity failures during refresh cannot.
            if (story.initializationSha) {
              const reachable = await remoteGit(story.repoPath, kind, authorized.token, 'ls-remote', '--', authorized.cloneURL)
                .then(() => true, error => { if (error instanceof Response && error.status === 409) return false; throw error })
              if (!reachable) authorized = null
            }
            if (authorized) {
              await this.refreshRemote(ownerId, story, kind, authorized, undefined, !!story.initializationSha)
              Object.assign(story, { remoteFullName: authorized.repo.fullName, defaultBranch: authorized.repo.defaultBranch })
            }
          }
          if (!authorized && !story.initializationSha) throw authError(409, 'Git authorization is required to create a new Thread.')
          else if (!authorized) {
            const cached = await git(story.repoPath, 'rev-parse', '--verify', 'refs/remotes/origin/' + story.defaultBranch + '^{commit}').catch(() => '')
            if (!cached || await git(story.repoPath, '--literal-pathspecs', 'ls-tree', '-r', '-z', '--full-tree', cached, '--', story.storySubdir))
              throw authError(409, 'A verified upstream Story baseline requires Git authorization.')
          }
        }
        await this.cache.enforce(ownerId, story.repoPath)
      }
      if (story.sourceKind === 'local' && (await this.localRepo(story.repoPath) !== story.repoPath ||
          await realpath(await git(story.repoPath, 'rev-parse', '--path-format=absolute', '--git-common-dir')) !== story.localCommonDir))
        throw authError(409, 'Local repository identity changed.')
      if (story.sourceKind === 'managed') await this.assertOwnedRepo(story.repoPath)
      let baseline: { commit: string; base: string; target?: string } | undefined
      if (story.initializationSha) {
        const upstream = remote ? await git(story.repoPath, 'rev-parse', '--verify', 'refs/remotes/origin/' + story.defaultBranch + '^{commit}')
          : await git(story.repoPath, 'rev-parse', '--verify', 'HEAD^{commit}')
        const entries = await git(story.repoPath, '--literal-pathspecs', 'ls-tree', '-r', '-z', '--full-tree', upstream, '--', story.storySubdir)
        const hasStory = this.hasCanonicalRecords(entries, story.storySubdir)
        if (!hasStory) {
          if (entries) throw authError(409, 'Upstream Story directory contains unrelated files. Resolve the conflict before creating a Thread.')
          const sha = await git(story.repoPath, 'rev-parse', '--verify', 'refs/noveltea/initializations/' + story.id + '^{commit}')
          if (sha !== story.initializationSha) throw authError(409, 'Retained Story initialization does not match its recorded baseline.')
          baseline = { commit: sha, base: story.initializationBaseSha ?? sha, target: story.initializationTargetBranch ?? undefined }
        }
      }
      thread = await this.attach(ownerId, story, threadTitle, baseline)
      if (remote) await this.cache.enforce(ownerId, story.repoPath)
      return await this.store.createThread(ownerId, thread)
    } catch (error) {
      if (thread) await this.rollbackAttachment(story, thread)
      if (restored) await rm(story.repoPath, { recursive: true, force: true })
      throw error
    }
  }

  async refreshPublicationRemote(ownerId: string, story: Stories, access: RemoteAccess) {
    return this.serialize(async () => {
      await assertRemoteAccess(access, this.store, ownerId, story.sourceKind as GitProvider, story.remoteRepoId!, story.connectionId)
      await this.assertOwnedRepo(story.repoPath)
      await git(story.repoPath, 'remote', 'set-url', 'origin', access.cloneURL)
    })
  }

  serializeAttachments<T>(operation: () => Promise<T>) {
    return this.serialize(operation)
  }

  async admitFork(ownerId: string, storyId: string, revision: { commitSha: string; draftSha: string | null }, phase: 'before' | 'after') {
    const story = await this.store.getStory(ownerId, storyId, this.dataDir)
    if (story.sourceKind !== 'github' && story.sourceKind !== 'gitlab') return
    // The engine checks out the base before materializing any retained draft.
    // Reserve both trees (including their full non-cone indexes) under
    // serializeAttachments' storage lock; enforce actual usage afterward.
    let stagedBytes = 0
    if (phase === 'before') {
      stagedBytes = await this.cache.validateTree(story.repoPath, revision.commitSha, story.storySubdir)
      if (revision.draftSha && revision.draftSha !== revision.commitSha)
        stagedBytes += await this.cache.validateTree(story.repoPath, revision.draftSha, story.storySubdir)
    }
    await this.cache.enforce(ownerId, story.repoPath, stagedBytes)
  }

  async prepareFork(ownerId: string, sourceThreadId: string, name: string) {
    await this.store.assertActiveThread(ownerId, sourceThreadId)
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
    const story = await this.store.getStory(ownerId, thread.storyId, this.dataDir)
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
    if (story.sourceKind === 'managed' && story.repoPath !== this.managedRepo(story.ownerId, story.repositoryId))
      throw new Error('Managed repository identity mismatch')
    if ((story.sourceKind === 'github' || story.sourceKind === 'gitlab') && story.repoPath !== this.remotePath(story.ownerId, story.repositoryId))
      throw new Error('Remote repository identity mismatch')
    if (this.authMode === 'oauth' && story.sourceKind === 'local') throw new Response('Local repositories are disabled in OAuth mode', { status: 403 })
  }

  private assertThreadPath(ownerId: string, story: Stories, thread: Threads) {
    if (thread.worktreePath !== this.worktreePath(ownerId, story, thread.id) || thread.branchName !== 'studio/' + thread.id) {
      throw new Error('Thread storage identity mismatch')
    }
  }

  private async assertAttached(story: Stories, thread: Threads) {
    const root = await realpath(thread.worktreePath)
    const base = this.dataDir
    const expected = join(await realpath(base), relative(base, thread.worktreePath))
    if (root !== expected) throw new Error('Thread worktree path traverses a symbolic link')
    if (root !== await realpath(await git(root, 'rev-parse', '--show-toplevel'))) throw new Error('Thread worktree root mismatch')
    if (await git(root, 'symbolic-ref', '--short', 'HEAD') !== thread.branchName) throw new Error('Thread branch mismatch')
    const common = async (path: string) => realpath(await git(path, 'rev-parse', '--path-format=absolute', '--git-common-dir'))
    if (story.sourceKind === 'local' && await common(story.repoPath) !== story.localCommonDir) throw new Error('Local Repository common directory changed')
    if (await common(root) !== await common(story.repoPath)) throw new Error('Thread repository mismatch')

  }

  async quiesceThread(ownerId: string, threadId: string) {
    await this.sandboxClient?.releaseThread({ ownerId, threadId })
  }

  async assertCatalogAllowed(ownerId: string, repositoryId: string) {
    const repository = await this.store.getRepository(ownerId, repositoryId)
    if (!repository || (repository.sourceKind === 'local' && this.authMode !== 'local'))
      throw new StudioClientError(404, 'Repository not found.')
    return repository
  }

  private async assertOwnedRepo(path: string) {
    if (await realpath(path) !== path || await realpath(join(path, '.git')) !== join(path, '.git') ||
        await git(path, 'rev-parse', '--path-format=absolute', '--git-common-dir') !== join(path, '.git'))
      throw new StudioClientError(409, 'Repository storage identity is redirected or unsafe.')
  }

  async preflightRepositoryDeletion(ownerId: string, id: string, expectedWorktrees: string[]) {
    const repository = await this.assertCatalogAllowed(ownerId, id)
    if (repository.sourceKind === 'local') return
    const path = repository.sourceKind === 'managed' ? this.managedRepo(ownerId, id) : this.remotePath(ownerId, id)
    const exists = await lstat(path).then(() => true, e => { if (e.code === 'ENOENT') return false; throw e })
    if (!exists) {
      if (expectedWorktrees.length) throw new StudioClientError(409, 'Repository storage missing with retained Threads.')
      return
    }
    await this.assertOwnedRepo(path)
    const allowed = new Set([path, ...expectedWorktrees])
    const worktrees = await git(path, 'worktree', 'list', '--porcelain', '-z')
    if (worktrees.split('\0').filter(s => s.startsWith('worktree ')).some(s => !allowed.has(s.slice(9))))
      throw new StudioClientError(409, 'Repository has unexpected linked worktrees; resolve them before deleting.')
    if (repository.sourceKind === 'managed' && await git(path, 'status', '--porcelain', '--untracked-files=all', '--ignored'))
      throw new StudioClientError(409, 'Managed Repository has uncommitted or ignored files; resolve them before deleting.')
  }

  async assertRepositoryRestorable(ownerId: string, id: string) {
    const repository = await this.assertCatalogAllowed(ownerId, id)
    if (repository.sourceKind === 'managed') await this.assertOwnedRepo(this.managedRepo(ownerId, id))
  }

  async preflightThreadDeletion(ownerId: string, id: string) {
    const thread = await this.store.getThread(ownerId, id)
    const story = await this.store.getStory(ownerId, thread.storyId, this.dataDir)
    this.assertStoryAllowed(story)
    this.assertThreadPath(ownerId, story, thread)
    if (story.sourceKind !== 'local') await this.assertOwnedRepo(story.repoPath)
    else if (await realpath(await git(story.repoPath, 'rev-parse', '--path-format=absolute', '--git-common-dir')) !== story.localCommonDir)
      throw new StudioClientError(409, 'Local Repository identity changed.')
    const exists = await lstat(thread.worktreePath).then(() => true, e => { if (e.code === 'ENOENT') return false; throw e })
    if (exists) {
      await this.assertAttached(story, thread)
      if (await git(thread.worktreePath, 'status', '--porcelain', '--untracked-files=all', '--ignored'))
        throw new StudioClientError(409, 'Thread worktree has uncommitted or ignored files; resolve them before deleting.')
    } else if ((await git(story.repoPath, 'worktree', 'list', '--porcelain', '-z')).split('\0').includes('worktree ' + thread.worktreePath)) {
      throw new StudioClientError(409, 'Thread worktree is missing but still registered with Git; repair it before deleting.')
    }
  }

  async removeThreadOwnedState(ownerId: string, id: string) {
    const thread = await this.store.getThread(ownerId, id)
    const story = await this.store.getStory(ownerId, thread.storyId, this.dataDir)
    this.assertStoryAllowed(story)
    // Preserve committed history in external local repositories and shared history refs.
    if (story.sourceKind !== 'local') {
      await this.assertOwnedRepo(story.repoPath)
      const worktrees = await git(story.repoPath, 'worktree', 'list', '--porcelain', '-z')
      if (worktrees.split('\0').includes('branch refs/heads/' + thread.branchName))
        throw new StudioClientError(409, 'Thread branch is still checked out.')
      const refs = await git(story.repoPath, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads/' + thread.branchName,
        'refs/noveltea/drafts/' + id + '/', 'refs/noveltea/rescue/' + id + '/')
      for (const line of refs.split('\n').filter(Boolean)) {
        const [ref, sha] = line.split(' ')
        if (ref !== 'refs/heads/' + thread.branchName && !ref!.startsWith('refs/noveltea/drafts/' + id + '/') && !ref!.startsWith('refs/noveltea/rescue/' + id + '/')) continue
        // Anchor the commit independently of the deleted Thread; forks and historical
        // checkpoint ancestry must not depend on the original Thread's private refs.
        await git(story.repoPath, 'update-ref', 'refs/noveltea/history/' + sha, sha!)
        await git(story.repoPath, 'update-ref', '-d', ref!, sha!)
      }
    }
    const sessionRoot = join(this.legacyDataDir, 'pi-sessions', piSessionPathSegment(ownerId), piSessionPathSegment(id))
    await this.removeOwnedDirectory(sessionRoot)
  }

  private async removeOwnedDirectory(path: string) {
    const info = await lstat(path).catch(e => { if (e.code === 'ENOENT') return null; throw e })
    if (!info) return
    if (!info.isDirectory() || info.isSymbolicLink() || await realpath(path) !== path)
      throw new StudioClientError(409, 'Studio storage path is redirected or unsafe.')
    await rm(path, { recursive: true })
  }

  async removeStoryInitialization(ownerId: string, id: string) {
    const story = await this.store.getStory(ownerId, id, this.dataDir)
    this.assertStoryAllowed(story)
    if (!story.initializationSha) return
    if (story.sourceKind === 'local') {
      if (await this.localRepo(story.repoPath) !== story.repoPath ||
          await realpath(await git(story.repoPath, 'rev-parse', '--path-format=absolute', '--git-common-dir')) !== story.localCommonDir)
        throw authError(409, 'Local repository identity changed.')
    } else await this.assertOwnedRepo(story.repoPath)
    const ref = 'refs/noveltea/initializations/' + segment(id)
    const entries = await git(story.repoPath, 'for-each-ref', '--format=%(refname) %(objectname)', ref)
    const sha = entries.split('\n').find(line => line.startsWith(ref + ' '))?.slice(ref.length + 1)
    if (!sha) return
    if (sha !== story.initializationSha) throw new StudioClientError(409, 'Story initialization ref differs from its retained baseline.')
    await git(story.repoPath, 'update-ref', 'refs/noveltea/history/' + sha, sha)
    await git(story.repoPath, 'update-ref', '-d', ref, sha)
  }

  async removeRepositoryStorage(ownerId: string, id: string) {
    const repository = await this.store.getRepository(ownerId, id)
    if (!repository) throw new StudioClientError(404, 'Repository not found.')
    if (repository.sourceKind === 'local') {
      if (this.authMode !== 'local') throw new StudioClientError(403, 'Local repositories are disabled.')
      return
    }
    const path = repository.sourceKind === 'managed' ? this.managedRepo(ownerId, id) : this.remotePath(ownerId, id)
    const root = resolve(path, '..')
    if (await lstat(path).then(() => true, e => { if (e.code === 'ENOENT') return false; throw e })) {
      await this.assertOwnedRepo(path)
      const worktrees = await git(path, 'worktree', 'list', '--porcelain', '-z')
      if (worktrees.split('\0').filter(s => s.startsWith('worktree ')).length !== 1)
        throw new StudioClientError(409, 'Repository has remaining linked worktrees; resolve them before deleting.')
    }
    await this.removeOwnedDirectory(root)
  }

  async removeThreadWorktree(ownerId: string, id: string) {
    return this.serialize(() => this.removeThreadWorktreeLocked(ownerId, id))
  }

  async removeThreadWorktreeLocked(ownerId: string, id: string) {
    const thread = await this.store.getThread(ownerId, id)
    const story = await this.store.getStory(ownerId, thread.storyId, this.dataDir)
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
