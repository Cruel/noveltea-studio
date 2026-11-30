---
status: accepted
---

# Migration Certification and Baseline Lifecycle

Treat pre-production upgrades as rehearsals for production: preserve existing users, credentials, Stories, Threads (including archived and interrupted Threads), checkpoints, Git worktrees, refs, unpublished changes and Publications. Review the exact schema and storage migration design before implementation; certify populated upgrades, clean installations, tenant isolation, constraints, data preservation and failure recovery on both SQLite and PostgreSQL using the common Kysely persistence implementation. Exercise the actual deployment migration entry point with synthetic fixtures and rehearse on an isolated copy of the development deployment before live cutover.

Keep migration infrastructure reusable and historical migrations isolated from normal runtime code. Pre-production migration modules and version-specific fixtures are disposable: consolidate them into a clean, equivalent production baseline before launch. Adoption by a populated database requires a separately verified one-time procedure, not deletion of migration history. Once production versions are supported, their migrations are immutable until their upgrade paths are explicitly retired; consolidation is permitted only with a defined baseline adoption/support policy. The application supports only the current schema, not permanent legacy adapters or parallel runtime paths.

Keep Git storage and checkpoint conversion separate from SQL migrations. Quiesce writers and take a coordinated backup of the application database, checkpoint stores and Git storage; preflight, stage, verify and only then activate the converted state. Certify retry or coordinated restoration after injected failures. The one-time conversion utility and its historical fixtures can be removed once the corresponding upgrade path is retired. Destructive migrations require explicit approval.
