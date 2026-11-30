# #52 offline converter implementation progress

The approved design remains `milestone-4-cutover-design.md`, sections 4–6.
This is a progress record, not a new design or an activation runbook.

Implemented on the cutover integration branch:

- Read-only Git inventories and disposable owned Repository staging, including
  managed repositories and multiple no-checkout remote clones. Private ref
  conflicts, unknown config, unexpected linked worktrees and ambiguous dirty
  primary checkouts fail closed. Source-specific upstream retention refs
  preserve distinct observations without creating canonical upstream tips.
  Preserve objects, reflog tips and audit copies, linked Thread files/indexes
  and Git administrative links in stage.
- SQLite and PostgreSQL physical checkpoint conversion using the pinned
  saver serializer; preserve physical row keys, historical ancestry, channel
  versions and pending writes. Explicitly handle initial `__start__`, Turn,
  storyRoot and review Send payloads; reject unmatched roots and unclassified
  legacy paths. Verify public saver tuples before committing receipts.
- Bind owned storage inventories to #51's catalog plan and owner-specific
  physical paths. Verify approved inventory before copying, stage SQLite DB
  copies via SQLite backup API and actual #51 migration entry point, and
  persist protected stage evidence and a non-COMPLETE journal. No live
  filesystem activation, runtime entry point, or release command.

Remaining #52 acceptance work (do not close or deploy):

- Deployment-wide admission/lifecycle locks, quiescence and sandbox lease
  verification, consistent whole-deployment backups with capacity/inode
  preflight, configuration/credential/Pi preservation and verified restore.
  The current staging API assumes this work is already complete; it does not
  independently authenticate the backup reference or enforce the lock.
- Complete Git inventory/provenance and verification: external local
  repositories and historical local worktree relocation, shallow and
  alternate stores, other supported admin/config variants, retained SQL and
  checkpoint commit closure, ref transactions and complete classification of
  historical path occurrences. Conservative rejection of unsupported states
  is not proof that all admissible states are handled.
- Complete PostgreSQL coordinated staging/backup entry point (the checkpoint
  converter itself is exercised against real PostgreSQL). Audit all typed
  app/Pi paths and transcript references.
- Activation with final canonical Git links, durable per-step receipts and
  filesystem generation receipt, exact retry/restore evidence and fault
  handling. Do not mark COMPLETE. #53 is the subsequent integrity gate,
  not a replacement for the maintenance implementation.

Verification on 2026-11-30: `pnpm typecheck` and `pnpm test` passed with
a disposable PostgreSQL 17 server (engine: 134 passed/17 skipped;
web: 163 passed/3 skipped; no failures). After review hardening, all nine
targeted maintenance tests and web typecheck passed, including real
PostgreSQL. This is not #53 certification. Manual standards/spec review
identified the remaining items above; the connector did not expose parallel
review subagents.
