# StoryEngine

`StoryEngine` runs a non-interactive Turn in a dedicated, clean Git Thread worktree. The Story root is the worktree root; start on a checked-out branch with an existing commit and configure Git author identity. The host must give a running Turn exclusive access to its worktree and keep the SQLite checkpoint database outside it. `ownerId` is an opaque host identity, not an authentication check. The host binds each owner and Thread to its worktree.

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

The runtime receives the selected role settings, an engine-assigned Pi session ID, host-resolved skills, and the tools it should expose. Each Work unit gets a fresh writer session and reuses it for validation repairs. The planner dispatches the first unit in its plan and reassesses the rest after each checkpoint. For a scoped unit, `dispatch_units` accepts `milestone: { id, stage }`, where `stage` is a native readiness stage.

The engine validates staged drafts against the committed baseline using the native `noveltea` CLI on `PATH` or the configured `novelteaBinary`. A Turn with a pending prompt can continue through `resumeTurn`. A `protected_canon_approval` prompt includes the staged SHA and exact native findings and requires its own explicit approval. After three failed repairs, a `validation_escalation` prompt offers revision, discard, or acceptance where author approval gates permit it. Responses to either prompt must include its `draftSha`. Accepting a structural diagnostic can leave a commit that the CLI rejects as the baseline for a later Turn.

## Crash recovery

Reopen the same SQLite database and replay the saved graph run with `engine.graph.invoke(null, { configurable: { thread_id: JSON.stringify([ownerId, threadId]) }, durability: "sync" })`. Do not start a new Turn to replay an interrupted one. The engine preserves unexpected Git-visible edits on a `refs/noveltea/rescue/<threadId>/...` ref before restoring the saved tree. A retried writer reuses its Work unit’s draft ref and moves any superseded snapshot to a rescue ref without touching other drafts. If Git already promoted the expected draft, replay adopts that commit rather than creating another. A new Turn still requires a clean worktree.

## LangGraph Studio

From the repository root, set `NOVELTEA_STUDIO_CONFIG` to the path of a local module whose default export is `StoryEngineOptions` (including a runtime). Then run:

```sh
pnpm dlx @langchain/langgraph-cli@1.8.1 dev --config packages/engine/langgraph.json
```

This registers the same compiled graph as `StoryEngine.startTurn`. In Studio, submit graph input as `{"turn": {"ownerId": "local-owner", "threadId": "harbor-thread", "storyRoot": "/absolute/path/to/worktree", "objective": "Fix the spelling of harbor"}}`. Use a dedicated development worktree; runs make real Git commits. The development server manages its own checkpoints; direct `StoryEngine` runs use the configured SQLite database.
