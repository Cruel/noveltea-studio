---
status: accepted
---

# Repository Ownership and Shared Git Storage

Use Repository as a first-class owner-scoped entity for managed, local and remote Git sources, with multiple Stories per Repository and independent Threads per Story. Only the add-repository workflow discovers the full accessible remote catalog; Story creation selects from registered repositories. Share the remote Git object store at the Repository boundary, retaining independent Thread worktrees and all tenant, quota and sandbox guarantees in ADR 0010.

Initialize new remote Stories in their initial Studio Thread without writing to the remote default branch; explicit Publication remains the only remote-writing author workflow. Repository registration and Git storage consolidation are distinct concerns: the latter requires a dedicated, verified one-time storage cutover rather than permanent parallel layouts. Apply the preservation and migration lifecycle requirements of ADR 0013; the detailed storage cutover algorithm remains subject to review before implementation.
