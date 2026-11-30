import { randomUUID } from 'node:crypto'
import { NoResultError } from 'kysely'
import type { ThreadKey } from '@noveltea/engine'
import type { StudioStore } from '../db/studio-store'
import type { StoryRepoManager } from './story-repo.server'
import type { EmbeddedTurnService } from './embedded-turn-service.server'
import { defaultGitProvider, assertRemoteAccess, resolveRemoteAccess, type RemoteAccess, type GitHosting } from './git-hosting.server'
import type { DraftReview, PublicationPreview, PublishRequest } from './publication'
import { authError } from './session.server'
import { commitShaSchema, pinnedHead, preflightRevision, pushPublication, verifyRemoteBranch, verifyPublicationTarget } from './publication-git.server'

const conflict = (message: string) => authError(409, message)
function assertDraft(link: DraftReview | null) {
  if (link && (!link.open || !link.draft)) throw conflict('Linked review is closed, merged or no longer a Draft.')
}

/** Provider REST and durable Publication intent live here; Git/native operations
 * take only an explicit revision and ephemeral credentials for the worker seam. */
export class PublicationService {
  constructor(private readonly store: StudioStore, private readonly repos: StoryRepoManager,
    private readonly turns: Pick<EmbeddedTurnService, 'withIdleThread'>, private readonly hosting: GitHosting, private readonly remoteProvider = defaultGitProvider) {}

  preview(key: ThreadKey, access?: RemoteAccess) { return this.run(key, undefined, access) }
  publish(key: ThreadKey, request: PublishRequest, access?: RemoteAccess) { return this.run(key, request, access) }

  private async run(key: ThreadKey, request?: PublishRequest, access?: RemoteAccess): Promise<PublicationPreview> {
    let entered = false
    try {
      return await this.turns.withIdleThread(key, async () => {
        entered = true
        const { thread, story, storyRoot } = await this.repos.resolveThread(key.ownerId, key.threadId)
        if (thread.archivedAt || story.archivedAt || story.repositoryArchivedAt || (story.sourceKind !== 'github' && story.sourceKind !== 'gitlab'))
          throw conflict('Publication requires an idle, remote-backed Thread.')
        if (!commitShaSchema.safeParse(thread.baseSha).success || !story.remoteRepoId || thread.publicationTargetState !== 'pinned' || !thread.publicationTargetBranch)
          throw conflict('Thread has no verified remote baseline.')
        const revision = { worktreePath: thread.worktreePath, storyRoot, baseSha: thread.baseSha!, remoteBranch: thread.branchName }
        const commitSha = await pinnedHead(revision, request?.commitSha)
        const authorized = await assertRemoteAccess(access ?? await resolveRemoteAccess(this.hosting, this.store, key.ownerId, story.sourceKind, story.remoteRepoId, story.connectionId),
          this.store, key.ownerId, story.sourceKind, story.remoteRepoId, story.connectionId)
        const { repo, token } = authorized
        const provider = access ? this.remoteProvider(authorized.kind) : (await this.hosting.access(key.ownerId, authorized.kind, authorized.connectionId)).provider
        const targetBranch = thread.publicationTargetBranch
        const credentials = { provider: provider.kind, cloneURL: authorized.cloneURL, token }
        await this.repos.refreshPublicationRemote(key.ownerId, story, authorized)
        await verifyPublicationTarget(revision, credentials, targetBranch)
        const prior = await this.store.getPublication(key.ownerId, key.threadId)
        if (prior && (prior.provider !== provider.kind || prior.remoteBranch !== thread.branchName || prior.targetBranch !== targetBranch ||
          (prior.phase === 'linked' && prior.number === null)))
          throw conflict('Stored Publication identity differs from the connected repository.')
        let linked = await provider.findDraftReview(token, repo, thread.branchName, targetBranch, prior?.number ?? undefined)
        const view: PublicationPreview = {
          provider: provider.kind, commitSha, baseSha: revision.baseSha, remoteBranch: thread.branchName,
          targetBranch: targetBranch, linked, ...await preflightRevision(revision, commitSha),
        }
        if (linked && (!linked.open || !linked.draft)) view.blockers.push('Linked review is closed, merged or no longer a Draft.')
        try {
          const remote = await verifyRemoteBranch(revision, credentials, commitSha)
          if (linked && !remote) view.blockers.push('The linked remote branch was deleted; reconcile it on the Git host.')
        }
        catch (error) {
          if (!(error instanceof Response) || error.status !== 409) throw error
          view.blockers.push((await error.json() as { error: string }).error)
        }
        if (!request) return view
        assertDraft(linked)
        if (view.blockers.length) throw conflict(view.blockers.join(' '))
        if (view.protectedFindings.length && request.confirmProtectedCanon !== true)
          throw conflict('Explicitly confirm the Protected canon changes before Publication.')

        const intent = { id: prior?.id ?? randomUUID(), threadId: key.threadId, provider: provider.kind,
          remoteBranch: thread.branchName, targetBranch: targetBranch, headSha: commitSha }
        const save = (phase: 'pending' | 'linked', review: DraftReview | null) =>
          this.store.savePublication(key.ownerId, { ...intent, phase, number: review?.number ?? null, url: review?.url ?? null })
        // Refresh linked status immediately before mutation, since validation and
        // remote ancestry inspection may take time. A provider-side state change
        // racing the Git push cannot be made atomic across both systems.
        if (linked) {
          linked = await provider.findDraftReview(token, repo, thread.branchName, targetBranch, linked.number)
          if (!linked) throw conflict('Linked Draft review no longer exists.')
          assertDraft(linked)
        }
        // Commit intent before any side effect, including a re-publication.
        await verifyPublicationTarget(revision, credentials, targetBranch)
        await save('pending', linked)
        await pushPublication(revision, credentials, commitSha)
        if (!linked) {
          // A previous request could have reached the provider despite timing
          // out. Reconcile again before attempting creation.
          linked = await provider.findDraftReview(token, repo, thread.branchName, targetBranch)
          assertDraft(linked)
          if (!linked) linked = await provider.createDraftReview(token, repo, thread.branchName, targetBranch, 'NovelTea Studio: ' + thread.title)
          await save('pending', linked)
        }
        // A normal branch push automatically updates the existing review; no
        // metadata mutation can reopen it or toggle its Draft status.
        linked = await provider.findDraftReview(token, repo, thread.branchName, targetBranch, linked.number)
        assertDraft(linked)
        if (!linked || linked.headSha !== commitSha)
          throw conflict('Draft review has not yet confirmed the pushed revision; retry to reconcile.')
        await save('linked', linked)
        return { ...view, linked }
      })
    } catch (error) {
      if (error instanceof Response) throw error
      if (error instanceof NoResultError) throw authError(request ? 409 : 404, 'Thread not available for Publication.')
      if (!entered) throw conflict('Thread is busy or has an unfinished Turn.')
      throw error
    }
  }
}
