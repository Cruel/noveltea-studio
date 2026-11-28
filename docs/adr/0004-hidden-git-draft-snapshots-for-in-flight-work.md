---
status: accepted
---

# Hidden Git Draft Snapshots for In-Flight Work

In-flight Story edits across `author_unit`, `merge_and_validate`, `independent_review`, and `await_author` pauses are stored as immutable hidden Git commits under `refs/noveltea/drafts/...` (`state.draftSha`, parented directly on `state.commitSha`) rather than committing each draft round to the Thread branch or leaving files uncommitted. Only `commit_checkpoint` advances the Thread branch—producing exactly one clean Git commit per completed authoring Work unit. A final Editorial review of an already committed Story can complete without a new Git commit; any changes required by that review follow the same draft snapshot and checkpoint process.

## Considered Options

- **Hidden Git draft refs + one final Thread commit (chosen):** Keeps the Thread's visible Git history, fork points, and PR diffs free of review-round noise while giving LangSmith Studio immutable mid-review time-travel and providing one uniform mechanism for protected-canon approval pauses and parallel worker branches.
- **Uncommitted worktree until commit (rejected):** Loses mid-review rewindability in LangSmith Studio and still requires separate branch/ref handling for `await_author` crash durability and parallel `Send()` writers.
- **Commit every author/review round onto the Thread branch (rejected):** Pollutes Thread history, fork selectors, and Publication PRs with intermediate draft/fix commits.

## Consequences

- Rewinding or forking any LangGraph checkpoint (including mid-review or approval pause) deterministically restores the exact files from `draftSha` or `commitSha`.
- Unplanned process crashes mid-turn are handled cleanly at node entry by saving any unexpected dirty worktree diff to a rescue ref and resetting to `draftSha ?? commitSha`.
- Promotion and discard release temporary draft refs in the same Git transaction that retains their commits under `refs/noveltea/history/<sha>`. Rewind retains the old Thread tip before moving the branch. Keep these hidden history refs while any checkpoint store can still refer to their commits.
