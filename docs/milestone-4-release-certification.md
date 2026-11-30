# Milestone 4 application and release certification (#64)

Date: 2026-11-30. Parent specification: #47. Approved design: `165291b`
(#48, approved by maintainer), ADRs 0011–0014. Application/certification
candidate: `2bad5a962214998e625e0d31b69816e570169fff` on local `main`.
The previous runtime implementation is `9c23901a7e652ba4d9833ea98935ef87d27b773d`;
#64 changes test fixtures, assertions and certification tooling only.

**Scope:** certification of the application and disposable upgrade/runtime
paths. This is not authorization to convert the live development deployment,
mark its journal COMPLETE, publish to a real provider, or retire migrations.

## Environment and versions

- Node 24.18.0, pnpm 11.15.0, Git 2.43.0, NovelTea native CLI 1.0.0.
- SQLite 3.53.2 (better-sqlite3 12.11.1), disposable PostgreSQL 17.12;
  rootless Docker 29.10.0, Compose 5.8.0.
- Application migration registry: `0001_initial`, `0002_steering_delivery`,
  `0003_multi_user`, `0004_git_connections`, `0005_repository_catalog`.
  Current generation schema version is `0005_repository_catalog`.
  Checkpoint persistence uses the real LangGraph SQLite/PostgreSQL savers
  (`@langchain/langgraph-checkpoint-sqlite` and `-postgres`), with PostgreSQL
  `checkpoint_migrations` versions 0–5 per the approved storage design; generated
  application types and cross-engine schema parity were checked.
- The browser matrix uses production-built Web, real Chromium and real
  Studio worker/service APIs, fixture provider endpoints and scripted model
  responses. Playwright `test:ui` runs in a loopback-only network namespace.
  The real Compose controller/sandbox is tested separately, not simulated
  by the browser fixture. No live model generation is required or performed.

## Commands and executed matrix

Run with disposable data directories and an isolated PostgreSQL administrator
URL, never an existing development or production database. The complete
Compose command provisions its own disposable DB and sandbox image. The
`--runtime-only` option is useful when host tests are run separately.

```sh
pnpm typecheck
pnpm build
# Set NT_TEST_PG_URL, NT_CERT_PG_URL and DATABASE_URL to the same disposable
# administrator URL to enable both current and historical PostgreSQL tests.
NT_TEST_PG_ROLE_GRANTS=1 NT_DOCKER_TEST=1 pnpm test
pnpm --filter @noveltea/studio exec tsx --test test/migration-certification.test.ts test/remote-sparse-storage.test.ts
pnpm --filter @noveltea/studio typegen:check
pnpm --filter @noveltea/studio schema:parity
pnpm --filter @noveltea/studio test:ui
unshare -Urn sh -c 'ip link set lo up && exec pnpm --filter @noveltea/studio test:auth:http'
pnpm --filter @noveltea/studio test:browser
NT_DOCKER_TEST=1 pnpm cert:compose --runtime-only
NT_DOCKER_TEST=1 pnpm cert:compose
```

| Check | Executed result |
| --- | --- |
| Initial full suite | 134 engine + 241 Web passed, zero failures. 16 live/benchmark engine cases and two PostgreSQL tests were initially skipped. |
| Combined Compose host suite (final candidate) | 135 engine + 242 Web passed, zero failures. All 16 skips were optional live/benchmark engine cases; zero Web skips. |
| Initially skipped PG cases | Both explicitly rerun and passed: injected PostgresSaver checkpoint/fork and historical PostgreSQL migration/recovery. Neither database backend was omitted. |
| Targeted migration and sparse storage | 5 passed, zero skipped: historical upgrade/restore on SQLite and PG, smart HTTP acquisition, unsupported filter and owner-scoped stores. |
| Typechecking, production build, generated DB types and schema parity | Passed. |
| Expanded Playwright UI | 4/4 passed: split desktop GitHub, split mobile GitLab, embedded desktop and mobile. |
| OAuth HTTP/SSE smoke | 3/3 passed in isolated network namespace after fixture correction. |
| Browser smoke | 1/1 passed. |
| Real Compose runtime-only | Both SQLite and PostgreSQL passed startup, native Inspector, private RPC, owner isolation, real read-only/writable sandbox tools, and PG controller column-scoped grants and write denial. |
| Combined Compose certification | Passed both runtime probes, full host test suite, typecheck, production build, typegen and cross-engine schema parity. |
| Rootless sandbox tests | Enabled and passed in host suite, including real mode-split StoryEngine Turn, mount boundaries and orphan reaping. |

The initial host suite used `NT_TEST_PG_URL`; historical migration
certification additionally requires `NT_CERT_PG_URL`, and the engine saver
integration requires `DATABASE_URL`. These were supplied to the explicit
reruns and to the combined Compose certification runner. Do not interpret
an opt-in live bake-off or benchmark skip as a skipped supported backend.

## Parent specification coverage and closed dependencies

All child prerequisites #48–#63 were closed at certification time. Coverage
below follows #47's acceptance contracts; it combines the new end-to-end
assertions with the existing tested high-level seams rather than duplicating
all migration and provider edge cases in Chromium.

| Issues / contracts | Evidence |
| --- | --- |
| #48–#53: design, immutable modular history, schema/storage backfill and integrity | Approved design; `migration-*`, `maintenance-*`, historical `migration-certification` tests, schema parity/typegen, and offline integrity report. Clean/populated SQLite and PostgreSQL; same-owner siblings, distinct owners of same remote, credentials/IDs/settings/messages/archived Threads/checkpoints/Publication/Git data preservation; failure recovery and fail-closed readiness. |
| #50, #55: shell and settings; separate login/Git connections | `ui.e2e`, `auth-http.smoke`, `git-connections`, `auth-views`, `settings*`: dedicated settings, contextual Thread settings, themes/keyboard/accessibility, independent provider identity, last-login protection, reconnect/rebind/disconnect, token redaction and refresh coordination. Browser rebind uses a synthetic independently authorized identity; real provider OAuth consent is not automated. |
| #54: Git and sandbox | `remote-sparse-storage`, `remote-repositories`, `sandbox-controller`, `agent-worker`, real Compose. Owner-scoped shared objects, independent sparse worktrees, literal paths, quota admission and eviction, offline forks, ephemeral Git access, actual native validation and controller isolation. |
| #56, #62: navigation and Dashboard | `workspace-navigation`, `dashboard`, `ui.e2e`, `browser.smoke`: deep links, explicit denial/mismatch, reload, browser history, fork URL, Story-only last access in a separate browser context/session, recent/attention/active work and resume. |
| #57–#58: repository registration/discovery | `repository-catalog`, `story-discovery`, `remote-repository-browser`, `ui.e2e`: registered versus accessible catalog, both provider fixtures, GitHub App return, partial failures, nested/unsupported roots, metadata-only discovery, pinned selections, pagination/incomplete discovery. |
| #59–#60: import, initialization, Publication | `remote-repositories`, `publish-sheet`, `ui.e2e`: invalid safe import with actionable repair, occupied path refusal, local-only initial Story commit, explicit neutral empty-remote bootstrap, ambiguous push reconciliation, pinned target through default branch change, independent Draft PR/MR branches and unchanged unrelated Git trees. |
| #61: lifecycle | `repository`, `workspace-navigation`, `ui.e2e`: archive/restore/delete across Repository, Story and Thread, descendant state and owner isolation, archived URL inspection, explicit destructive confirmation, external remote/local source preservation. |
| #63: migrated runtime | `migrated-runtime`, `runtime-generation`, previous isolated real deployment rehearsal and migrated Compose reports. Populated SQLite and PG runtime history, native catalog/validation, author resume, rewind/fork, real saver, SSE, Publication, new Story and lifecycle after conversion. |

Additional #64 browser assertions run the remote lifecycle on both fixture
providers. They confirm that a provider default-branch change cannot alter
an existing Thread's target, a nested invalid Story is discoverable without
Git downloads and remains repairable, a refused initialization preserves
remote refs, and bootstrap without consent creates no ref. Consented
bootstrap pushes a neutral empty-tree commit only; the Story's initialization
commit remains unpublished. A second independent authorization can rebind
a Repository; disconnecting it leaves local Threads accessible and allows
explicit rebinding. The desktop viewport is shortened to exercise independent
chat and Inspector scrolling. Light/dark contrast, responsive layout and
accessibility assertions remain in the same suite.
Automated contrast reports and screenshots are generated in `.local/ui-qa`;
these checks are not a comprehensive manual accessibility audit.

## Smart HTTP and preservation evidence

A loopback smart-HTTP server fronts real Git objects. In the executed targeted
run, the synthetic monorepo included a 4,194,304-byte incompressible unrelated
blob; it also exercises a literal metacharacter Story directory, an unrelated
submodule, shallow history and incremental acquisition. Object inventory
checks prove the selected blob is present and unrelated blob absent before
and after refresh. The fork succeeds with Git access denied.

| Metric | Observed bytes |
| --- | ---: |
| Unrelated blob | 4,194,304 |
| Initial Repository retained disk | 278,528 |
| Initial Git upload-pack response bodies | 1,034 |
| Cumulative response bodies after refresh | 2,902 |
| Additional response body bytes for offline fork | 0 |

These are actual counted POST response bodies (including Git protocol framing,
excluding HTTP headers/request bodies), not a claimed total network byte count
or compressed pack size. Retained disk is measured separately.
The combined Compose run reproduced the bound (1,033 initial response bytes,
2,918 cumulative after refresh, 278,528 disk bytes and zero fork bytes).
The existing
Publication regression compares unrelated monorepo tree entries before and
after published revisions for multiple owners, and checks the pinned target
through default-branch and provider-name changes. Non-filtering HTTP servers
fail before an object pack is requested. Quota failures and eviction retain
protected refs and remove orphan staging data.

## Prior integrity and migrated-runtime gates

- #53: [offline integrity report](milestone-4-integrity-certification.md)
  records exact fixture manifest/image digests, both backend upgrade and
  restoration evidence, and fault injection at SQL, checkpoint, storage and
  CLI crash boundaries. The verifier compares preserved SQL values and mapped
  relationships, generation receipts, Git/worktree manifests and checkpoint
  data, and checks backup integrity. Failed verification keeps startup closed.
- #63: [runtime certification report](milestone-4-runtime-certification.md)
  records both populated migrated Compose probes and an isolated copy of the
  actual dev deployment. The initial retained Pi layout blocker was corrected
  offline; the subsequent rehearsal relocated 80 flat transcripts byte-for-byte
  and preserved logical IDs. Prepare plan digest
  `56bb08dd2dbd0e49b7c708528abe82629a6ea69c58d9647c56b93c532d3c2e11`,
  VERIFIED digest `efe2f6fa176eb791cc74f9d0e31c1629377bba936ba68d11de4a2906eee42b04`;
  stage, activate, verify, sparse alignment and restoration succeeded.
  A separate isolated released test clone made five Threads and 150 historical
  checkpoints readable. Actual deployment content was not authored or published.
  The reports retain private evidence pointers; do not upload those artifacts.
- These prior gate results apply to unchanged runtime code in #64; the current
  host suite also reran real maintenance recovery and populated migrated
  runtime tests on both engines. The older full maintenance/migrated Compose
  rehearsals were not independently repeated as part of #64.

## Findings, limitations and operator decisions

Two certification harness defects were resolved: the Compose PostgreSQL probe
expected broad SELECT grants contrary to the approved column-level grant
model, and the embedded OAuth smoke fixture inherited enabled GitLab login
from the repo `.env`. The probe now tests allowed column projections and
rejects broad/sensitive reads and writes without widening permissions; the
smoke fixture pins its database, workspace and disabled provider. The default
Compose host test stage uses its disposable administrator DB for migration
and role tests, not the deployed least-privilege application account. This
requires no runtime schema, application permission or authoring change.

A standards/spec self-review was performed against #64/#47 and the approved
design. Independent parallel review agents were not available through this
workspace; this report is not an independently reviewed release approval.
The initial tests revealed the two harness failures above; both corrected
checks passed. Browser tests use fixture sessions/OAuth grants and synthetic
model responses; live provider and model integration are intentionally
outside this certification. The private real development rehearsal was
read-only with respect to original deployment data.

The design and offline integrity gates and isolated migrated-runtime rehearsal
are satisfied for the tested candidate. The operator must still review and
explicitly authorize the live cutover, with a fresh backup and approved
manifest for actual state; no live deployment was performed. Production
baseline consolidation/adoption and retirement of pre-production migration
history require a separate future gate (clean/upgrade equivalence, restore
and adoption validation, explicit retirement decision). Do not squash the
current migration registry or introduce a dual-layout runtime.

Local synthetic run logs are referenced by `/tmp/nt64-cert-path` on the
certification host; its directory also holds disposable test connection
configuration and must not be published wholesale.
