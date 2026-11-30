import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'
import type { StudioStore } from '../db/studio-store'
import type { RepositoryBootstrapIntents } from '../db/studio-db'
import type { GitHostingProvider, RemoteAccess } from './git-hosting.server'
import { remoteGit } from './remote-git.server'
import { authError } from './session.server'

export type BootstrapConsent = { consent: true; branch?: string; abandonUncertain?: boolean }
type Git = (cwd: string, ...args: string[]) => Promise<string>
const conflict = (message: string) => authError(409, message)

/** The bootstrap commit is retained in the owner-scoped Repository's common
 * Git store before recording intent. The subsequent partial acquisition
 * imports into this store rather than replacing it. */
export async function bootstrapRepository(options: {
  store: StudioStore; repositoryId: string; access: RemoteAccess; provider: GitHostingProvider
  consent?: BootstrapConsent; path: string; git: Git; prepare: () => Promise<void>
}) {
  const { store, repositoryId, access, provider, consent, path, git, prepare } = options
  const { ownerId, kind, token, connectionId } = access
  const inspect = async () => {
    const repo = await provider.getRepository(token, access.repo.id)
    if (!repo || repo.id !== access.repo.id || provider.cloneURL(repo) !== access.cloneURL)
      throw conflict('Repository identity or location changed. Refresh the registered Repository.')
    const raw = await remoteGit(dirname(path), kind, token, 'ls-remote', '--symref', '--', access.cloneURL)
    const refs = new Map<string, string>()
    let headBranch: string | undefined
    for (const line of raw.split('\n').filter(Boolean)) {
      const [value, ref, extra] = line.split('\t')
      if (extra !== undefined || !value || !ref) throw conflict('Remote refs could not be verified.')
      if (value.startsWith('ref: ') && ref === 'HEAD' && value.startsWith('ref: refs/heads/')) {
        headBranch = value.slice('ref: refs/heads/'.length)
      } else if (/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(value) && (ref === 'HEAD' || ref.startsWith('refs/'))) {
        refs.set(ref, value)
      } else throw conflict('Remote refs could not be verified.')
    }
    return { repo, refs, headBranch }
  }
  const save = (input: Omit<RepositoryBootstrapIntents, 'ownerId' | 'createdAt' | 'updatedAt'>, previous?: RepositoryBootstrapIntents) =>
    store.saveBootstrapIntent(ownerId, input, connectionId, previous)
  let intent = await store.bootstrapIntent(ownerId, repositoryId)
  // Inspect before allocating storage or recording consent.
  let observed = await inspect()
  const exact = (i: RepositoryBootstrapIntents) =>
    observed.repo.defaultBranch === i.targetBranch && observed.headBranch === i.targetBranch &&
    observed.refs.get('refs/heads/' + i.targetBranch) === i.proposedSha &&
    observed.refs.get('HEAD') === i.proposedSha
  const transition = async (state: string, observedSha: string | null = null) => {
    if (!intent) throw new Error('Bootstrap intent missing')
    intent = await save({ ...intent, state, observedSha }, intent)
  }
  if (intent && ['prepared', 'pushing', 'uncertain'].includes(intent.state)) {
    const retained = await git(path, 'rev-parse', '--verify', 'refs/noveltea/bootstrap/' + intent.id + '^{commit}').catch(() => '')
    if (retained !== intent.proposedSha) throw conflict('Retained bootstrap commit is missing or differs from its recorded intent. Restore local storage.')
    if (exact(intent)) await transition('confirmed', intent.proposedSha)
    else if (observed.refs.size) {
      await transition('conflict', observed.refs.get('refs/heads/' + intent.targetBranch) ?? null)
      throw conflict('Repository was initialized concurrently or its default branch differs. Refresh before creating a Story.')
    } else if (intent.state !== 'prepared') {
      if (!consent?.abandonUncertain) throw conflict('Previous bootstrap outcome is uncertain. No refs are visible; explicitly abandon that attempt before starting a new one.')
      await transition('abandoned')
      // Never replay the previous commit. A separate explicit confirmation
      // is required to initiate a replacement attempt.
      throw conflict('Previous bootstrap attempt abandoned after verifying empty refs. Confirm a new bootstrap to continue.')
    }
  }
  if (observed.refs.size) {
    if (!observed.repo.defaultBranch || observed.headBranch !== observed.repo.defaultBranch ||
        !observed.refs.has('refs/heads/' + observed.repo.defaultBranch))
      throw conflict('Repository has refs but no verified default branch. Initialize or configure its default branch on the Git host.')
    return observed.repo
  }
  if (consent?.abandonUncertain) throw conflict('No uncertain attempt to abandon. Explicitly confirm a fresh bootstrap without abandonment.')
  if (!consent?.consent) throw conflict('Repository is empty. Explicitly authorize a neutral initial commit (no Story files) before creating a Story.')
  if (intent?.state === 'confirmed') throw conflict('Previously confirmed bootstrap is now missing. Restore the Repository on the Git host.')
  const branch = observed.repo.defaultBranch || observed.headBranch || consent.branch?.trim()
  if (!branch || (consent.branch && consent.branch.trim() !== branch) ||
      (observed.headBranch && observed.headBranch !== branch) ||
      !await git(dirname(path), 'check-ref-format', 'refs/heads/' + branch).then(() => true, () => false))
    throw conflict('Select the configured default branch or a valid initial branch.')
  if (intent?.state === 'prepared' && intent.targetBranch !== branch)
    throw conflict('Prepared bootstrap uses a different branch. Retry with its original branch.')
  await prepare()
  if (intent?.state !== 'prepared') {
    const id = randomUUID()
    const tree = await git(path, 'hash-object', '-t', 'tree', '-w', '/dev/null')
    const proposedSha = await git(path, '-c', 'user.name=NovelTea Studio', '-c', 'user.email=studio@local.invalid',
      '-c', 'commit.gpgsign=false', 'commit-tree', tree, '-m', 'Initialize empty Repository (' + id + ')')
    await git(path, 'update-ref', 'refs/noveltea/bootstrap/' + id, proposedSha)
    intent = await save({ id, repositoryId, provider: kind, remoteRepoId: observed.repo.id, targetBranch: branch,
      expectedState: 'empty', proposedSha, state: 'prepared', observedSha: null }, intent)
  }
  const ref = 'refs/noveltea/bootstrap/' + intent.id
  const sha = await git(path, 'rev-parse', '--verify', ref + '^{commit}')
  if (sha !== intent.proposedSha) throw conflict('Retained bootstrap commit differs from the prepared intent.')
  // Claim durably before the remote write. A crashed pushing attempt is only
  // reconciled, never replayed, even if no refs are currently advertised.
  await transition('pushing')
  try {
    observed = await inspect()
    if (observed.refs.size || (observed.repo.defaultBranch && observed.repo.defaultBranch !== branch) ||
        (observed.headBranch && observed.headBranch !== branch)) {
      if (exact(intent!)) { await transition('confirmed', sha); return observed.repo }
      await transition('conflict', observed.refs.get('refs/heads/' + branch) ?? null)
      throw conflict('Repository changed before bootstrap. Refresh and retry.')
    }
    const registered = await store.getRepository(ownerId, repositoryId)
    if (!registered || registered.archivedAt || registered.connectionId !== connectionId ||
        registered.remoteRepoId !== access.repo.id || registered.remoteFullName !== observed.repo.fullName ||
        !await store.gitConnection(ownerId, kind, connectionId))
      throw conflict('Repository authorization changed before bootstrap. Reconnect or retry.')
    // An empty expected old value is a create-only lease: it can NEVER
    // overwrite an existing branch, even when another writer wins the race.
    // Git cannot atomically assert that other refs did not appear meanwhile.
    await remoteGit(path, kind, token, 'push', '--force-with-lease=refs/heads/' + branch + ':', '--',
      access.cloneURL, ref + ':refs/heads/' + branch)
  } catch (error) {
    if (intent!.state !== 'pushing') throw error
    // The transport may have succeeded even when its response was lost.
    await transition('uncertain')
  }
  try { observed = await inspect() }
  catch {
    if (intent!.state === 'pushing') await transition('uncertain')
    throw conflict('Bootstrap outcome could not be verified. Retry to reconcile; no commit will be replayed.')
  }
  if (exact(intent!)) {
    await transition('confirmed', sha)
    return observed.repo
  }
  if (observed.refs.size) {
    await transition('conflict', observed.refs.get('refs/heads/' + branch) ?? null)
    throw conflict('Bootstrap did not establish the intended default branch and commit. Inspect the Repository on the Git host.')
  }
  if (intent!.state === 'pushing') await transition('uncertain')
  throw conflict('Bootstrap outcome is uncertain or the Git host refused the initial push. Retry to reconcile or explicitly abandon the attempt.')
}
