---
status: accepted
---

# User-Configurable Role Profiles and Hierarchical Scope Resolution

NovelTea Studio replaces hardcoded model presets with user-editable **Role profiles** persisted per `ownerId` (and overridable per Thread), mapped to extensible execution scopes resolved hierarchically (`<base>:<qualifier>` → `<base>` → default profile). First-run bootstrap seeds two editable starter profiles—**Plan & Review** (`planner`, `reviewer`) and **Author** (`author`)—populated from models discovered via Pi's `ModelRuntime`.

## Considered Options

- **Data-driven Role profiles + hierarchical scope fallback (chosen):** Eliminates hardcoded model IDs/presets from Studio UI, lets authors freely keep 2 profiles, merge to 1, split into 3 (`Planner`, `Author`, `Reviewer`), or specialize narrower scopes (such as `author:nt-puzzle-design` or `reviewer:continuity`) later without schema migrations.
- **Hardcoded UI presets (`Mixed`, `Sol`, `Luna`) or fixed 2/3-column settings tables (rejected):** Goes stale whenever models change and forces schema/UI migrations when experimenting with different role counts or specialized review/craft scopes.

## Consequences

- `packages/engine` resolves Role profiles through the scope hierarchy uniformly across models, respecting configured thinking levels without silent model-specific floors or planner stage splitting. Model-agnostic adaptive guidance favors a single cohesive Work unit for focused existing-Story edits and bounded Milestone-sized Work units for full Stories.
- Default Turn budgets (`maxWallTimeMs`, `maxModelCalls`, `maxTokens`, `maxCostUsd`) are stored alongside Role profiles per `ownerId` and remain overridable per Thread/Turn.
