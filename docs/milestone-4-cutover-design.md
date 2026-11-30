# Milestone 4 persistent design and maintenance cutover

**Status: approved by the maintainer on 2026-11-30 (#48).**
Approved design revision: 165291b. Parent #47 and ADRs
0011–0014 control this design. Source baseline: b5529f2ddbe6b49d3a1bdeafa54221ceef7698e3
(0003_multi_user). Approval authorizes schema and storage implementation on the shared
cutover integration branch, not live deployment or destructive operations
on existing live data. Changes to the persistent contract reopen the
approval gate.

## 1. Existing state and boundaries

The current Kysely schema is defined in
`apps/web/src/db/migrations.ts` (0001_initial, 0002_steering_delivery,
0003_multi_user) and generated in `studio-db.ts`. Stories currently own
sourceKind (managed/local/github/gitlab), repoPath, storySubdir, nullable
remoteRepoId/remoteFullName/defaultBranch. Threads own branchName, worktreePath,
nullable baseSha, parentThreadId/forkedFromCheckpointId/forkedFromCommitSha,
mode, role/budget override JSON, archivedAt and timestamps. Publications are
unique per owner/Thread and persist provider, remoteBranch, targetBranch,
headSha, pending/linked phase, nullable number/url. No separate Turn table:
LangGraph checkpoints, Thread messages and steering are authoritative.
Better Auth stores encrypted OAuth tokens in accounts
(`auth.server.ts`); `StudioStore.gitAccountId` chooses the first matching
owner/provider account ordered by createdAt, id; `git-hosting.server.ts` resolves
that account through Better Auth. No per-Story account ID was stored.
Publication currently compares its prior target against the provider default
and rejects disagreement; the new model must not perpetuate that behavior.

Web retains OAuth, provider metadata, credentials and refresh authority; trusted
worker retains Git, native CLI, checkpoint and Publication mutation. Controller
receives only mount authority. No new database, daemon, runtime compatibility
adapter, discovery table or activity ledger. Local mode keeps the existing
loopback-only boundary.

## 2. Exact target relational contract

Names below use Kysely camelCase; physical names use CamelCasePlugin snake_case.
All tables use the existing common Kysely connection. T = SQL TEXT, I = INTEGER;
timestamps are T in UTC ISO-8601 milliseconds using studioTimestamp; hashes and
IDs are T, not provider numbers. N = nullable, R = NOT NULL. All columns have
**no SQL default** unless stated. No auto-increment. App supplies timestamps and
UUIDs. State comparisons use exact case-sensitive values; use binary/C collation
for identity and path fields where the backend/database default differs.
Identifiers and Git refs validated at the service boundary, not by dialect regex.
All FKs immediate, ON UPDATE NO ACTION, ON DELETE RESTRICT unless specified.
All new PK/FK/UNIQUE/CHECK and indexes use snake_case names; PK names
<table>_pk, unnamed owner FK names <table>_owner, otherwise names below.
Existing unchanged constraints retain their definitions; PK indexes implicit.

Unchanged: users, ownerSettings, sessions, accounts, verifications, rateLimits,
piCredentials, threadMessages, threadSteering, publications retain every column,
default, PK, FK, index and existing data from 0003. Add only the non-mutating
unique index `accounts_git_identity` on accounts(userId, providerId, accountId, id)
to support the exact four-column FK; Better Auth account fields/ownership are
unchanged. The existing unique(providerId, accountId) remains. Account deletion
must be handled through the Studio login lifecycle, including Better Auth
account-deletion hooks, not direct unlink calls bypassing the FK.

### gitConnections

| Column(s) | Type | Required/default |
| --- | --- | --- |
| id, ownerId | T | R |
| provider, providerAccountId | T | R |
| displayIdentity | T | N |
| authorizationSource | T | R |
| state | T | R |
| loginAccountId | T | N |
| ciphertext, accessExpiresAt, refreshExpiresAt | T | N |
| revision | I | R default 0 |
| refreshLeaseId, refreshLeaseExpiresAt | T | N |
| createdAt, updatedAt | T | R |

PK id; FK ownerId -> users.id CASCADE; UNIQUE git_connections_identity
(ownerId,provider,providerAccountId); UNIQUE git_connections_owner_provider_id
(ownerId,provider,id); FK git_connections_login_account
(ownerId,provider,providerAccountId,loginAccountId) -> accounts(userId,providerId,accountId,id).
CHECK git_connections_provider: provider IN (github,gitlab).
CHECK git_connections_source: authorizationSource IN (login,independent).
CHECK git_connections_state: state IN (connected,reauthorize,disconnected).
CHECK git_connections_credential_source:
* login: loginAccountId IS NOT NULL and ciphertext/accessExpiresAt/refreshExpiresAt
  and both lease columns IS NULL.
* independent: loginAccountId IS NULL; connected requires ciphertext IS NOT NULL;
  reauthorize/disconnected require ciphertext and both expiry fields IS NULL.
CHECK git_connections_lease: lease fields both NULL or both non-NULL; latter
requires independent + connected. Independent connected rows may have NULL
expiry if provider supplies none; no expiry may exist without ciphertext.
CHECK git_connections_revision: revision >= 0 (reject overflow, no wrap).
INDEX git_connections_owner_state(ownerId,state,provider).

Connection identity never changes; reconnect updates the existing ID. A login
row references exactly one Better Auth grant; no token copy, no second refresh
authority. A login-backed disconnect disables Git access but not login; keep the
FK until an explicit independently authorized same-identity transition (including
before unlink). Last-login removal is serialized with account linking/unlinking
under the owner guard. Independent credentials use versioned AES-256-GCM
(v1, random 12-byte IV, 16-byte tag, base64 envelope; canonical JSON array
[v1,ownerId,provider,providerAccountId,id] as AAD); dedicated 32-byte
NT_GIT_CREDENTIAL_KEY, no fallback to Pi/Better Auth keys. Envelope contains
access token, nullable refresh token and scope/type; expiry metadata is UTC text.
Missing/wrong key fails closed, never discards credentials.

Independent refresh: under connection guard CAS revision/state and acquire a
random lease with expiry; commit before network call. Only that lease holder may
call provider refresh; CAS the exact lease+revision to replace ciphertext/expiry,
increment revision and clear lease in one transaction. Other requests wait boundedly
or return retryable busy; expired lease is an uncertain rotating-token outcome,
NOT permission to reuse the token: atomically clear credentials/lease, advance
revision and require reauthorization. On ambiguous provider error or crash use
same rule; stale success cannot overwrite disconnect/reconnect. No network effects
inside replayable transactions. Login-backed refresh remains exclusively Better
Auth's responsibility: web wraps all access-token refresh and sign-in/account
updates affecting the same grant in cross-process owner/account coordination,
never invokes the independent refresh path. Before unlink, fresh independent
authorization of the exact same identity replaces source under owner+connection
guard and removes FK reference atomically; then unlink, preserving bindings.
Do not transfer old refresh tokens. Disable raw Better Auth endpoints that
could circumvent lifecycle guards. Independent callback binds authenticated owner,
provider, intended identity/operation, one-use state and PKCE where supported.

### repositories

| Column(s) | Type | Required/default |
| --- | --- | --- |
| id, ownerId, sourceKind | T | R |
| provider, remoteRepoId, remoteFullName, defaultBranch | T | N |
| connectionId, bindingState | T | N |
| localRepoPath, localCommonDir | T | N |
| createdAt, updatedAt | T | R |
| archivedAt | T | N |

PK id; FK ownerId -> users.id CASCADE; UNIQUE repositories_owner_id(ownerId,id);
UNIQUE repositories_remote_identity(ownerId,provider,remoteRepoId);
UNIQUE repositories_local_root(ownerId,localRepoPath);
UNIQUE repositories_local_common(ownerId,localCommonDir);
FK repositories_connection(ownerId,provider,connectionId) ->
gitConnections(ownerId,provider,id).
CHECK repositories_source:
* remote: sourceKind=remote, provider IN (github,gitlab) AND provider IS NOT NULL,
  remoteRepoId non-NULL/nonempty; local fields NULL. remoteFullName/defaultBranch
  nullable for unknown legacy metadata or genuinely unborn branch.
  bindingState=bound and connectionId non-NULL, OR bindingState=unresolved and
  connectionId NULL; bindingState NOT NULL.
* managed: sourceKind=managed; all remote, binding and local fields NULL.
* local: sourceKind=local; localRepoPath and localCommonDir non-NULL/nonempty;
  all remote and binding fields NULL.
INDEX repositories_owner_catalog(ownerId,archivedAt,createdAt,id);
INDEX repositories_bound_connection(ownerId,provider,connectionId).
Use explicit IS NOT NULL in conditional CHECKs to avoid SQL UNKNOWN passing.
NULL distinct uniqueness in both supported databases is intentional.

No stored remote URL: derive credential-free HTTPS clone URL from verified
provider metadata, check host/identity; Git config contains no credentials.
remoteFullName/defaultBranch are mutable metadata, not identity. For local
registration, canonical realpath of selected Git top-level AND absolute common
Git dir; reject symlinks, nested Studio roots and noncanonical linked checkout
aliases sharing the same common dir for this owner. Revalidate realpath/common
identity on use; do not silently accept path relocation. Two owners may register
the same external local source only in local mode under existing host policy;
coordinate mutations of its common dir globally. OAuth mode never registers
arbitrary host paths. Managed identity is the internal ID, no local path column.

### stories (replacement table)

| Column(s) | Type | Required/default |
| --- | --- | --- |
| id, ownerId, repositoryId, title, storySubdir | T | R |
| initializationSha, initializationBaseSha, initializationTargetBranch | T | N |
| createdAt, updatedAt | T | R |
| archivedAt | T | N |

PK id; retain UNIQUE stories_owner_id_id(ownerId,id); FK ownerId -> users.id
CASCADE; FK stories_repository(ownerId,repositoryId) -> repositories(ownerId,id).
UNIQUE stories_repository_directory(ownerId,repositoryId,storySubdir).
CHECK stories_initialization: initializationSha NULL implies base and target NULL;
otherwise base and target are both non-NULL (remote) or both NULL (managed/local).
Require same-row valid SHA/ref and remote/nonremote applicability in transaction;
cross-table rules checked on every write. Initialization columns represent
retained minimal local commit; for remote, base is actual upstream parent,
target pinned branch, never substitute the local commit for the upstream base.
Keep ref refs/noveltea/initializations/<storyId> until explicit Story deletion;
retain even after first publication (upstream presence determines future starting
point). New managed/local initialization uses the same retention ref where needed.
No legacy initialization values invented.
INDEX stories_owner_catalog(ownerId,archivedAt,createdAt,id);
INDEX stories_repository_catalog(ownerId,repositoryId,archivedAt,id).
Remove sourceKind, repoPath, remoteRepoId, remoteFullName, defaultBranch.

Canonical storySubdir = slash-separated literal Git directory, empty string
only in non-sandbox local mode for an existing local or managed root. New
managed Stories always initialize a nonempty directory; remote root unsupported. No leading/trailing/repeated slash, . or ..
segments, case-insensitive .git, backslash, control chars; reject unsupported
sandbox projection components (leading dot, comma, equals) for sandbox mode.
No Unicode normalization or case folding of Git paths; verify actual filesystem
case/normalization behavior and reject aliases that map to the same directory.
SQL CHECK stories_path_shape: empty OR (not starting/ending slash and no '//');
remaining byte/component checks at API and migration preflight. Under owner and
Repository guards, read all directories including archived, reject equality,
root overlap or either directory followed by '/' being a prefix of the other;
compare literal strings, not unescaped LIKE. Hold lock across check+insert/update
transaction. Concurrent registration acquires owner guard even for a not-yet
existing Repository; unique constraints are final backstop. No cross-owner
remote reservation. Archive flags are independent; effective archival is derived.

### threads (replacement table)

| Column(s) | Type | Required/default |
| --- | --- | --- |
| id, storyId, ownerId, title, branchName, worktreePath | T | R |
| parentThreadId, forkedFromCheckpointId, forkedFromCommitSha, baseSha | T | N |
| defaultMode, roleOverridesJson, budgetOverridesJson | T | R |
| publicationTargetBranch, publicationTargetState | T | N |
| archivedAt, lastAccessedAt | T | N |
| createdAt, updatedAt | T | R |

All existing constraints/defaults retained (including defaultMode CHECK,
owner FK CASCADE, stories composite FK CASCADE, threads_owner_id_id UNIQUE).
No new parentThreadId FK: legacy ancestry can refer to a deleted Thread and
must survive; new forks verify same-owner/same-Story parent at creation.
CHECK threads_target: (state IS NULL AND branch IS NULL) OR (state IS NOT
NULL AND ((state='pinned' AND branch IS NOT NULL AND branch<>'') OR
(state='unresolved' AND branch IS NULL))). Thus SQL UNKNOWN cannot allow
a branch with NULL state. Cross-table validation requires
non-NULL state for remote Threads; pinned is intent, not proof branch still exists.
Keep baseSha nullable for legacy; new remote Threads require verified upstream
base. Missing/unverifiable base blocks Publication, not offline reading.
Existing threads_story index retained. Add threads_recent(ownerId,storyId,
archivedAt,lastAccessedAt,id), threads_owner_recent(ownerId,archivedAt,
lastAccessedAt,id), threads_owner_activity(ownerId,archivedAt,updatedAt,id).
NULL lastAccessedAt sorts last explicitly; fallback updatedAt/createdAt only
for ordering, never represent it as actual access. Write timestamp only upon
successful navigation, monotonic max across concurrent requests. Target change
requires explicit author resolution and verified relationship to base; never
retarget an existing linked Publication silently. Fork inherits source target
and base. Thread branch globally generated as studio/<id>; no change to
historic branch strings. worktreePath absolute and unique by deterministic
construction; add UNIQUE threads_worktree_path(worktreePath) after preflight.

### repositoryBootstrapIntents

One durable row per Repository for the current/last attempt; no generic job table.

| Column(s) | Type | Required/default |
| --- | --- | --- |
| ownerId, repositoryId, provider, remoteRepoId, targetBranch | T | R |
| id, proposedSha, expectedState, state | T | R |
| observedSha | T | N |
| createdAt, updatedAt | T | R |

PK(ownerId,repositoryId), UNIQUE repository_bootstrap_attempt(id);
FK repository_bootstrap_identity(ownerId,repositoryId,provider,remoteRepoId) ->
repositories(ownerId,id,provider,remoteRepoId) (add UNIQUE repositories_bootstrap_identity
on those columns); FK ownerId -> users.id CASCADE.
CHECK repository_bootstrap_expected: expectedState='empty';
CHECK repository_bootstrap_provider: provider IN (github,gitlab);
CHECK repository_bootstrap_lifecycle: state IN
(prepared,pushing,uncertain,confirmed,conflict,abandoned).
CHECK repository_bootstrap_confirmed: state<>'confirmed' OR
(observedSha IS NOT NULL AND observedSha=proposedSha);
conflict may have unknown observed SHA (e.g. tag only). INDEX
repository_bootstrap_state(ownerId,state,updatedAt).
No SQL defaults. Keep exact neutral commit under
refs/noveltea/bootstrap/<attemptId> before persisting intent. Record explicit
consent and target in the prepared row; verify identity and all advertised refs
with bound credentials, claim prepared->pushing durably before non-force
create-only push (empty expected old ref), recheck refs before push and
verify default branch/SHA afterward. On uncertainty never retry blindly:
inspect all refs and intended branch, confirm only exact SHA and default
branch; otherwise conflict or explicit abandon after proving empty. A
replacement attempt requires fresh consent and terminal reconciled predecessor,
new ID/commit; keep old commit ref until explicit cleanup. No remote operation
inside a DB transaction. Remote races across refs are not globally atomic;
never force overwrite. Repository deletion removes intent only as explicitly
confirmed dependent cleanup.

### Concurrency and deletion

Extend WriteGuard with repository/connection; keep current SQLite
BEGIN IMMEDIATE + process FIFO/finite retry and PostgreSQL sorted,
schema-scoped advisory xact locks. Every catalog/lifecycle write locks owner
and affected Repository/Story/Thread/connection keys as applicable (owner
serializes all such operations initially; no need for extra lock tables).
Acquire all guards before reading/checking; no nested transaction or external
effect in replayable callback. Remote/Git work outside transaction uses a
trusted single worker per deployment plus per-Repository and per-Thread
operation mutexes; block competing destructive operations until released;
cross-process maintenance exclusivity is mandatory. Do not scale multiple
writers until a cross-process Git operation lease is designed and approved.
Controller leases coordinated with worker. Owner-scoped SQL joins/FKs throughout;
provider binding rechecked before every remote call. Restrict Repository
deletion until dependent Stories/Threads/checkpoints/worktrees are explicitly
removed. Delete in order bootstrap, dependent Threads/Stories, Repository;
retain external local source and remote repository/branches/PR/MRs.
User deletion, if exposed, must first run the same explicit cleanup and detach
login-backed connections before account/user cascade (do not depend on cascade
order across RESTRICT FKs).

## 3. Offline backfill and migration numbering

No provider calls, token refresh, remote Git fetch, or network during
inventory, SQL, conversion or offline integrity certification. Inventory
produces a canonical sorted manifest keyed by owner/Story/Thread, input
migration history, source layout and content fingerprints; converter and SQL
consume the same immutable reviewed plan. Stable generated IDs use UUIDv5
namespace 29a81404-6128-4d07-9282-eac556fe8237 and UTF-8 JSON array key
['repository',ownerId,'remote',provider,remoteRepoId] or
['repository',ownerId,'local',canonicalCommonDir] or
['repository',ownerId,'managed',legacyStoryId];
connection key ['connection',ownerId,provider,providerAccountId].
Never reassign existing user, Story, Thread, Publication or account IDs.
Detect any collision with distinct inputs as fatal.

* Managed: each distinct verified legacy managed repository gets one internal ID
  from original Story ID; multiple rows claiming same owned common dir are an
  inventory conflict, not an automatic merge. Preserve existing local Git
  commits; no evidence of a new-model unpublished baseline, so leave
  initialization fields NULL. New initialization occurs only on explicit action.
* Local: verify actual Git top-level/common-dir realpaths, group by owner and
  common dir only if selected roots are identical and canonical. Different
  linked checkout roots or missing/aliased paths require review; never guess
  same repository from remote URL or filename. External source never moved.
* Remote: group strictly by owner, provider, nonempty stable remoteRepoId.
  Missing stable identity blocks plan until manually evidenced, never substitute
  name/path. Equal fullName/defaultBranch values can be carried forward; if
  nonidentical, report conflict, keep unknown metadata NULL pending verified
  refresh (and per-Thread original evidence in reviewed manifest); never pick
  newest by timestamp. Verify old cache identity/paths, credential-free Git
  remote configuration and provider namespace. A rename does not split identity.
  Distinct remote IDs with same name remain distinct, no alias by name.
* Normalize legacy directory (collapse redundant '/' and '.' only if actual
  canonical directory matches and safe; map legacy root '.' to empty where
  allowed); compare exact and effective filesystem names, include archived and
  unmaterialized rows. Duplicate/ancestor roots block migration for that
  deployment until explicitly resolved with preservation of every ID and
  associated history. No automatic delete, rename or merge.
* Accounts: create a login-backed connection for each recognized valid
  owner/provider/account identity (no token copying/decryption). state connected
  if stored grant exists and is not demonstrably expired without refresh;
  otherwise reauthorize. No display identity inferred from another account;
  NULL when unavailable. Bind legacy remote Repository only if selected account
  can be established: sole matching account or consistent retained evidence of
  historically selected account (old query order createdAt,id is reproducible
  but alone does not prove historic selection if multiple or account changes).
  If absent/ambiguous or grant missing, binding unresolved and connectionId NULL
  (known identity with expired grant may stay bound to reauthorize).
  Existing accounts and ciphertext bytes unchanged. Report reasons/affected IDs
  in protected migration report; no guessed identity. No independent credentials
  created. Rebinding later requires same stable remote identity verification.
* Threads: Publication targetBranch is authoritative for its Thread, preserve
  entire row byte-for-byte; conflicting provider/branch/Story identity blocks
  plan. For unpublished remote Threads, use original Story defaultBranch from
  the old row, which createThread/refreshRemote refused to change, only when
  verified against retained origin branch/ref evidence and base ancestry; forks
  inherit source target when evidenced, including from preserved parent/fork
  checkpoint evidence. If missing/conflicting/unknown, leave target unresolved
  and branch NULL; do not use today's default or guess main. Publication takes
  precedence over inferred target; flag incompatible lineage for review. A
  missing target remotely later is not a reason to change the pinned value.
  Preserve baseSha NULL or original literal value; if invalid/nonexistent
  require explicit recovery before Publication and fail integrity if a claimed
  retained commit cannot be located. Local/managed target fields NULL.
  lastAccessedAt NULL for all old Threads (no access evidence). Existing archive,
  timestamps, IDs, settings, messages, steering, auth, Pi records unchanged.
  New Repository timestamps = min/max of grouped Story createdAt/updatedAt;
  Git connection timestamps copied from account; new archive flags NULL.
  No bootstrap intents for legacy rows. SQL writes final worktreePath from
  manifest, not independently recomputed.

#49 extracts 0001–0003 unchanged; no renamed history entries.
#51 introduces **0004_git_connections** (account identity unique index,
gitConnections and connection backfill), **0005_repository_catalog** (repositories,
Story/Thread normalization, bootstrap, indexes and generation receipt below).
Both forward-only. Kysely's migrator owns transaction boundaries; if both
versions run in one transaction a fault between them must roll back both,
otherwise only a verified 0004-only maintenance state may resume 0005.
Migration registry must refuse downgrade of these versions:
coordinated restore is the rollback, not SQL down. 0005 consumes verified
offline manifest; fresh empty database uses empty plan and initializes generation
via maintenance/init. Populated upgrade must refuse without the approved
maintenance plan/receipt even in local automatic startup. #49 must not embed
these new decisions before approval.

SQLite cannot drop a referenced parent with FKs active (current 0003 explicitly
avoids this). Use transactional shadow-table graph rebuild in 0005 on both
engines: create repositories; create stories_next, threads_next, messages_next,
steering_next, publications_next with constraints referencing the new parents,
copy validated exact rows (transformed only Stories/Threads); validate counts,
FKs, invariant rows; drop originals leaf-first, threads then stories; rename
new parents/children to final names (FK references track rename); create final
named indexes after dropping originals. PostgreSQL constraint/index names
schema-scoped where required: use temporary unique names for new PK/UNIQUE
indexes and rename PG constraints after old removal; SQLite use final
constraint names on shadows (table scoped), create named indexes after swap.
No FK disable, no cascading drop, no SQL outside transaction except journal
protocol. Explicitly check SQLite foreign_key_check/integrity_check and
PostgreSQL constraints/catalog; verify with real migrations and injected failure.
Use common Kysely statements except necessary dialect constraint rename and
catalog checks. Preserve unrelated tables untouched. FK cascade paths tested.

Regenerate studio-db.ts with existing kysely-typegen-cli.ts; extend parity CLI
to compare actual columns/default values, PK/unique/FK/check/index semantics and
behavioral constraint tests on both engines. No hand-edited generated types.
Controller today has SELECT on entire public.threads/stories; after alignment
revoke table grants, grant schema usage and column SELECT only:
threads(owner_id,id,story_id,worktree_path,archived_at),
stories(owner_id,id,repository_id,story_subdir,archived_at),
repositories(owner_id,id,source_kind,archived_at) plus generation receipt columns
below. No accounts, connection credentials, Publications, checkpoints or DML.
Controller derives paths from owner/Repository/Thread IDs and validates effective
archive for write mounts; never trust RPC path. SQLite controller remains
read-only connection/file in current topology; it lacks column grants, so mount
read-only and restrict process/query surface, no credentials passed to controller
API or sandbox. Confirm actual negative permissions in certification.

## 4. Storage inventory and exact conversion

### Layout

D = canonical STUDIO_DATA_DIR (default .local/studio, Compose /data);
W = canonical STUDIO_GIT_CACHE_DIR (default D+'-git', Compose /cache),
separate non-symlink roots. All owner/Repository/Thread path segments must pass
existing safe ID checks. Relative paths below are within W except where noted.

| Source | Existing common checkout | Existing Thread worktree | Target common checkout | Target Thread worktree |
| --- | --- | --- | --- | --- |
| remote | remotes/O/S/repo | remotes/O/S/worktrees/T | remotes/O/R/repo | remotes/O/R/worktrees/T |
| managed | managed/O/S/repo | managed/O/S/worktrees/T | managed/O/R/repo | managed/O/R/worktrees/T |
| local | external repoPath | worktrees/O/T | external canonical localRepoPath | worktrees/O/T |

O/S/R/T = owner/Story/Repository/Thread ID, respectively. Story root =
worktreePath + normalized Story directory. Historic local non-sandbox layout
D/repos/O/S and D/worktrees/O/T is explicitly recognized by current
StoryRepoManager.assertStoryAllowed/assertThreadPath; enumerate and convert
these too, not just /cache. The new runtime accepts only target paths. Use
existing non-bare primary checkout format for migrated repositories, keep it
unmaterialized for remote; classify legacy primary checkouts as described
below before deciding whether working state needs preservation. No gratuitous
repack or shallow conversion.
New acquisitions (#54) use partial clone contract. Existing migrated full
history is retained, not forcibly made shallow. Existing full Thread worktrees
stay full in the **offline integrity stage**; #54 aligns them with sparse
worktree policy under maintenance as a separate verified operation, never
discard dirty outside-Story data or change the index to make migration pass.

### Inventory (read-only, no lazy fetch)

Require Git version supporting worktree repair, rev-parse absolute path format,
object-format query and NUL output; record actual version and Git config.
Use trusted subprocess environment, disable system/global config, hooks,
credential helpers, external diff/filter execution and network
(GIT_NO_LAZY_FETCH=1 plus egress denial); run all commands with literal paths,
binary-safe/NUL parsing. Abort on unknown config extensions, alternates to
unowned stores, unsupported object format, missing stores with retained history,
stale/prunable worktree metadata, locks/in-flight Git operation or unexpected
path outside planned roots. Unreferenced directories, worktree registrations
without rows, refs without rows, incoming-* staging dirs, and orphan
checkpoints are inventoried, never silently cleaned; explicit resolution
required if not provably safe to retain. An evicted remote cache with zero
Threads and no retained state may remain absent; no network reconstruction.

For remote primary checkouts, distinguish the storage scaffold created by
StoryRepoManager.clone (git clone --no-checkout, with no subsequent primary
checkout in the normal runtime) from user working state. Inspect the index
before any status invocation, using GIT_OPTIONAL_LOCKS=0 and read-only Git
commands. A verified Studio-owned clone scaffold with valid HEAD, absent
index and no filesystem entries outside its Git administrative directory
is intentionally unmaterialized; a present but empty index is equivalent
only if retained provenance establishes it was never populated. Git status
may report every HEAD file as a staged deletion in this state; that alone
is not a change. A materialized primary with clean index/worktree and no
untracked or ignored data is also admissible; its contents remain
reconstructible from the retained commit and are recorded in the source
manifest. Any actual staged, unstaged, untracked or ignored data in a
primary must be preserved and explicitly resolved before consolidation.
An empty index with ambiguous provenance (e.g. possible intentional
staging of all deletions), unexpected entries or a missing index in a
nonempty working directory is not assumed to be a clone scaffold.
The exception never applies to a linked Thread worktree, even when empty.
Do not create/populate an index or reset a source to make it pass.

For every common directory and worktree:
- Capture realpath, lstat ownership/mode, Git object format (sha1/sha256),
  git-dir/common-dir/top-level, HEAD symbolic or detached state, branch,
  all refs with object IDs and symbolic targets (including packed refs,
  refs/heads/studio/<threadId>, origin tracking refs, tags, refs/stash,
  refs/noveltea/drafts/<threadId>/<step>, history/<sha>, rescue/<threadId>/<uuid>,
  other refs), reflogs (including deleted-ref logs if present), shallow boundary,
  objects loose/packs/indexes/alternates/promisor state, config/attributes,
  worktree list --porcelain -z and per-worktree admin names. Inventory all
  objects via cat-file --batch-all-objects (including unreachable private
  objects); retain source object identities, don't rely on git clone/fetch
  defaults or mere reachable refs. Record fsck results and retained-object
  connectivity, explicit checkpoint SHA closure; missing promisor objects are
  not acceptable for required offline operations.
- Capture .git gitfile, common worktrees/<admin>/gitdir and commondir, HEAD,
  index (including split-index sharedindex, sparse flags, staged conflict
  stages, intent-to-add), per-worktree refs/logs/config and administrative
  files. Detect rebase/merge/cherry-pick/bisect/sequencer state and index locks;
  fail preflight rather than resolve them. Preserve clean and dirty states,
  including a draft tree staged independently of HEAD (normal engine behavior).
- Capture status --porcelain=v2 -z --untracked-files=all, ls-files --stage -z
  and flags, cached/working diff with binary/no external diff, and full file
  manifest (regular files, ignored/untracked content, permissions/executable
  bits, symlink target text, empty dirs, hardlink relationships); do not follow
  symlinks. Preserve even data outside Story, quarantine unsupported
  projections and block migrated-runtime readiness until safely resolved.
  No git add, reset, checkout, clean, gc, prune or filter conversion during
  inventory/move. Use source file hashes rather than diff alone as evidence.
- Enumerate baseSha, forkedFromCommitSha, message commitSha, Publication
  headSha and checkpoint commit/draft/rescue references and their refs,
  including deleted Thread histories. Verify each claimed retained commit and
  tree, and record all per-Thread worktree admin state. Check local sources
  and external linked worktrees are quiescent too; external sources may not
  be moved or rewritten as a convenience.

### Staging algorithm (one source of truth is immutable manifest)

1. Stage copies into protected sibling directories on the destination
   filesystem; each copy checks manifest, preserves bytes/modes and avoids
   following symlinks. For remote groups select a primary source as below
   (not as identity/branch authority); copy its Git common directory and
   primary checkout without linked-worktree paths pointing at live storage.
   Prefer an unmaterialized admissible primary when available (tie-break by
   sorted Story ID); otherwise choose a clean primary by sorted Story ID.
   Preserve the selected primary HEAD/index/files exactly for offline
   integrity; other clean primary checkouts are reconstructible from retained
   commits and their source manifests/backups. The primary HEAD is not an
   upstream authority or Thread baseline. #54 may dematerialize a clean
   primary after verification under maintenance; never discard actual edits.
   Merge remaining stores offline by importing their complete object inventory:
   copy verified loose objects and pack/index sets by content identity (same
   filename must have identical bytes or verified identical object sets; abort
   on mismatch); validate object format and hashes; copy any required alternate
   objects into self-contained storage, then remove dependency in stage only.
   Never use hardlinked mutable admin files. Verify pack contents and all
   source object IDs exist in target. Preserve source reflogs and Git ref
   reachability; protect otherwise unreferenced retained commits with
   refs/noveltea/migration/<sourceStoryId>/<objectSha> for commits required
   by checkpoint/history/reflog evidence. No ordinary cache eviction of
   retained worktrees, private refs or baseline refs.
2. Union refs using Git ref transactions and symbolic-ref semantics. Classify
   refs by ownership and provenance before comparing names:
   - Verified origin tracking refs (refs/remotes/origin/* excluding symbolic
     HEAD) are upstream observations, not private branch authority. Distinct
     cached tips, missing refs and divergent/non-ancestor observations are
     normal. Automatically retain every observed direct target, including
     the common value when identical, under
     refs/noveltea/migration/<sourceStoryId>/refs/<originalRef>, preserving
     exact object IDs. Inventory origin/HEAD symbolic targets and retain their
     resolved commits under the same source-specific namespace when present;
     record symbolic targets (including absent/dangling targets) in the
     manifest. Do not copy a guessed origin/HEAD into the target. Remove
     canonical origin tracking refs from the staged consolidated remote
     store, including those with unanimous values: the first authorized,
     identity-verified refresh establishes current upstream refs and
     symbolic default HEAD from provider/Git evidence. No network during
     migration. If refresh fails or authorization is unavailable, leave
     canonical upstream refs absent, not fabricated from timestamps,
     commit ancestry or the selected primary. Existing Thread operations
     resolve retained SHAs and pinned targets directly, including native
     validation, rewind, fork, and resume; new independent remote Threads
     and Publication operations requiring upstream must refresh first.
     Refresh updates only verified upstream refs/metadata, never existing
     Thread branches or pinned Publication targets.
     No runtime code may use the migration retention namespace as current
     upstream authority. Preserve source refs/reflogs and pinned target
     evidence in the manifest before removing canonical observations.
   - Clone-created local default branch (refs/heads/<original-default>)
     can also differ naturally between no-checkout clones. Classify as
     scaffold only with retained clone provenance (e.g. initial clone
     reflog, no subsequent private branch updates, not a Thread branch or
     other user-owned ref). Preserve every verified scaffold tip under
     the same source-specific retention scheme. Retain the selected
     primary's local HEAD/branch as an inert scaffold; do not select it
     as an upstream baseline. Non-scaffold local heads remain private;
     an ambiguous collision with a scaffold or another private ref
     blocks conversion. Never infer scaffold solely from a branch name.
   - Tags and other refs with proven upstream-only provenance may retain
     differing observations under source-specific refs; leave conflicting
     canonical values unset until explicitly verified. If provenance is
     unknown or private, conflicting direct/symbolic targets block
     activation. Private Thread branches, draft/history/rescue refs,
     stash and other private refs must preserve exact original names and
     targets; deduplicate identical semantics only. Never rename a private
     Thread branch or change a checkpoint ref to conceal a conflict.
   Detect retention namespace collisions and Git file/directory ref name
   collisions before updates; abort if they cannot be represented without
   ambiguity. Preserve all original reflog records including old tips
   (retain source logs as protected audit files alongside the migration
   manifest if logs differ; preserve canonical private log where identical;
   no invented merged chronological log). Retain direct objects reachable
   from source observations, tags and reflog tips, not just current heads.
   Common config must be reconciled field-by-field: only known identity/path
   changes allowed, disable auto maintenance, keep credential-free origin;
   incompatible extensions/shallow boundaries require review (no naive union
   of shallow markers). For managed, use same copy and verification without
   grouping unrelated repos or clearing its refs. Old cache bytes remain
   in backup. Verify the union against the manifest including every
   retention ref and recorded symbolic observation.
3. Copy each linked checkout and its entire worktree admin directory, keeping
   HEAD/index/per-worktree state and files byte-equivalent. Assign admin
   name deterministically from Thread ID for owned worktrees; reserve other
   admin names and reject collisions or unowned links. Map old admin dir
   to new admin dir. Rebuild only gitfile and worktrees/<admin>/gitdir links
   (absolute final paths) and commondir (relative to common .git), plus
   known path-valued Git config/alternates/index extension references if
   required, via format-aware parsing or git worktree repair on isolated
   copies, never string replace pack/index bytes. Preserve branch name/HEAD
   and worktree-specific settings; verify Git top-level/common-dir and
   worktree list from a temporary mount namespace with final path names
   bound to staged copies. Alternatively run verification after rename with
   maintenance lock still held; no service exposure. Verify exact index
   stages/flags, status, file manifests, ref/commit/object availability and
   original primary checkout state. Git operations that refresh index stat
   cache are allowed only on stage after byte inventory, verify semantic
   index and working content equality; no index reconstruction via checkout.
4. Local worktrees already in W stay at exact path with no Git relocation
   needed; external source metadata unchanged. For old D/worktrees paths
   moving to W, stage file copy and admin/gitfile mapping; plan exact external
   common-dir admin link updates using Git repair at activation, backup and
   verify those admin records with external repository quiesced, including
   unrelated registrations. Do not replace the external common directory,
   change its primary checkout/index/refs, or touch other worktree entries.
   External source writable metadata with no reliable quiescence/backup is
   a blocker, not an excuse for partial migration.
5. #54 may later convert verified staged/full worktrees to exact non-cone
   literal sparse checkout (no checkout before sparse policy), including
   per-worktree sparse config. Compare outside-Story tree against all retained
   commits and reject dirty outside-Story state until user resolves it;
   retain dirty in-Story files/index across sparse transition and verify
   unchanged staged/untracked content and checkpoint replay. Unrelated files
   previously full-materialized and clean may be removed only by safe sparse
   checkout under trusted policy; all their objects remain retained. Never
   weaken native validate --base or Protected canon to support sparse
   storage. No runtime fallback to old per-Story directories.

Capacity: measure apparent and allocated bytes of all sources (including
ignored files, pack/index/refs and external metadata), DB/checkpoints, Pi
sessions; use greater of allocated/apparent per file. Independently budget
backup destination full copies, stage per-source full sum (do not assume
dedup), DB/checkpoint shadow copies + WAL/dump + two copies of largest
transaction/table, pack verification/temp workspace at least largest source
object store, and sparse transition worktree scratch at least largest worktree.
Add 20% headroom and check inode availability, filesystem capabilities,
permissions and atomic same-filesystem rename; reject insufficient free space
before backup/activation. Account for simultaneous old+backup+stage, check
again before each phase. Operator-approved maintenance capacity is separate
from ordinary quota; report post-cutover retained usage, never evict to fit.

## 5. Checkpoint and other path-bearing state

Concrete source inventory (lockfile LangGraph 1.7.5, checkpoint 1.2.3,
SQLite saver 1.1.1, Postgres saver 1.1.4; inspect the installed saver source,
not just graph.getStateHistory):

| Store | Physical representation and conversion |
| --- | --- |
| App SQL | stories.repo_path removed; threads.worktree_path mapped via manifest; preserve other rows incl. message body/payload, settings, steering, Publication URL, credential blobs. Scan typed JSON for path-valued machine fields; current trace paths are Story-relative, authored strings untouched. |
| SQLite D/checkpoints.sqlite | checkpoints PK(thread_id,checkpoint_ns,checkpoint_id), parent_checkpoint_id,type,checkpoint BLOB,metadata BLOB; writes PK(thread_id,checkpoint_ns,checkpoint_id,task_id,idx), task_path,channel,type,value BLOB. |
| PostgreSQL studio_checkpoints | checkpoint_migrations v=0..5; checkpoints same tuple PK and parent/type, checkpoint and metadata JSONB; checkpoint_blobs PK(thread_id,checkpoint_ns,channel,version), type,blob BYTEA nullable for empty; checkpoint_writes same task PK, task_path,channel,type,blob BYTEA. |
| D/pi-sessions/O/T/<logicalSessionId>/ | Pi active JSONL and invalidated archives, skill fingerprint, planner boundary custom entries, session graph/usage; root does not move during cache cutover. Pi provider SessionManager uses threadSessionDir as cwd, not Story root. Preserve bytes, logical IDs and anchor entries; if relocating D for rehearsal, parse typed Pi session header cwd fields only, leave transcript text/tool results unchanged. |
| Git config/admin files | known paths per §4; preserve other typed values and external source state. |
| Ephemeral worker/controller | in-memory active Turn locks, SSE/RPC streams, sandbox leases/containers, ephemeral remote token and incoming fetch dirs; drain/stop, do not migrate active handles or tokens. Rebuild runtime leases only after gate. |

Thread checkpoint key is JSON.stringify([ownerId,threadId]) in
packages/engine/src/story-engine.ts; preserve exact keys, namespaces, all
checkpoint IDs/parent links, ordering, timestamps, channel_versions,
versions_seen, metadata, pending task IDs, task_path, write idx and interrupt
state. GraphState in turn-state.ts contains storyRoot and turn.storyRoot
(StartTurnInput); Send payloads under __pregel_tasks and pending writes can
carry args.state.storyRoot (fork-checkpoint.ts explicitly rebases this).
Enumerate all checkpoint rows and writes, including orphaned historical rows
and parent sends, not just latest graph snapshots. On Postgres, blobs are
shared across historical checkpoints at a channel version: rewrite each
physical blob once, not per materialized snapshot. On SQLite, pending sends
are reconstructed from writes, not only stored checkpoint channel_values.
Check both task payload state and any nested typed turn object.

Version-specific converter uses the exact pinned saver serializer
loadsTyped/dumpsTyped (including LangGraph Send/interrupt object restoration)
on stage; same code handles typed value transform for both backends, with
small backend row adapters. Do not call graph.updateState or put/putWrites
for bulk conversion: creates new versions/checkpoints or conflicts and may
alter pending writes. Use physical row identities and parameterized UPDATE
only where decoded machine path changes, preserving encoding/type when
possible and asserting typed roundtrip. Postgres checkpoint JSONB contains
version metadata and serialized metadata JSON; decode with pinned saver
representation, update only known embedded typed fields if present;
checkpoint_blobs and checkpoint_writes decoded from their own type/blob.
SQLite checkpoint and metadata share row type; if encoder types differ
from old contract, abort rather than coerce. Keep all unchanged bytes/JSON
semantic values, null/empty distinctions and unknown channels intact.
Explicit structural traversal:
- top-level checkpoint.channel_values.storyRoot and .turn.storyRoot;
- channel 'storyRoot' or 'turn' decoded standalone blob/write value;
- TASKS/__pregel_tasks Send args.state.storyRoot and args.state.turn.storyRoot
  (and nested typed Send arrays), including pending sends reconstructed from
  parent writes. Rebuild actual Send objects with untouched node and other args;
- any other typed machine path discovered by inventory must have an explicit
  reviewed path selector and shape fixture before conversion. No global
  prefix/string replacement, no rewriting author prompts, validation/review
  prose, model transcripts, relative file paths or strings matching old paths.

For each selected field match exact old canonical Story root from same owner
and Thread (including known normalized legacy form) to final root; reject
mismatch/cross-owner path, unknown absolute machine path, malformed serialized
value or unknown schema version. Inventory occurrences of old prefixes in
other decoded values and classify as historical authored/display-only text
or unresolved machine fields (block if unclassified); diagnostic report
identifies field paths, not private prose. Historical messages and trace
payloads are not execution authority. Preserve planner/writer/reviewer
session IDs, plannerContext boundary fingerprint, authorResponses, budget,
usage, validation/review state, draft refs, branchRef, commitSha,
turnBaseSha, rescueRef and steeringDeliveryId. Don't reset sessions to make
migration easier: verify referenced Pi logical files/anchors and absence of
multiple active transcripts; unresolved existing transcript problems are
reported and require remediation rather than silent deletion.

After rewrite, load all tuples and pending writes through pinned public saver
API and compare canonical semantic manifests with only approved machine
path differences, verify parent/version/blob resolution and task ordering.
Confirm every execution root resolves in staged Git checkout and every
retained commit/draft ref can be read offline. Preserve orphan checkpoint
data in coordinated backup; require explicit owner/Thread recovery plan before
activation if runtime identity is missing. Future saver schema/version change
requires re-review of converter, not generic JSON surgery.

## 6. Maintenance transaction and readiness

Add singleton app table studioStorageGeneration in 0005:
singleton I R PK CHECK singleton=1; generationId T R; manifestSha256 T R;
schemaVersion T R CHECK schemaVersion='0005_repository_catalog';
createdAt T R. No defaults. Exactly one row required before runtime;
schemaVersion check updated in later reviewed migration only if storage
generation contract changes (ordinary later migration history checked
separately). Receipt columns available to controller read-only. This is
a readiness receipt, not an activity table.

Use exactly four durable coordination representations: the app generation
row above, the checkpoint generation row, the Git storage receipt, and one
authoritative maintenance journal. Manifests/backups are evidence, not additional
readiness state.

- Checkpoint receipt table studio_storage_generation (SQLite checkpoints DB,
  or PostgreSQL studio_checkpoints schema): singleton INTEGER PK NOT NULL
  CHECK=1, generation_id TEXT NOT NULL, manifest_sha256 TEXT NOT NULL,
  schema_version TEXT NOT NULL, created_at TEXT NOT NULL; no defaults,
  no change to saver-owned tables/versions. Write in same transaction as
  checkpoint conversion.
- W/storage-generation.json: v1, generationId, manifestSha256, schemaVersion;
  write atomically/fsync only after all Git namespaces/admin links activated
  and verified. It is the receipt for the actual W filesystem, not a copy
  in D. Keep it outside per-Repository eviction scopes.
- A single stable journal path: local D/migrations/journal.json; Compose
  /maintenance/journal.json in a dedicated persistent named volume mounted
  read-write only by the init/maintenance tool and read-only by runtime
  roles. Use the same mount in both Compose variants; PostgreSQL controller
  has tmpfs /data and PostgreSQL web has no /data mount, so D cannot be
  the shared journal path in Compose. No access to checkpoint/Pi data or W
  granted to a role just for readiness. In local mode the embedded service
  reads the same D journal. Journal v1 includes generationId, manifestSha256,
  source schema history/hash, target schema version, opaque plan/backup
  references and hashes, phase, completed activation steps and digests.
  Keep detailed manifests, roots, backup locations and restore instructions
  in private D/migrations/0005/<generationId> (or trusted operator backup
  storage); runtime-readable journal contains no credentials or authored
  content. During QUIESCING/BACKED_UP, plan hash and later evidence fields
  may be null until established; COMPLETE requires all final fields and
  verification steps. Preserve the previous COMPLETE journal as backup
  evidence before replacing it with a new intent. Journal is also the
  maintenance marker: only a valid COMPLETE
  phase for the expected generation permits runtime. Every other phase,
  missing/corrupt/unreadable journal, or mismatch fails closed. No separate
  maintenance marker, D generation receipt or filesystem attestations.
  Keep completed journal durable; never remove it to enable readiness.

Hash manifests using SHA-256 over deterministic UTF-8 canonical JSON
(sorted keys, arrays in defined ID order, no secrets). Journal and filesystem
receipt writes use temp+fsync file+atomic rename+fsync parent; private
manifests mode 0600/0700 and journal directory/file restricted to the service
UID/group with runtime mounts read-only. Under exclusive lifecycle lock,
record before/after each irreversible substep; one in-progress generation.
Journal references immutable evidence; never treat a phase alone as proof
of storage consistency. An offline verifier may inspect in-progress
generations; no normal runtime bypass.

### Readiness by role

Each role compares its actual available receipts to the journal's COMPLETE
generation (generationId, manifestSha256 and storage schemaVersion) and
validates its own schema where applicable. Do not broaden DB grants or
mount private volumes merely to duplicate verification.

| Role | Actual verification |
| --- | --- |
| Init/maintenance and embedded local | journal, app migration history and generation, checkpoint schema/version and generation, W generation; init needs trusted W mount in both Compose variants. |
| Controller | journal, read-only app generation row via existing restricted SQL role, actual W receipt; owner/Repository/Thread mount checks; no checkpoint access. |
| Agent worker | journal, app migration history/generation, checkpoint schema/version/generation, actual W receipt; controller readiness. |
| Web | journal, app migration history/generation, authenticated agent readiness for same generation; no additional W or checkpoint access required. |

Controller health fails on mismatch and worker checks controller health/
generation over the existing authenticated controller boundary. Worker
health fails on any local mismatch or controller unavailability/mismatch;
web checks authenticated worker readiness/generation, including downstream
controller readiness. Use existing RPC/SSE and health interfaces (extend
readiness response with generation if needed), no new daemon or durable
attestation. Compose startup dependency ordering remains init -> controller
-> agent -> web, but startup ordering alone is insufficient: repeat checks
on readiness probes and before accepting runtime operations/leases or
reusing a service after restart; failure blocks new work and mount/RPC
access, including direct web/worker calls, until consistency restored.
Maintenance must quiesce all writers and acquire the exclusive lifecycle
lock before mutation; readiness is not a replacement for that lock.
Only web receives NT_GIT_CREDENTIAL_KEY. Current SQLite controller D
mount/read-only query boundary and PostgreSQL column grants remain as
specified in §3; do not grant checkpoint contents to controller.
Init --verify-only performs full actual-store checks and never repairs
mismatches. Fresh install requires demonstrably empty stores and no prior
journal, then uses the same journal lifecycle and three receipts to
initialize the empty generation. Missing journal on existing target data
requires explicit verified recovery, never automatic fresh init. Local
automatic init allowed only for demonstrably fresh/DB-only compatible
state; never populated conversion. Existing DB-only #49 readiness stays
unchanged until #51 introduces gate.

### Ordered operator protocol

0. **Preflight and quiesce.** Verify approved design and exact old migration
   history; take an exclusive operator maintenance admission lock (covers
   local mode too) to prevent concurrent maintenance/startup. Disable ingress
   and new Turns/auth refresh/Publication, drain in-flight external writes
   (uncertain Publication intent retained, no replay); settle or persist
   interruption at checkpoint. Preserve any previous COMPLETE journal and
   durably set QUIESCING, then stop web/worker/controller and sandbox
   containers. Acquire the deployment lifecycle lock after controller stops:
   current Compose controller holds controller.lock for its lifetime, so
   do not wait for that lock before stopping it. Maintain exclusive
   admission/lifecycle locks through activation; all init/runtime startup
   paths honor the lock/journal, including local mode. Assert no remaining
   SQLite handles/Git locks, revoke other DB writers, verify PostgreSQL
   sessions and local source quiescence. No storage mutation before these
   checks; keep journal non-COMPLETE until release. Never stop a remote
   push and assume it failed.
   Non-COMPLETE journal blocks new startup; the old binary does not know
   the journal, so operator keeps old services stopped and ingress disabled
   until restored.
1. **Backup.** With writers stopped, make SQLite online backup/checkpoint
   API snapshots of studio.sqlite and checkpoints.sqlite (never copy
   standalone live WAL database); verify integrity on reopened copies.
   PostgreSQL consistent pg_dump of both app and checkpoint schema in same
   DB snapshot, roles/grants/config separately (or quiesced verified physical
   backup); restore rehearsal to isolated database. Copy W, D including Pi
   transcripts, relevant external local Git admin state and working files,
   environment/secrets/keys (Better Auth, Pi, Git key, service settings)
   encrypted/access-restricted, plus deployment image/version/compose
   configuration and previous generation journal/receipts if present. No provider tokens in manifest. Verify restore checksums,
   DB row counts, Git manifests, checkpoint tuples and credentials decryptable
   in isolated authorized test without network. Keep originals and backup.
   Journal BACKED_UP only after backup verified.
2. **Plan and stage.** Offline inventory from immutable backed-up source,
   reject unresolved conflicts; operator approves exact plan/report and
   capacity. Stage W layout and checkpoint copies, create/verify SQL target
   against staged DB copy via actual init/migrate entry with manifest;
   postmigration parity and invariants; journal STAGED only with hashes of
   complete targets. For PG staging use isolated DB with both schemas and
   roles, not production schema search_path trick (saver schema fixed).
   No destructive work on original data yet. Stage paths validated as final
   paths using isolated mount/namespace, not persisted stage paths.
3. **Activate under maintenance.** Journal ACTIVATING. On real DB execute
   approved 0004/0005 with same manifest, or activate verified staged DB
   copies (SQLite atomic same-filesystem rename after close; PostgreSQL
   apply deterministic migration to quiesced live DB, verify against stage).
   Then apply checkpoint typed conversion in one transaction (or SQLite
   verified staged replacement), including checkpoint receipt. Next relocate
   each old owned namespace to protected rollback sibling and rename staged
   namespace into W, record each before/after and fsync directories;
   update external local Git admin links only as planned. Never overwrite
   existing final paths; if ambiguous actual state, stop and restore.
   Write app generation with the final SQL migration, checkpoint generation
   with checkpoint conversion and W receipt after Git activation verification.
   Keep the journal non-COMPLETE throughout. Record
   explicit journal steps SQL_ACTIVE, CHECKPOINT_ACTIVE, STORAGE_ACTIVE,
   VERIFIED with row/file digests. SQL and filesystem are not one transaction;
   mismatch is expected only under maintenance.
4. **Integrity gate (#53).** Reopen read-only, compare all manifests, check
   FKs/schema/catalog/typegen, checkpoint tuple graph and Git refs/status/
   paths, verify receipt concordance. Fault-injection retry/restore proof
   required. This stage does not claim runtime compatibility.
5. **Runtime gate (#63).** Only aligned current-schema services may start,
   on isolated rehearsal copy, with synthetic credentials/provider fixture
   and external network disabled except controlled test endpoints. For
   certification set journal COMPLETE only in isolated copy after integrity
   verifies and runtime alignment is present, then exercise migrated operations;
   live journal stays non-COMPLETE during cutover until #63 and #64 pass
   and explicit operator authorization. Sparse alignment (#54) and any
   changed physical manifest require updated plan, verified receipts and
   journal transition under maintenance before enabling final services.
6. **Release.** On approved live maintenance cutover, run same approved
   entrypoint/version, verify integrity, matching receipts and pre-release
   smoke checks (offline, not normal runtime bypass), record COMPLETE journal
   atomically/fsync parent and release lock, enable current services in
   dependency order. COMPLETE is the single durable release point, not a
   precursor to another marker removal. If interrupted before COMPLETE,
   explicit maintenance recovery must verify all receipts and resume/restore;
   after COMPLETE, startup still requires matching actual receipts. Retain
   coordinated backup and signed-off evidence until operator accepts
   postcutover runtime; never delete old namespaces just because
   schema migrated. After new writes, restoration would discard them: stop,
   take new backup and require explicit recovery decision, not rollback
   automatically.

Retry/restore: before activation, delete/recreate **only** verified owned
staging outputs from immutable backup; verify hashes and reuse plan/gen.
During activation inspect journal + actual digest/state for every started
step (neither journal nor SQL history alone is authority); if exact old or
exact expected new state, skip completed step or retry idempotently; if any
ambiguous or unverifiable step, default to coordinated restore of **all**
DB/checkpoint/filesystem stores and external Git admin records, never reverse
Git changes speculatively. Restore in maintenance, revalidate original
invariants and receipts/history before recording restored state. For a
previous generation with receipts, atomically restore its COMPLETE journal
from verified backup after all stores match; retain failed-attempt evidence
in private manifests. For pre-generation legacy restore, record RESTORED_LEGACY
(non-COMPLETE, current runtime remains blocked), then explicitly restart only
the verified old service images under operator control. PostgreSQL restore
to separate verified database before switching connection; SQLite restore
all files with no open handles and remove stale WAL/SHM only after originals
safely backed up. After restore,
retry fresh generation from same source with re-approved manifest.
No rollback to old runtime against target schema, no mixed-generation
readiness, no network during conversion. Failure reports contain stage,
opaque IDs and actionable error, not credentials.

## 7. Verification matrix and release sequence

#49 reusable harness runs actual init/migrate/ready entrypoints and fixtures on
SQLite and disposable PostgreSQL (not skipped PG parity). #51 schema tests
use same Kysely stores plus real DB FK/check/unique and concurrent writer
behavior, both engines. #52 converter tests use real Git and pinned savers,
not mocked serialization. #53 full offline integrity certification includes:
- multiple owners same remote ID, multiple sibling Stories, provider rename/
  conflicting metadata, archived ancestors/Threads, managed/legacy D layout,
  local linked alias, remote evicted store, missing/ambiguous accounts,
  preserved encrypted Better Auth/Pi settings and login identity, unresolved
  targets, pending and linked Publication, parent/fork ancestry;
- reject duplicate/overlap including root, invalid path/owner/provider,
  stale/aliased source, conflicting private refs, missing object,
  incompatible Git format, unknown checkpoint path, insufficient disk,
  unsafe symlink, unquiesced external worktree. Test concurrent same-owner
  register/prefix overlap and refresh lease CAS; other-owner independence.
- real legacy git clone --no-checkout with absent index and apparent
  staged deletions; prove conversion succeeds without materializing it.
  Also test a clean materialized primary, actual staged deletions (including
  all files), untracked/ignored primary data and an ambiguous empty index:
  require preservation/resolution, not false clean classification. Test
  linked Thread deletion changes are never mistaken for clone scaffolds.
- multiple same-owner Story caches with differing origin tips (including
  non-ancestor/force-push history and different symbolic default HEAD),
  missing tracking refs and different verified clone-created local heads.
  Assert every source observation retained, no guessed origin/HEAD or
  canonical tracking ref, exact private branch/draft identity and offline
  inspect/rewind/fork/resume using retained SHA. Verify next authorized
  refresh establishes current refs; failed/denied refresh does not.
  Conflicting private refs or ambiguous scaffold/tag provenance still block.
- real archived/interrupted Threads with staged/unstaged/untracked/ignored
  binary content, non-HEAD draft index, hidden draft/history/rescue refs,
  reflog-only objects, fork and multiple historic checkpoint IDs/namespaces,
  pending Send, approval interrupt and partial parallel review writes,
  metadata/channel versions, orphan data; authored strings containing old
  absolute path must remain exactly unchanged. Test same-channel-version
  shared PostgreSQL blob and SQLite parent pending sends. Pi transcript
  boundary anchors and model/session usage retained.
- inject kill/failure before/during/after backup, stage copy/object union,
  SQL migration (between 0004/0005, during graph rebuild), checkpoint
  blob/write update, each namespace rename/external admin repair, each
  receipt write, journal transition before/during/after COMPLETE and restore
  of prior journal. Prove no runtime role ready on mixed generation, wrong/
  missing receipt, missing/corrupt/non-COMPLETE journal or unhealthy downstream
  service. Exercise restart of individual roles, failed downstream generation
  checks and both Compose variants with actual minimal mounts/grants; no
  duplicate attestations. Retry or complete restore, compare same invariant
  manifest and no duplicate IDs/refs. Fault during restore also fails closed
  and is retryable. Validate grant denials, no credentials in reports or
  Git config. Record actual engine versions and command results.
- verify clean install matches upgrade target semantics, actual constraints
  and indexes plus query plans for catalogs/recent Threads. Test SQL-only
  harness with old migrations and coordinated converter independently.
  Baseline adoption rehearsal below is separate from ordinary migration.

Migrated-runtime certification (#63) requires aligned engine/web/controller,
real native CLI, real pinned saver, real Git and sandbox: inspect every
retained revision, resume interrupted/pending Author question with same
planner anchor, rewind/fork historic checkpoint/draft, recover dirty
worktree, verify owner isolation and exact Story-only mount, preserve
settings/auth/Publication targets, offline authoring after credentials expire,
partial/sparse monorepo acquisition and explicit Draft PR/MR reconciliation
against controlled providers. Verify outside-Story tree unchanged after push.
Run synthetic populated upgrade AND isolated copy of actual development
deployment (secrets protected, no real provider writes), using actual
deployment entrypoint and matching image/config layout; certify both stages
separately. #64 application end-to-end cert includes navigation/archive,
repository discovery/initialization, login vs Git authorization, dashboard
and release readiness. No synthetic migration-only pass substitutes for
migrated-runtime pass.

Integration branch proposal: create shared branch milestone-4-cutover
from then-current main after approval; no intermediate deploy. #48 design
only and #49 independent registry/harness, #50 shell/theme (no persistence
dependency) can land main separately after review. Bring their commits into
cutover branch. #51 schema/manifest and generation gate -> #52 converter ->
#53 integrity gate -> #54 current-layout Git/controller/worker alignment ->
#55 connection lifecycle, #56 navigation, #57 catalog, #58 discovery, #59
import/pinned Publication, #60 initialization/bootstrap, #61 lifecycle,
#62 Dashboard (respect ticket dependencies, parallelize only independent
slices on cutover) -> #63 migrated-runtime and isolated rehearsal -> #64
release certification. Intermediate schema/storage commits are reviewable,
not deployable. Freeze exact candidate commit and migration manifest for
rehearsal; rerun affected gates if persistent contract or deployment images
change. Merge/deploy only fully certified aligned runtime, no temporary dual
layout/dual schema runtime. Live cutover needs separate operator approval.

Before first production release, retire pre-production migrations only via
separate reviewed baseline-equivalence procedure. Create clean candidate
baseline (0001_production_baseline) in isolated DB and compare fully
migrated catalog, constraints/defaults/indexes, generated types, grants,
checkpoint versions and runtime semantics both engines. Empty installs use
candidate baseline after approval; populated installs require offline
maintenance backup + invariant manifest + exact historical history and
catalog attestation, then transactional migration-history adoption replacing
only verified historical records with baseline entry and a durable adoption
receipt (old history included in protected backup). Update registry and
readiness together; do not run baseline DDL over populated tables or delete
history casually. Preserve storage generation receipt semantics across
baseline adoption; verify both old and new migration entrypoints and full
runtime on adopted copy before activation. After documented retirement of
all pre-production paths and verified adoption or explicit purge, remove
historical modules, version-specific converter/fixtures; retain reusable
harness, parity/typegen, readiness and backup infrastructure. Once
production versions supported, migrations immutable until upgrade support
explicitly retired with equivalent procedure. No permanent runtime legacy
adapter.

## 8. Review and approval record

The maintainer approved the following persistent choices after the three
independent review findings were addressed in 165291b: exact schema
and owner/provider FK contract (including account unique index without token
duplication), deterministic IDs and unresolved legacy policy, retention of
full legacy object stores, automatic upstream observation retention and
private-conflict stop policy, staged path and simplified journal/three-receipt
protocol, and forward-only 0004/0005 plus baseline
adoption procedure. No production data inventory, backup or destructive
operation has been performed by this design ticket. Actual populated
inventory may expose blockers; resolve by documented plan/approval,
not runtime compatibility workarounds. The #48 approval gate is satisfied. #51 may begin once #49 is complete;
#52 remains dependent on #51. Separate integrity, runtime and live cutover
approvals remain required.
