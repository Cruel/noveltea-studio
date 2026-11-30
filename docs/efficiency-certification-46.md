# Efficiency certification — #46 (partial)

Parent: #38. Live measurements on 2026-11-29/30. This report is evidence, not a release certification.

## Revisions and method

Baseline Studio `7f97268`, Phase 1 `8f19743`, Phase 2 `5f0c43a`, Phase 3 `94d41df`. Historical replays use isolated detached worktrees and the same fixed-revision benchmark harness. Baseline and Phase 1 use skills `7202dc6`; Phase 2 and Phase 3 use `e9702db`. Both companion issues (nt#651 and noveltea-skills#45) are landed. Current native CLI checkout `9f52347f4`, production executable SHA-256 `ade84a78cc93bfc459c1048ef16bcf572177ee4861448eecc4679d832905a4fe`; metrics --summary is available. Historical replays used this current binary, not a verified historical binary, so CLI effects cannot be cleanly isolated. Historical runs overlap in time; timings are directional. One sample per configuration does not estimate variance.

Pinned focused input: `d6fb90d5424f325932923dc3cd6d23e0dc7e07e2`. Pinned pre-repair review: `c3157355b9d88de5164789661b5ab354e607323e`. Empty discovery fixture: `451952c394deabc4f6ff7f8a6a6d4d13765ecdba`. Provider openai-codex, Luna high thinking / Sol medium. Raw JSON scorecards under `.local/efficiency/<phase>/<run-id>/`. Costs are API-equivalent estimates, not subscription charges.

## Measured scorecards

Pass means the scenario's assertions passed; initial discovery checks only the question pause, not response quality or CLI perfection on the pre-fix harness. CLI errors count nonzero native calls, not only usage errors. Reasoning is provider-reported, not an additional chargeable token count.

| Phase | Scenario | Model / mode | Result | Uncached | Cached | Output | Reasoning | Calls | Post-control | CLI errors | Peak context | Active s | Est. USD |
|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| baseline | discovery | gpt-6-luna / collaborative | pass | 12,008 | 6,528 | 1,132 | 113 | 3 | 1 | 0 | 7,754 | 25.9 | 0.001832 |
| baseline | discovery | gpt-6.2-sol / collaborative | pass | 12,302 | 22,528 | 1,268 | 11 | 4 | 1 | 0 | 11,334 | 29.0 | 0.039537 |
| phase1 | discovery | gpt-6-luna / collaborative | pass | 6,921 | 3,840 | 1,364 | 199 | 2 | 0 | 0 | 6,729 | 28.2 | 0.001412 |
| phase1 | discovery | gpt-6.2-sol / collaborative | pass | 9,632 | 3,840 | 1,047 | 9 | 2 | 0 | 0 | 9,440 | 22.9 | 0.030118 |
| phase2 | discovery | gpt-6-luna / collaborative | pass | 8,621 | 0 | 896 | 161 | 1 | 0 | 0 | 8,621 | 17.1 | 0.001310 |
| phase2 | discovery | gpt-6.2-sol / collaborative | pass | 9,039 | 8,448 | 1,357 | 52 | 2 | 0 | 1 | 8,866 | 31.3 | 0.032493 |
| phase2 | focused | gpt-6-luna / collaborative | pass | 65,926 | 252,672 | 6,839 | 3,087 | 26 | 0 | 1 | 22,708 | 176.9 | 0.012539 |
| phase3 | discovery | gpt-6-luna / autonomous | pass | 8,671 | 0 | 1,018 | 192 | 1 | 0 | 0 | 8,671 | 19.4 | 0.001376 |
| phase3 | discovery | gpt-6-luna / collaborative | pass | 8,673 | 0 | 951 | 149 | 1 | 0 | 0 | 8,673 | 18.6 | 0.001343 |
| phase3 | discovery | gpt-6.2-sol / autonomous | pass | 9,165 | 8,448 | 1,417 | 78 | 2 | 0 | 1 | 8,942 | 34.7 | 0.033345 |
| phase3 | discovery | gpt-6.2-sol / collaborative | pass | 8,670 | 0 | 1,485 | 80 | 1 | 0 | 0 | 8,670 | 30.9 | 0.032190 |
| phase3 | final-review | gpt-6.2-sol / autonomous | pass | 165,928 | 479,488 | 7,124 | 1,093 | 27 | 0 | 0 | 42,654 | 79.2 | 0.451045 |
| phase3 | focused | gpt-6-luna / collaborative | fail | 75,674 | 379,776 | 6,106 | 3,284 | 22 | 0 | 0 | 34,927 | 172.9 | 0.014418 |
| phase3 | discovery-response | gpt-6-luna / autonomous | fail | 67,562 | 194,560 | 5,084 | 1,838 | 19 | 0 | 2 | 19,487 | 132.7 | 0.011244 |
| phase3 | discovery-response | gpt-6-luna / collaborative | fail | 37,757 | 203,008 | 4,504 | 1,963 | 15 | 0 | 3 | 24,366 | 118.4 | 0.008058 |
| phase3 | discovery-response | gpt-6.2-sol / autonomous | fail | 93,664 | 148,224 | 3,798 | 401 | 21 | 0 | 1 | 14,766 | 116.5 | 0.240130 |
| phase3 | discovery-response | gpt-6.2-sol / collaborative | fail | 56,280 | 101,376 | 2,932 | 120 | 14 | 0 | 1 | 14,829 | 81.4 | 0.152018 |
| phase3 retest | focused | gpt-6-luna / collaborative | pass | 64,368 | 200,576 | 5,302 | 2,314 | 18 | 0 | 0 | 25,354 | 141.4 | 0.011094 |

## Phase attribution and quality

- Phase 1 eliminated post-control calls on both matched collaborative discovery replays (one each to zero). Luna calls fell from 3 to 2 and Sol from 4 to 2. Phase 2 further reduced Luna to 1; Sol remained at 2 with one nonzero CLI result. Phase 3 initially reached 1 call on both collaborative runs. Initial discovery does not exercise warm planner/reviewer reuse, so it does not independently prove those mechanisms' savings.
- Phase 3 both modes/model combinations reached the intended question pause. Luna included placeholder recommendation options duplicating built-in delegation; Sol Autonomous had a nonzero native CLI call. Response replays proved the need for further certification: Luna Collaborative fabricated milestone.foundation and reached validation escalation; other runs completed Foundation work but had nonzero intermediate CLI results. Treat these as failures of the strict target, not successful certification.
- Phase 3 focused edit initially attached composition readiness for the entire Milestone; two unrelated pre-existing content gaps blocked completion. It had zero post-control/CLI errors but did not commit the edit. Phase 2 focused edit committed and preserved Protected canon, but had one CLI error. A lower token bill is not sufficient if the edit fails. The corrected Phase 3 retest (07be3eb) passed: 18 calls, zero post-control/CLI errors, clean commit adee5aae, one protected decision checked with no findings, six changed paths, independent reviewer pass, both investigation routes reachable. Two other tool errors were recorded. Compared with the original historical trace, calls fell from 56 to 18 and active time from 437.8 s to 141.4 s; historical author responses differ, so this is directional.
- Phase 3 pinned final review completed with zero native errors, zero post-control calls, four Protected decisions checked and no findings; it passed all three lenses without a repair commit. On the historical known-defect revision this is a potential false negative. The controlled comparison below caught a material blocker on exactly that revision, so a completed graph Turn alone does not prove literary quality.
- Original historical trace (not a controlled replay): focused Luna 56 calls, 8 post-control, 4 nonzero CLI calls (2 usage), 140,382 uncached / 478,592 cached / 14,693 output / 7,771 reasoning, peak 21,649, 437.8 s, $0.026171; full Sol 194 calls, 21 post-control, 18 nonzero CLI calls (17 usage), 1,237,138 uncached / 4,571,392 cached / 84,458 output / 11,065 reasoning, peak 69,835, 1690.6 s, $3.775995. Different full-Story prompts and author interactions prevent a controlled comparison.

## Controlled review experiment

Same pre-repair Git revision and read-only workspace, same Sol medium model, same full-review instructions and skill addendum, one holistic session vs three parallel specialized sessions. The three lenses remained unchanged in production. Raw result: `.local/efficiency/phase3/2026-11-30T04-58-36-523Z/review-experiment/result.json`.

| Metric | Holistic | Three lenses |
|---|---:|---:|
| Uncached input | 43,928 | 155,777 |
| Cached input | 168,960 | 584,192 |
| Output | 3,325 | 8,222 |
| Reasoning | 1,228 | 2,225 |
| Model calls | 8 | 27 |
| Post-control calls | 0 | 0 |
| CLI calls / errors | 5 / 0 | 14 / 0 |
| Peak context | 42,220 | 45,854 |
| Active seconds | 81.142 | 77.920 |
| API-equivalent USD | 0.138002 | 0.4521932 |

Historical repair `f612da1` addresses two aspects of a combined narrative problem: corroboration is missing before the shared-memory payoff, and the opening memory occurs before acquisition in the arrival briefing. Both arms caught the missing corroboration as a blocker (continuity and voice lenses independently caught it; fairness passed). Neither clearly identified the acquisition-order defect as a blocker. This is one of two known defect aspects in each arm, not a general recall rate. Specialized lenses added advice on intake chronology and eligibility/holding action; holistic advice included the cup, signed reason, setting blackout and pacing. Both arms respected read-only scope. No independent proof of exhaustive defect detection or prose quality follows from this one sample.

Three lenses cost 3.28 times as much with nearly the same wall time. Keep the current lens policy; collect repeated samples on diverse revisions before deciding adaptive review depth. Do not set an arbitrary story-size threshold. Phase 1 post-control savings are established for the sampled initial discovery calls; more evidence is needed for warm-session savings and whether compaction is warranted.

## Changes and remaining acceptance

Commit `07be3eb` adds response replays, controlled review experiment, strict phase 3 telemetry checks, and planner/tool guidance: don't call metrics before Creative Direction exists; use native Milestone IDs only for actual Milestone-completion objectives; no fake recommendation/delegation options. This is guidance, not a new hard lock. The existing offline regression suite exercises approval and Protected canon. Focused-edit live retest passed; remaining live retests are required. A follow-up harness change records revision provenance at run start and preserves local Git diffs for prose assessment. The pre-fix Sol Autonomous response scorecard was labeled with the later commit at write time; its process started before the fix and is treated as pre-fix evidence. Offline: 262 passing, 0 failures, 30 opt-in skips; workspace typecheck passed, and targeted benchmark tests/typecheck passed after the provenance change. Standards and spec review performed directly; no DevSpace subagent review facility was advertised.

- [ ] Full four-phase matrix, with actual historical binary when measuring CLI attribution.
- [ ] Both models/modes pass discovery response, question presentation and Foundation approval checks with zero post-control and native errors.
- [x] Controlled holistic/three-lens experiment executed and documented.
- [ ] End-to-end Story plus focused edit complete with zero native errors, intact Protected canon and independent narrative/branch quality evidence.
- [x] Parent summary publication (partial findings; not a completion claim).

At report publication the full Sol Story benchmark had committed Foundation and architecture and was drafting composition. Historical pinned replays and post-fix discovery response checks had not all completed. Their completed scorecards, not their launch, determine acceptance. Do not close #46 or #38 on partial evidence.
