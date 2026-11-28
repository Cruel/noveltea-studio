# StoryEngine

`StoryEngine` runs a Turn in a dedicated, clean Git Thread worktree. Start on a checked-out branch with an existing commit and configure Git author identity. The host gives the Turn exclusive access to its worktree, keeps the SQLite checkpoint database outside it, and binds each owner and Thread to its worktree. The host is responsible for authenticating the opaque `ownerId`.

```ts
const engine = new StoryEngine({
  runtime, // host-supplied PiRuntimeProvider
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

The runtime receives the selected role settings, an engine-assigned Pi session ID, host-resolved skills, and the tools it should expose. Each Work unit gets a fresh writer session and reuses it for validation and Editorial revisions. The planner dispatches the first unit in its plan and reassesses the rest after each checkpoint. For a scoped unit, `dispatch_units` accepts `milestone: { id, stage }`, where `stage` is a native readiness stage.

After validation and any required approvals, a fresh, read-only reviewer uses `nt-narrative-review` to inspect the staged diff and Story context. In `dispatch_units`, use `review: "trivial"` for mechanical edits such as typo fixes, which still pass native validation. Other Work units receive Editorial review by default. Architecture and Milestone units always receive review. Use `review: "final"` for the last holistic Work unit on a full Story. It runs three parallel reviews covering continuity and branch-specific knowledge, clue and interaction fairness, and voice, pacing, and setting.

Only blockers trigger automatic Editorial revisions. Advisory suggestions are retained in `reviewerFeedback`. After three blocked rounds, the `editorial_escalation` prompt includes the latest `draftSha` and blockers. Resume with that SHA and an `accept`, `steer`, or `discard` decision. Steer supplies feedback to the same writer session and starts a new review cycle.

The engine validates staged drafts against the committed baseline using the native `noveltea` CLI on `PATH` or the configured `novelteaBinary`. A Turn with a pending prompt can continue through `resumeTurn`. A `protected_canon_approval` prompt includes the staged SHA and exact native findings and requires its own explicit approval. After three failed repairs, a `validation_escalation` prompt offers revision, discard, or acceptance where author approval gates permit it. Responses to either prompt must include its `draftSha`. Accepting a structural diagnostic can leave a commit that the CLI rejects as the baseline for a later Turn.

## Turn controls

The controls use the same `ownerId` and `threadId` as `startTurn` or `resumeTurn`.

- `queueSteering({ ownerId, threadId, message })` returns a record whose `status` changes from `pending` to `delivered` when the next planner takes the batch. An interrupted planner returns its batch to the queue. The queue lives in the engine instance and survives pauses within that instance.
- `requestPause({ ownerId, threadId })` lets the current graph node finish. The Turn promise resolves with a `turn_pause` prompt, the last Thread commit, and any staged draft. Call `resumeTurn({ ownerId, threadId })` to continue from the saved boundary.
- `cancelTurn({ ownerId, threadId })` signals the active Pi run immediately. The running Turn promise resolves after the engine has rescued uncommitted edits, restored the last Thread commit's tree, and recorded `cancelled` and any `rescueRef`. Cancelling a paused Turn waits for the rescue and cleanup inside `cancelTurn`.

Set `budget` on `startTurn` with any of `maxWallTimeMs`, `maxModelCalls`, `maxTokens`, or `maxCostUsd`. Usage is cumulative for the Turn and excludes time waiting for the author. A budget pause preserves committed Work units and stages any partial draft. To raise limits, call `resumeTurn({ ownerId, threadId, response: { kind: "continue", budget: { maxModelCalls: 20 } } })`. Omitted limits keep their current values.

The runtime receives an abort signal and the remaining budget for each run. On abort, stop scheduling tools and let in-flight tools settle before returning or throwing. Report model calls, tokens, and measured USD cost as available, including usage incurred before an abort. Providers that run multiple model calls must check the remaining budget before each additional call and report `stoppedForBudget` when a limit prevents completion. Token and cost checks use reported usage, so a model response may spend past the remaining allowance. A cost ceiling requires the provider to report `costUsd`.

## Crash recovery

Reopen the same SQLite database and replay the saved graph run with `engine.graph.invoke(null, { configurable: { thread_id: JSON.stringify([ownerId, threadId]) }, durability: "sync" })`. Do not start a new Turn to replay an interrupted one. The engine preserves unexpected Git-visible edits on a `refs/noveltea/rescue/<threadId>/...` ref before restoring the saved tree. A retried writer reuses its Work unit’s draft ref and moves any superseded snapshot to a rescue ref without touching other drafts. If Git already promoted the expected draft, replay adopts that commit rather than creating another. A new Turn still requires a clean worktree.

## LangGraph Studio

From the repository root, set `NOVELTEA_STUDIO_CONFIG` to the path of a local module whose default export is `StoryEngineOptions` (including a runtime). Then run:

```sh
pnpm dlx @langchain/langgraph-cli@1.8.1 dev --config packages/engine/langgraph.json
```

This registers the same compiled graph as `StoryEngine.startTurn`. In Studio, submit graph input as `{"turn": {"ownerId": "local-owner", "threadId": "harbor-thread", "storyRoot": "/absolute/path/to/worktree", "objective": "Fix the spelling of harbor"}}`. Use a dedicated development worktree; runs make real Git commits. The development server manages its own checkpoints; direct `StoryEngine` runs use the configured SQLite database.
