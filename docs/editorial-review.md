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
