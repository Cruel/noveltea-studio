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

The runtime receives the selected role settings, an engine-assigned Pi session ID, host-resolved skills, and the only tools it should expose. Each Work unit gets a fresh writer session. A batch proposes an ordered plan and dispatches its first Work unit; the planner reassesses the remaining plan after each checkpoint. The engine calls the native `noveltea` CLI on `PATH` (or `novelteaBinary`) and won't promote a draft if validation exits nonzero. Failed validation leaves its hidden ref and checkpoint intact. `ask_author` returns a pending question without writing to Git; interrupt/resume and Foundation approval are follow-up work, as are Editorial review and the built-in live Pi adapter.

## Crash recovery

Reopen the same SQLite database and replay the saved graph run with `engine.graph.invoke(null, { configurable: { thread_id: JSON.stringify([ownerId, threadId]) }, durability: "sync" })`. Do not start a new Turn to replay an interrupted one. The engine preserves unexpected Git-visible edits on a `refs/noveltea/rescue/<threadId>/...` ref before restoring the saved tree. A retried writer reuses its Work unit’s draft ref and moves any superseded snapshot to a rescue ref without touching other drafts. If Git already promoted the expected draft, replay adopts that commit rather than creating another. A new Turn still requires a clean worktree.

## LangGraph Studio

From the repository root, set `NOVELTEA_STUDIO_CONFIG` to the path of a local module whose default export is `StoryEngineOptions` (including a runtime). Then run:

```sh
pnpm dlx @langchain/langgraph-cli@1.8.1 dev --config packages/engine/langgraph.json
```

This registers the same compiled graph as `StoryEngine.startTurn`. In Studio, submit graph input as `{"turn": {"ownerId": "local-owner", "threadId": "harbor-thread", "storyRoot": "/absolute/path/to/worktree", "objective": "Fix the spelling of harbor"}}`. Use a dedicated development worktree; runs make real Git commits. The development server manages its own checkpoints; direct `StoryEngine` runs use the configured SQLite database.
