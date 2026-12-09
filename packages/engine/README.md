# StoryEngine

`StoryEngine` runs a Turn in a dedicated, clean Git Thread worktree. Start on a checked-out branch with an existing commit and configure Git author identity. The Story catalog can be the Git worktree root or a nested directory (such as `story/`). A nested Story still requires exclusive ownership of the entire worktree and index: the engine refuses dirty non-Story paths and refuses reconciliation across checkpoints that change non-Story files. Git commits retain the entire repository tree; only Story paths are staged by the engine. The host gives the Turn exclusive access to its worktree, keeps the SQLite checkpoint database outside it, and binds each owner and Thread to its worktree. The host is responsible for authenticating the opaque `ownerId`.

```ts
import { StoryEngine, createPiRuntimeProvider } from "@noveltea/engine";

const engine = new StoryEngine({
  runtime: createPiRuntimeProvider({
    sessionsDir: "/absolute/path/to/pi-sessions",
  }),
  checkpointPath: "/absolute/path/to/turns.sqlite",
  skillsDir: "/absolute/path/to/noveltea-skills/skills",
  roles: { author: { model: "provider/model", thinking: "high" } },
});
try {
  const state = await engine.startTurn({
    ownerId: "local-owner",
    threadId: "harbor-thread",
    storyRoot: "/absolute/path/to/worktree",
    objective: "Fix the spelling of harbor",
  });
} finally {
  engine.close();
}
```

The runtime receives the selected role settings, an engine-assigned Pi session ID, host-resolved skills, and the tools and extensions it should register. Each authoring Work unit gets a fresh writer session and reuses it for validation and Editorial revisions. A read-only final review starts without a writer session. The planner dispatches the first unit in its plan and reassesses the rest after each checkpoint. For a scoped unit, `dispatch_units` accepts `milestone: { id, stage }`, where `stage` is a native readiness stage.

The read-only planner interprets the author's current objective: it can answer questions and discuss ideas using `complete_turn({ response })` without dispatching a Work unit, or dispatch authorized Story edits and return a Markdown completion summary using the same tool. The non-empty response is checkpointed as `assistantResponse` on successful completion. Hosts can pass a bounded `conversation` array of prior `{ role: "author" | "assistant", content: string }` messages to `startTurn`; the planner receives them as context, not authorization. Studio projects a separate assistant message from the persisted settlement summary, retaining the execution Trace independently in the transcript and recovering both atomically without changing the storage generation.

Work units can include an optional single-line `title` (1–72 characters) for their Git commit subject. The full `objective` is retained in the commit body whenever it differs from the subject; without a title, the subject is derived from the objective's first line and shortened as needed. An author calling `ask_author` after changing the Story receives a recoverable tool error and should finish the draft for the normal validation and approval gates.

## Real PiRuntimeProvider

`createPiRuntimeProvider` backs `StoryEngine` with `@earendil-works/pi-coding-agent` and `@earendil-works/pi-ai`:

For an opt-in quality/cost mix, use the exported `createMixedRoleConfigs()` preset as the engine's `roles` option:

```ts
import { createMixedRoleConfigs } from "@noveltea/engine";

const roles = createMixedRoleConfigs();
// Pass roles to StoryEngine (or StudioGraphOptions).
```

The preset selects `gpt-6.2-sol` with medium thinking for planning and Editorial review, and `gpt-6-luna` with high thinking for authoring. Unqualified model IDs use the runtime's configured default provider; authentication remains host-managed. Existing role defaults are unchanged.

- **Credentials:** Uses local Pi credentials and environment auth (`ModelRuntime.create`) by default, or accepts a custom `modelRuntime` instance or `(ownerId) => ModelRuntime` factory for multi-user hosts.
- **Role-aware execution:** Resolves per-role `model` (`<provider>/<model>` or `<model>` with `defaultProvider`) and `thinking` settings across `planner`, `author`, and `reviewer`. Configured thinking levels are respected uniformly; all planners receive adaptive Work unit sizing guidance.
- **Confined tool & skill surface:** Registers strictly the tools (`WorkspaceToolBackend`, `noveltea_narrative`, and Zod-validated control tools — zero raw `bash`) and extensions (`createPiLangSmithExtension`) supplied by `StoryEngine`, replaces generic Pi coding-assistant boilerplate with a concise NovelTea-specific system prompt pinned to virtual `<cwd>/story</cwd>`, and injects immutable role-core methodology (`ROLE_CORE_SKILLS`: `nt-catalog` + `nt-story-orchestrate` for planners, `nt-catalog` for authors, `nt-catalog` + `nt-narrative-review` for reviewers) ahead of any non-duplicated task-selected specialist skills and on-demand `skill://` references.
- **Cross-session Codex prefix caching (`codexPromptCache`):** For `openai-codex-responses` models (default `codexPromptCache: "shared"`), derives a deterministic provider-facing cache key (`nt-p1-<48-hex>`, <= 64 chars) at the `ModelRuntime.streamSimple` seam from `ownerId`, credential scope (isolation mode, auth source, normalized endpoint — never raw credentials), physical `api`/`provider`/`model`, canonical leading declared tool schema (including `git_diff` and control-tool variants), primed methodology fingerprint, resolved reasoning effort, and `serviceTier`, while keeping local Pi `SessionManager` UUIDs and `.jsonl` transcripts independent. Because Pi 1.7.0's `openai-codex-responses` WebSocket pool (`websocketSessionCache`) keys connections and `previous_response_id` continuation state by `options.sessionId`, shared Codex caching explicitly selects stateless `transport: "sse"` so concurrent and alternating sessions never collide on WebSocket continuation state or leak sockets after `session.dispose()`. Compaction/summary requests (`cacheRetention: "none"` or non-session routing IDs), non-Codex providers, and `codexPromptCache: "session"` retain default Pi session-ID and transport behavior.
- **Session reuse, budgets & telemetry:** Persists Pi `.jsonl` sessions keyed by `ownerId`, `threadId`, and `sessionId` so `author_unit` reopens its context across validation and Editorial revision rounds; checks `remainingBudget` before each additional model call; honors `AbortSignal`; redacts raw provider error payloads; and reports incremental `calls`, `tokens`, and `costUsd`.

## Live Milestone 0 bake-off (`NT_LIVE_TEST=1`)

Routine `pnpm test` runs offline deterministic tests only and skips live model scenarios. To execute the Milestone 0 bake-off against real local Pi credentials and write structured telemetry JSON under `.local/bakeoff/`:

```sh
NT_LIVE_TEST=1 pnpm --filter @noveltea/engine test
```

Optional environment filters: `NT_LIVE_PROVIDER` (default `openai-codex`), `NT_LIVE_MODELS` (default `gpt-6.2-sol,gpt-6-luna`), `NT_LIVE_SCENARIOS` (`focused,autonomous,hitl`), `NT_LIVE_TELEMETRY_DIR` (default `.local/bakeoff`), and `NT_LIVE_KEEP_STORIES=1` to retain generated Story worktrees for prose inspection.

The autonomous scenario submits the verbatim historical `noveltea-gen` prompt. A fresh read-only model session scores prose, mystery, branch continuity, and endings on a 0–3 rubric. Passing requires at least 2 in each category and two distinct ending passages verified against the saved Authored Content and native route metrics. Telemetry records scores, cited evidence, and assessment usage separately. Set `NT_LIVE_RUBRIC_MODEL` to override the shared assessor model (default `gpt-6.2-sol` on the configured provider). The baseline time and cost ratios compare generation only and are directional because the engines and completion outcomes differ.

The HITL scenario rewinds a Studio Foundation approval, then copies that checkpoint into a new Studio Thread with its own Git worktree. It resumes approval on the fork and checks that the source still points to the revised Foundation. Boundary Steering uses the public `StoryEngine` queue.

After validation and any required approvals, a fresh, read-only reviewer uses `nt-narrative-review` to inspect the staged diff and Story context. In `dispatch_units`, use `review: "trivial"` for mechanical edits such as typo fixes, which still pass native validation. Other Work units receive Editorial review by default. Architecture and Milestone units always receive review. Use `review: "final"` for the last holistic Work unit on a full Story. Set `reviewOnly: true` with `review: "final"` when the Story needs only review and no draft is staged; include the authoring skills that may be needed for repairs. It runs three parallel reviews covering continuity and branch-specific knowledge, clue and interaction fairness, and voice, pacing, and setting. Each final lens inspects the whole Turn diff from `turnBaseSha` to `draftSha ?? commitSha` alongside native review context. A passing read-only review completes the plan entry without advancing the Thread branch. Blockers dispatch an author for repair, validation, any necessary approvals, and re-review before committing actual changes.

Only blockers trigger automatic Editorial revisions. Advisory suggestions are retained in `reviewerFeedback`. After three blocked rounds, the `editorial_escalation` prompt includes the latest `draftSha` and blockers. Resume with that SHA and an `accept`, `steer`, or `discard` decision. Steer supplies feedback to the same writer session and starts a new review cycle.

The engine validates staged drafts against the committed baseline using the native `noveltea` CLI on `PATH` or the configured `novelteaBinary`. A Turn with a pending prompt can continue through `resumeTurn`. A `protected_canon_approval` prompt includes the staged SHA and exact native findings and requires its own explicit approval. After three failed repairs, a `validation_escalation` prompt offers revision, discard, or acceptance where author approval gates permit it. Responses to either prompt must include its `draftSha`. Accepting a structural diagnostic can leave a commit that the CLI rejects as the baseline for a later Turn.

## Turn controls

The controls use the same `ownerId` and `threadId` as `startTurn` or `resumeTurn`.

- `queueSteering({ ownerId, threadId, message })` returns a record whose `status` changes from `pending` to `delivered` when the next planner takes the batch. An interrupted planner returns its batch to the queue. The queue lives in the engine instance and survives pauses within that instance.
- `requestPause({ ownerId, threadId })` lets the current graph node finish. The Turn promise resolves with a `turn_pause` prompt, the last Thread commit, and any staged draft. Call `resumeTurn({ ownerId, threadId })` to continue from the saved boundary.
- `cancelTurn({ ownerId, threadId })` signals the active Pi run immediately. The running Turn promise resolves after the engine has rescued uncommitted edits, restored the last Thread commit's tree, and recorded `cancelled` and any `rescueRef`. Cancelling a paused Turn waits for the rescue and cleanup inside `cancelTurn`.

Set `budget` on `startTurn` with any of `maxWallTimeMs`, `maxModelCalls`, `maxTokens`, or `maxCostUsd`. Usage is cumulative for the Turn and excludes time waiting for the author. A budget pause preserves committed Work units and stages any partial draft. To raise limits, call `resumeTurn({ ownerId, threadId, response: { kind: "continue", budget: { maxModelCalls: 20 } } })`. Omitted limits keep their current values.

The runtime receives an abort signal and the remaining budget for each run. On abort, stop scheduling tools and let in-flight tools settle before returning or throwing. Report model calls, tokens, and measured USD cost as available, including usage incurred before an abort. Providers that run multiple model calls must check the remaining budget before each additional call and report `stoppedForBudget` when a limit prevents completion. Token and cost checks use reported usage, so a model response may spend past the remaining allowance. A cost ceiling requires the provider to report `costUsd`.

## Crash recovery, inspection, and forking

- `inspectThread({ ownerId, threadId })` returns the Thread's status (`active`, `paused`, `interrupted`, `completed`, `cancelled`), `commitSha`, `draftSha`, plan, pending author prompt, cumulative usage, pending steering items, and recorded checkpoints across restarts.
- `resumeTurn({ ownerId, threadId, checkpointId?, response? })` continues a paused prompt, replays an interrupted Turn, or rewinds from an earlier checkpoint (`checkpointId`) after reconciling the Git branch and worktree back to that checkpoint's `commitSha`/`draftSha`. Unexpected Git-visible edits are preserved on a `refs/noveltea/rescue/<threadId>/...` ref before restoring the saved tree.
- `forkThread({ ownerId, sourceThreadId, targetThreadId, targetStoryRoot, targetBranch?, checkpointId?, commitSha?, draftSha? })` creates a new Git branch and worktree aligned to the selected checkpoint and copies the checkpoint into the target Thread without mutating the source Thread or worktree. For a nested Story, `targetStoryRoot` must end in the same repository-relative catalog path (e.g. `/new-worktree/story`); the new Git worktree is created at `/new-worktree`, which must not already exist.
- Released draft snapshots and historical Thread tips are retained under `refs/noveltea/history/<sha>` so Git garbage collection preserves rewind and fork targets. Retain these refs for the lifetime of the corresponding checkpoint history.
- Do not start a new Turn to replay an interrupted one. A retried writer reuses its Work unit's draft ref and moves any superseded snapshot to a rescue ref without touching other drafts. If Git already promoted the expected draft, replay adopts that commit rather than creating another. A new Turn still requires a clean worktree.

## LangSmith tracing

Configure `tracing: StoryEngineTracingOptions` on `StoryEngine` (or set standard `LANGSMITH_TRACING=true` / `LANGSMITH_API_KEY` env vars, or run inside `withRunTree`). Each Turn creates or inherits a `story_turn` root span nesting LangGraph nodes, `pi_<role>` / `pi_reviewer:<lens>` wrappers, and Pi agent/turn/LLM/tool spans via `createPiLangSmithExtension`. Pass `tracing: { enabled: false }` to omit Pi tracing extensions and suppress LangGraph/Pi tracing spans and network requests even when tracing env vars or an ambient `RunTree` are present.

## LangGraph Studio

From the repository root, copy the root `.env.example` (if you do not already have a root `.env`) and the local Studio config template, set `NOVELTEA_STUDIO_CONFIG=./studio-config.local.mjs` in `.env`, and start the server:

```sh
cp -n .env.example .env
cp packages/engine/studio-config.example.mjs packages/engine/studio-config.local.mjs
pnpm --filter @noveltea/engine studio
```

LangGraph loads the repo-root `.env` (`../../.env` from `packages/engine/langgraph.json`), and Git ignores both local files. `NOVELTEA_STUDIO_CONFIG` points to a module whose default export is `StudioGraphOptions` (same fields as `StoryEngineOptions`, with `checkpointPath` optional). You can also export it in your shell instead of using an `.env` file; use an absolute path or a path relative to `packages/engine`. To run a Turn, the example runtime uses your local Pi credentials. Make sure `noveltea` is on `PATH`, and set `NOVELTEA_SKILLS_DIR` in `.env` if the skills are not installed in a standard location.

This serves [packages/engine/langgraph.json](langgraph.json) (`./src/studio-graph.ts:graph`), which calls `createStoryGraph(options)` to expose the production 6-node graph without creating a separate SQLite database. In Studio, submit graph input as `{"turn": {"ownerId": "local-owner", "threadId": "harbor-thread", "storyRoot": "/absolute/path/to/worktree", "objective": "Fix the spelling of harbor"}}`. Use a dedicated development worktree; runs make real Git commits.

## Host extension points

The headless engine accepts optional host adapters without importing application persistence, HTTP, authentication, or UI code:

- Supply either `checkpointPath` (engine-owned SQLite) or `checkpointer` (a caller-owned LangGraph `BaseCheckpointSaver`). Initialize the injected saver before constructing the engine and close it yourself. Forks copy the selected checkpoint and its necessary interrupt writes through the saver interface. `createStoryGraph` continues to leave checkpoint ownership to the LangGraph Studio host.
- Supply an async `steeringStore` implementing `enqueue(input)`, `listPending(key)`, `drainPending(key, deliveryId)`, `requeue(key, items)`, and `settleDelivery(key, checkpointedDeliveryId)`. Keys contain both owner and Thread IDs. Drain atomically selects pending entries, marks them delivered, and associates them with the unacknowledged delivery ID; requeue restores those same IDs in order ahead of newer items. Settlement atomically clears the unacknowledged batch marker, keeping items delivered if its ID matches the last successful planner checkpoint or restoring them to pending otherwise. Both requeue and settlement must be idempotent, and only one unacknowledged batch may exist per Thread. The engine settles against the durable LangGraph checkpoint before continuing a Turn or taking a new batch and after settlement of an invocation; an abrupt process kill before the planner checkpoint therefore replays the guidance, while one after it does not. The marker is not a second plan or execution store: Steering content and status live only in the adapter. A host must provide exclusive execution ownership per Thread (including across workers), atomic store transactions, and synchronous LangGraph durability; read-only inspection does not mutate unacknowledged deliveries while another worker may be active. With an injected store, await `engine.queueSteering(input)`; without it the existing synchronous in-memory handle remains available.
- Supply `workspaceBackendFactory(context)` to replace the confined local tools and native validation. Its context includes owner, Thread, Story root, step, active Work unit, review lens (where applicable), and installed skills. Implement `novelteaNarrative(request, options)` honoring the abort signal and output limit. Git checkpoint ownership stays with the engine.
- Supply `roleProfiles`, a map of scopes to model/thinking settings. For example `{ default: { model: "gpt-6.2-sol" }, "author:nt-puzzle-design": { model: "gpt-6-luna" }, "reviewer:continuity": { model: "gpt-6.2-sol", thinking: "high" } }`. Narrow scopes take precedence over a base profile, legacy `roles` base settings, then the default. For a Work unit with multiple matching skill scopes, the first listed matching skill wins. All models follow the same profile resolution rules; planners adapt Work unit size to the objective and Story readiness.
- Supply `onEvent(event)` for typed, ephemeral lifecycle notifications. Events carry the owner and Thread IDs; every start/resume/cancel invocation emits a start and settlement event, and node outcomes include interrupted or failed executions. Git snapshot and promotion events carry Story-relative changed paths (relative to the Work unit's committed baseline). Review lenses can complete in parallel. Usage events contain per-Pi-run deltas; wall time is not additive across parallel lenses. Listeners receive detached payloads and their failures do not interrupt the Turn. Events are not durable receipts; use `inspectThread` for authoritative catch-up after reconnecting.

The injected saver integration test covers MemorySaver and SQLite offline, and PostgresSaver when `DATABASE_URL` points to a test database. The latter initializes LangGraph's schema and deletes its uniquely named test Threads after running.

### Fixed-revision efficiency benchmarks (#42)

These opt-in benchmarks use the public StoryEngine, real Pi credentials, Git,
and the native CLI. They are separate from the full-Story live bake-off. Run
only this test file (not the entire live suite) for each measurement gate:

```sh
NT_LIVE_TEST=1 NT_BENCHMARK_PHASE=phase1 \
  pnpm --filter @noveltea/engine exec tsx --test test/live-efficiency.test.ts
```

Use `baseline`, `phase1`, `phase2`, or `phase3` for the corresponding
Studio/skills/CLI revisions. For a clean baseline use Studio `7f97268`,
skills `7202dc6`, and native CLI `ff3e92ef7` with this test harness copied
into that checkout (no production changes from subsequent phases).
The historical full-generation traces are useful context, not interchangeable
with a new fixed-revision measurement.

The harness runs six independent scenarios:

- Focused collaborative conversation edit, Luna/high, from
  `d6fb90d5424f325932923dc3cd6d23e0dc7e07e2`.
- Isolated read-only final Editorial review and any necessary focused repair
  of *The Missing Eleven*, Sol/medium, from
  `c3157355b9d88de5164789661b5ab354e607323e`.
- Initial Baseline discovery (stop at the first Question set) on a reproducible
  empty Story, for Luna/high and Sol/medium in both Creative modes.

The historical Git objects are not bundled with the Studio code. By default
the harness searches the local Studio repository storage at
`~/dev/noveltea-studio/apps/web/.local/studio-git`. On other machines, set
`NT_BENCHMARK_FOCUSED_REPO` and `NT_BENCHMARK_REVIEW_REPO` to local repositories
containing the exact commits, or set `NT_BENCHMARK_FIXTURE_ROOT` to a different
Studio repository store. Missing commits fail explicitly; no substitute
fixtures are generated. Each run clones the repository into a disposable
checkout with a fresh branch, checkpoint database and Pi session directory.
No source refs or working files are changed. The harness never authorizes
Protected canon changes. For focused edits, it answers any Question sets with
the same fixed creative direction and delegates the remaining creative details;
other approval gates remain unapproved.

Set `NOVELTEA_SKILLS_DIR` to the selected installed skills checkout's skills
directory and `NOVELTEA_BINARY` to the corresponding native executable when
not using the local defaults. `NT_LIVE_PROVIDER` defaults to `openai-codex`.
A single scenario can be selected with Node's `--test-name-pattern` before
the filename (e.g. `--test-name-pattern=discovery`).

JSON scorecards are saved under `.local/efficiency/<phase>/<run-id>/`
(or `NT_BENCHMARK_DIR`). Keep the same output directory across checkouts.
Failed scenarios also produce a report. Compare one selected run per phase:

```sh
pnpm --filter @noveltea/engine exec tsx test/compare-benchmarks.ts \
  /path/to/efficiency/baseline/RUN_ID \
  /path/to/efficiency/phase1/RUN_ID \
  /path/to/efficiency/phase2/RUN_ID \
  /path/to/efficiency/phase3/RUN_ID
```

Deltas are against the matching baseline, grouped by scenario, model,
Creative mode, exact initial commit, prompt and thinking level. Missing runs
are shown as missing rather than zero. Inspect the passed flag and review
and validation metadata before interpreting efficiency improvements.

Metric definitions: uncached input includes cache writes (also broken out);
cached input is cache reads; reasoning is a reported subset of output, with
the number of calls reporting that breakdown. Peak context is the largest
reported input context (including cached tokens). Pi transcript model calls
are cross-checkable against runtime-reported calls; post-control calls are
assistant responses after a successful control tool result and before the
next host prompt. CLI errors count nonzero native exit codes and tool errors
from agent-visible CLI results, with CLI_USAGE separately counted. Cost is
the sum of Pi's catalog-priced usage components, not a subscription charge.
Active wall time is the public engine invocation, excluding fixture setup and
post-run validation. Final quality metadata includes committed diff,
native validation/readiness, and Editorial verdicts; passing these checks
does not establish literary quality independently. A final reviewer that
finds no blocker does not force an unnecessary repair.
