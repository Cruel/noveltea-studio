---
status: accepted
---

# No Raw Shell Tool and Phased Workspace Isolation

Pi agents in NovelTea Studio will never receive a raw `bash` tool; they interact with Stories exclusively through path-confined typed file tools (`read`, `write`, `edit`, `move`, `delete`, `grep`, `find`, `ls`), read-only Git inspection (`git_status`, `git_diff` against the Work unit baseline, or `turnBaseSha` for final Editorial review), one flexible shell-free `noveltea_narrative` CLI tool (`validate | readiness | context | metrics | help` plus flexible flags, with host-pinned `<storyRoot>` and blocked `coverage`/`--project`), and small Zod-validated control tools behind a `WorkspaceToolBackend` interface. Milestone 0 runs against a strict realpath-confined local worktree backend for fast headless iteration and `langgraphjs dev` debugging; Milestone 1 Compose ports a Thread-scoped rootless Docker sandbox mounting only the active Story's `/story` subpath for multi-tenant OS-level isolation.

## Considered Options

- **No `bash` + dual `WorkspaceToolBackend` (local in Milestone 0, Docker rootless in Milestone 1) (chosen):** Removes arbitrary command execution immediately, keeps Milestone 0 and `langgraphjs dev` friction-free, and preserves OS-level tenant isolation over the shared `noveltea-cache` Git volume in multi-user Compose deployments.
- **Docker sandbox mandatory from Milestone 0 (rejected):** Adds daemon, Unix-socket, and container startup friction to headless skill/prompt iteration and `langgraphjs dev` before the authoring loop is proven.
- **Drop Docker sandbox permanently (rejected):** In multi-user deployments sharing a single Git cache volume, a path-confinement bug in Node or the native CLI could otherwise cross tenant boundaries.

## Consequences

- `WorkspaceToolBackend` includes an optional read-only external source root alongside writable `/story` so future `nt-story-import` document conversion plugs cleanly into the same confinement model without mixing raw manuscripts into Story canon.
- Path-confined `move` and `delete` file tools allow writers to recover from filename/directory typos without a shell, while read-only `git_status`/`git_diff`, a single flexible `noveltea_narrative` tool aligned directly with `noveltea-skills` CLI syntax, and host-resolved installed skill paths prevent relative-path, wrapper-drift, and raw-CLI stumbles observed in Phase 0 field testing.
- Ported `sandbox-controller` in Milestone 1 is decoupled from `noveltea-gen`'s legacy `Job` tables and authorizes mounts solely by Thread/Work-unit identity.
