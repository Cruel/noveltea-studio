# NovelTea Studio Web

Run from the monorepo root with Node 22.22+ and pnpm:

```sh
pnpm install
pnpm dev
```

Open http://127.0.0.1:3000. The Milestone 1 shell uses a seeded local admin, with no OAuth configuration. This is a **trusted local-only** application; do not expose it on the network until real authentication is added. Production builds use `pnpm build` and `pnpm --filter @noveltea/studio start` (loopback binding).

## Persistence

- `STUDIO_DATA_DIR`: directory for managed repositories, linked Thread worktrees and the default SQLite database (defaults to `.local/studio` relative to the Web package).
- `DATABASE_URL`: optional PostgreSQL connection URL. When set, startup migrates that database's selected schema instead of SQLite. The Git data directory remains local.
- `pnpm --filter @noveltea/studio migrate`: apply the Kysely migrations explicitly; normal startup also migrates.
- `pnpm --filter @noveltea/studio typegen` / `typegen:check`: regenerate or verify the physical schema types from a fresh SQLite database.
- `pnpm --filter @noveltea/studio schema:parity`: check SQLite and, with `DATABASE_URL` or `NT_TEST_PG_URL`, compare PostgreSQL schema and value conversions. PostgreSQL conformance tests create and drop uniquely named schemas and require permission to create schemas. Never use a privileged production connection for testing.
- `pnpm --filter @noveltea/studio test:browser`: after building, exercise the production UI using Chromium (`pnpm --filter @noveltea/studio exec playwright install chromium` if necessary).

Kysely owns application records only. LangGraph execution state, Pi conversation history and canonical Story data do not belong in these tables. Runtime writes use replayable database-only transactions; Git effects belong to StoryRepoManager.

## Stories and Threads

Managed Stories start with an empty initial commit on `main`; both managed and connected Stories receive an initial Main Thread. Connect a local repository by its absolute Git root and optionally provide a committed Story subdirectory (e.g. `story`). New Threads branch from the repository's committed HEAD, never from dirty files in the primary checkout. Each Thread has its own linked worktree. Archiving hides the Thread but preserves it. Deletion removes the linked worktree and cascades message/steering rows; committed branches are retained. Deletion refuses dirty or mismatched worktrees to avoid losing uncommitted work.

The Chat area and Outline/Explorer/Diff tabs are shells for subsequent engine and inspector integration. No Turn execution is implemented here.

## Role profiles and Turn budgets

Open Settings to choose provider/model and thinking levels discovered from the local Pi configuration. The first available reasoning model seeds two editable profiles; no fixed model IDs are assumed. If Pi has no available credentials, budget settings remain editable and profile seeding is deferred until a model is discovered. Run `pi /login` locally or configure a supported API key, then refresh models.

Each base scope (planner, author, reviewer) must have exactly one assignment; specialized scopes override their base. A Thread can inherit the owner's profiles or maintain its own complete profile set. Individual Thread budget fields inherit the owner value when blank; owner blanks are unlimited, and zero is a valid stopping limit. The Thread header also sets its default Creative mode. TurnService can call `SettingsService.resolve(ownerId, threadId)` for fresh engine inputs at Turn start.

For direct Web-package commands that use the engine, build it first (`pnpm --filter @noveltea/engine build`); the root dev, test, typecheck and build commands handle this automatically.
