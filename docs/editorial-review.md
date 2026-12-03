# Editorial review scope and repair lifecycle

Follow-up to [#38](https://github.com/Cruel/noveltea-studio/issues/38) and the Story5 efficiency audit.

## Proportionate execution

The planner retains trivial, standard and final review modes. Mechanical edits
may skip Editorial review under the existing eligibility rules, standard
Work units use one independent reviewer, and a final holistic Work unit
runs three independent read-only reviewers. Structural validation and author
authority gates are unchanged.

The shared `nt-narrative-review` skill routes standard reviewers to only the
procedures their assignment requires. Final reviewers receive exactly one
preloaded procedure (from the installed skill inventory):

| Lens | Procedure | Primary evidence |
| --- | --- | --- |
| Continuity | `continuity.md` | Causality, branch state, chronology, Character knowledge, source-first continuity ledger |
| Player experience | `player-experience.md` | Choices, Puzzle fairness, player exposure, intelligible consequences |
| Narrative craft | `narrative-craft.md` | Dramatic Arc, voice, pacing, scope/playtime, presentation |

Significant incidental defects outside a lens may still be reported. Final
review is holistic collectively, not three redundant holistic investigations.
The persisted lens keys `continuity`, `fairness`, `voice` remain stable for
Role profiles and checkpoints. Each distinct preloaded procedure participates
in methodology fingerprints and provider cache identity. A procedure change
invalidates that reviewer's session, not unrelated reviewer templates.
Install Studio and the corresponding skills revision together; a missing
assigned procedure is an explicit configuration failure.

## Incremental evidence

Each authoring/repair attempt creates an immutable draft snapshot while
leaving the accepted Thread checkpoint unchanged. The initial review
uses the Work-unit checkpoint or Turn baseline for a final review. Once a
reviewer's verdict is acknowledged, its last-reviewed SHA is persisted.
Returning reviewers default to the tree diff between that SHA and the
current authoritative draft. A path-scoped or explicit `scope: "full"`
comparison remains available for a concrete evidence gap. No automatic
full Turn diff is requested on re-review. A missing or invalidated transcript
restores the initial prompt and baseline-pinned tools, preserving outstanding
finding obligations. Host-provided exact-revision validation remains evidence;
reviewers retrieve targeted additional native evidence only as needed.

## Findings and repair

The reporting control accepts structured new blockers (summary, affected
Story-relative paths, evidence, observable resolution) and a disposition for
every previously unresolved finding. The host assigns lens/round/ordinal
IDs within the active Work unit, records first/last revision, tracks failed
attempts and retains the finding history. A superseded finding must name an
explicit new replacement blocker. Unknown, omitted or duplicate dispositions,
and a passing verdict with unresolved blockers, are rejected without
accepting a control decision.

The author receives consolidated unresolved findings; identical normalized
summary/path/resolution obligations merge while retaining every reviewer ID
and evidence. Related but non-identical findings remain separate obligations
and the author is instructed to group root causes and verify each condition
against the edited files and affected histories before finishing. Independent
re-review decides whether the fixes pass. There is no new author-side
approval gate. The ordinary repair loop, three-round escalation, independent
persistent reviewer sessions, parallel fan-in, and Git publication rules
remain intact. All three final lenses still re-review a repair; no automatic
lens invalidation or arbitrary review-depth threshold is introduced.

Existing trace and escalation views retain string projections of blockers
and suggestions. Earlier stored unstructured findings remain readable;
unresolved historical blockers are carried forward on an in-flight resume.

## Verification

Focused tests cover revision-pinned incremental/default and explicit original
diffs, transcript-loss reconstruction, specialized methodology/fingerprint
selection, stable finding dispositions, duplicate consolidation, parallel
review, budget pause/restart, fork/rewind, Protected canon, and escalation.
The controlled holistic-vs-specialist live benchmark now uses the actual
specialized procedure for each lens. Live defect-detection and token
comparisons against the pinned Story4/Story5 revisions remain a measurement
task; offline contract tests do not establish creative-quality improvement.

The initial focused live continuity smoke test on the pre-repair Story5
snapshot returned a pass despite the known missing Character-knowledge
effects. The continuity procedure was tightened to require checking modeled
initial knowledge and acquisition effects independently of prose visibility.
The live smoke test did not reach the repair round and is not a successful
quality comparison; the revised procedure still needs live validation.

## Foundation and playable Milestone checkpoints

Story6 exposed a workflow issue: a validated Foundation was presented to the
author before its Editorial assessment; the subsequent repair required another
approval. New Foundations now receive independent Editorial assessment and
repair before the exact proposed draft is offered for approval, even if a
planner marks the assignment trivial. Explicit delegation skips the human
approval interaction, not Editorial assessment. A Foundation Editorial
escalation waiver clears only the listed Editorial blockers on that revision;
it does not authorize the Foundation or Protected canon.

The host persists `foundationEditorialClearedSha` with the draft checkpoint.
The approval transformation changes only status and explicitly accepted
Creative Decision authority, verifies unchanged semantic fields and saved
bytes, and carries clearance to the resulting exact draft. Native admission
is checked again after approval; no second model review is needed for that
metadata-only transition. A changed author draft must receive its own review.
Native validation escalation cannot waive initial Foundation validity.

For full narrative development the planner prefers cohesive playable
Milestone Work units: Event design and linked player-facing Composition,
using native Composition readiness for the real Milestone. This is adaptive
guidance, not a mandatory stage sequence or forced unit count. Reviewers
must apply route-duration and dramatic-payoff checks when the unit delivers
playable Content. The portable skills own the craft procedures; Studio does
not implement word-count gates. Focused edits and explicitly narrower
interactive work retain their existing scope.

Story6's second final repair used 33 model calls, roughly 120 KB of native
evidence and 73 KB of reads, retaining the first repair's history and reaching
124K input tokens. Earlier scope reconciliation, complete-scene repair and
targeted reuse of evidence address the observed work pattern. No automatic
compaction, forced fresh repair sessions, new token caps or changes to the
three-lens final review have been introduced. Live end-to-end benefit and
creative quality remain to be measured on the next Story.

### Revision-bound review reuse

A final review runs after authoring unless the planner explicitly dispatches
`reviewOnly: true` without a Milestone. Review skill selection alone does not
change execution ownership.

The first final review still runs all three independent lenses. After a repair,
the host may carry forward a passing verdict for an identical Story tree, or
carry forward passing fairness and craft verdicts for an isolated additive
knowledge grant within the continuity review's blocking paths. The latter
requires unchanged prose, existing Events, unchanged gates and other metadata,
and no other typed consumer or writer of the affected knowledge pair. Current
native validation and authorization must pass; reviewer configuration and
methodology must match. The continuity reviewer must reassess the change.
Any uncertainty, missing Git evidence, changed prose, or other substantive
edit falls back to independent review. Trace events distinguish retained passes
from new model verdicts.

A scoped Composition pass can supply small lens-specific observations with
fully read Story source paths. The host records their original committed
revision and provides only receipts whose named source bytes remain unchanged.
These are leads, not certified semantic facts or substitutes for independent
whole-Story review. Initial final reviewers start with diff statistics and
request concrete path-scoped evidence. Ledger observations are not repeated in
the planner's feedback projection.

Duration estimates remain unverified when Milestone Event allocations overlap.
The native metrics report identifies overlap and missing estimates without
inventing exact playable-prose counts or changing completion gates.

### Turn token accounting

The cumulative Turn usage includes an optional provider-reported token
partition (uncached input, cache reads, cache writes, and output). Studio's
usage display includes cache writes in uncached input and calculates the
cache hit percentage over input tokens only. Output is reported separately.
The total-token budget and API-equivalent cost calculation are unchanged.
The partition is accumulated over the same session-entry deltas as the
total and across parallel review lenses, persisted in checkpoints and
settled Traces, and shown on active and collapsed settled Traces.

Legacy usage or incomplete provider partitions remain unknown rather than
being reconstructed from the total or silently treated as zero. The
historical Pi logs can be audited independently; this change does not
rewrite past Turn summaries or checkpoints.
