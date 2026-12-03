---
status: accepted
---

# Author Authority Boundaries and Open Draft Co-Editing

We separate author authorization from creative work allocation: any Work unit within a Turn may freely create or edit unapproved `draft` records across narrative domains (for example, adding a witness Character or Fact while authoring an Event), while `Protected canon` changes and external `Publication` remain hard deterministic consent gates.

## Considered Options

- **Open draft co-editing + hard protected-canon gate (chosen):** Eliminates cross-owner dependency deadlocks, private Blueprint schemas, and multi-controller handoffs when tightly coupled narrative records need to evolve together.
- **Per-domain write silos on drafts (rejected):** Treating World, Character, Event, Choice, Puzzle, and Composition as mutually untrusted security domains in `noveltea-gen` manufactured coordination failures whenever a scene needed an adjacent draft record.

## Consequences

- `Protected canon` (`authority: user-protected`) changes are detected deterministically via `noveltea narrative validate --base` and always require explicit author approval before committing.
- Explicit narrow requests from the author (e.g., "only edit this paragraph") remain enforceable as scoped instructions and verifiable via diff/Editorial review.
- New-Story Creative Direction approval is required by default before full generation proceeds, but may be skipped when the author explicitly delegates unattended end-to-end generation. Aggregate Foundation approval accepts the baseline (`status: approved`) while preserving `origin: agent, authority: delegated` on agent-chosen defaults; only user-origin decisions and individually accepted proposals become `authority: user-protected`.
- Initial Foundation Editorial review and repair precede exact author approval or explicitly delegated approval. A waiver of remaining Editorial blockers is not Foundation approval. Only the verified host approval metadata transformation carries the reviewed revision's clearance forward; other draft changes require independent assessment.
