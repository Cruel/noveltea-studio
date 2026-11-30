# Efficiency certification — #46 (complete)

Parent: #38. Live measurements on 2026-11-29/30. This report records completion of #46, not a general release or engine-playability certification.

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

- [x] Full four-phase fixed-revision matrix recorded; historical CLI attribution remains limited by use of the current binary.
- [x] Both models/modes pass discovery response, question presentation and Foundation approval checks with zero post-control and native errors (final guidance retests below).
- [x] Controlled holistic/three-lens experiment executed and documented.
- [x] End-to-end Story plus focused edit complete with zero native errors, intact Protected canon and independent narrative/branch quality evidence.
- [x] Parent summary publication (initial and final findings).

## Follow-up certification — 2026-11-30

All historical replays completed. Additional scorecards (same columns as above, including incomplete attempts; quota-interrupted rows are not successful trials):

| Phase / Studio | Scenario | Model / mode | Result | Uncached | Cached | Output | Reasoning | Calls | Post-control | CLI errors | Peak context | Active s | Est. USD |
|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|

| baseline | final-review | gpt-6.2-sol / autonomous | pass | 187,000 | 619,008 | 10,196 | 1,746 | 29 | 5 | 0 | 44,914 | 109.4 | 0.537861 |
| baseline | focused | gpt-6-luna / collaborative | pass | 367,127 | 1,066,880 | 27,170 | 13,393 | 100 | 13 | 3 | 47,397 | 835.2 | 0.060966 |
| baseline | discovery | gpt-6-luna / autonomous | pass | 4,626 | 3,968 | 491 | 65 | 2 | 1 | 0 | 4,540 | 10.3 | 0.000748 |
| baseline | discovery | gpt-6.2-sol / autonomous | pass | 12,141 | 31,744 | 971 | 20 | 5 | 1 | 0 | 11,047 | 31.0 | 0.037166 |
| phase1 | final-review | gpt-6.2-sol / autonomous | fail | 341,505 | 1,197,312 | 20,798 | 4,698 | 58 | 0 | 0 | 51,289 | 239.0 | 1.010721 |
| phase1 | focused | gpt-6-luna / collaborative | pass | 114,582 | 342,144 | 8,987 | 4,481 | 34 | 0 | 0 | 29,512 | 1453.2 | 0.019373 |
| phase1 | discovery | gpt-6-luna / autonomous | pass | 6,911 | 3,840 | 1,236 | 208 | 2 | 0 | 0 | 6,716 | 27.3 | 0.001347 |
| phase1 | discovery | gpt-6.2-sol / autonomous | pass | 10,803 | 13,056 | 711 | 14 | 3 | 0 | 0 | 10,411 | 16.7 | 0.030022 |
| phase2 | final-review | gpt-6.2-sol / autonomous | pass | 469,942 | 1,730,816 | 28,347 | 8,102 | 82 | 0 | 1 | 53,908 | 324.6 | 1.396436 |
| phase2 | discovery | gpt-6-luna / autonomous | pass | 8,621 | 0 | 848 | 139 | 1 | 0 | 0 | 8,621 | 16.3 | 0.001286 |
| phase2 | discovery | gpt-6.2-sol / autonomous | pass | 9,020 | 8,448 | 1,451 | 35 | 2 | 0 | 1 | 8,848 | 34.4 | 0.033395 |
| phase3 0d66852 | discovery-response | gpt-6.2-sol / autonomous | pass | 56,533 | 114,688 | 3,049 | 189 | 15 | 0 | 0 | 14,970 | 95.3 | 0.155025 |
| phase3 0d66852 | discovery-response | gpt-6-luna / collaborative | fail | 58,124 | 105,984 | 4,544 | 1,609 | 13 | 0 | 2 | 17,379 | 107.6 | 0.009144 |
| phase3 0d66852 | discovery-response | gpt-6-luna / autonomous | fail | 64,829 | 168,960 | 5,447 | 2,017 | 17 | 0 | 4 | 20,067 | 137.3 | 0.010896 |
| phase3 0d66852 | discovery-response | gpt-6.2-sol / collaborative | pass | 62,379 | 104,704 | 3,168 | 140 | 14 | 0 | 0 | 15,168 | 86.8 | 0.166908 |
| phase3 a257ae8 | discovery-response | gpt-6-luna / collaborative | pass | 62,065 | 68,992 | 4,342 | 1,943 | 11 | 0 | 0 | 15,930 | 102.3 | 0.009067 |
| phase3 1c1933e | discovery-response | gpt-6-luna / autonomous | pass | 77,567 | 113,792 | 6,142 | 1,966 | 15 | 0 | 0 | 21,561 | 152.1 | 0.011966 |
| phase3 1c1933e | discovery-response | gpt-6-luna / collaborative | fail | 11,447 | 31,744 | 3,350 | 734 | 3 | 0 | 0 | 19,097 | 64.0 | 0.003137 |
| phase3 1c1933e | final-review | gpt-6.2-sol / autonomous | pass | 189,501 | 397,568 | 7,617 | 1,024 | 24 | 0 | 0 | 48,928 | 81.4 | 0.494929 |
| phase3 2192056 | discovery-response | gpt-6-luna / collaborative | quota | 36,365 | 22,016 | 2,841 | 880 | 6 | 0 | 0 | 14,935 | 59.0 | 0.005277 |
| phase3 2192056 | discovery-response | gpt-6.2-sol / collaborative | quota | 35,875 | 21,248 | 2,418 | 0 | 6 | 0 | 0 | 13,733 | 56.6 | 0.098055 |
| phase3 2192056 | discovery-response | gpt-6.2-sol / autonomous | quota | 36,466 | 30,976 | 2,069 | 79 | 6 | 0 | 0 | 18,665 | 51.4 | 0.096720 |
| phase3 2192056 | discovery-response | gpt-6-luna / autonomous | quota | 50,896 | 7,936 | 2,787 | 652 | 6 | 0 | 0 | 15,058 | 59.3 | 0.006562 |

Focused replays across baseline/Phase 1/Phase 2/corrected Phase 3 used 100/34/26/18 calls, 13/0/0/0 post-control calls, 3/0/1/0 CLI errors and $0.060966/$0.019373/$0.012539/$0.011094 estimated cost. This is an 82% call reduction versus the matched baseline replay. Phase 1 wall time is an outlier (overlapping runs, variable service latency); do not attribute a wall-time improvement to each individual phase. Final-review replays are not directly comparable as repair workloads differ: baseline and Phase 3 twice returned three passes on the known pre-repair revision, Phase 1 escalated a snapshot mismatch, Phase 2 repaired one authored-content file across three rounds and passed. The controlled experiment caught a blocker missed in both Phase 3 graph samples. Retain the lenses; review reliability needs additional evidence independent of efficiency.

Foundation-response certification: Sol passed both modes at 0d66852 with zero CLI and post-control errors. Luna Collaborative passed at a257ae8 and Autonomous at 1c1933e with the same strict telemetry targets. Luna Collaborative still offered a placeholder recommendation and a later run legitimately requested more specificity; therefore the stricter concrete-option check and coherent partial answer in 2192056 are not yet certified. Earlier Luna runs recovered from YAML scalar/type errors, not CLI usage errors. The repeated Foundation approval was traced to a substantive Editorial repair and stale proposed-status guidance. 0d66852 clarifies exact-revision host approval without bypassing the requirement to approve revised content; the benchmark rejects identical repeated proposals but permits genuinely changed proposals. a257ae8 verifies no extra inference after accepted rubric submission; 1c1933e adds general YAML scalar guidance, 2192056 clarifies concrete question options and adjusts the replay answer. No model-specific branches or new hard gates. Targeted tests and workspace typecheck/full offline suite passed (134 engine + 129 web; 30 opt-in skips) before the final guidance-only changes; targeted Foundation test passed afterward.

Full Story: The Return Envelope, revision b8c6a8a234f3c288e9142fedce21a7d9171d7a49, generated in 62 calls, 346,847 uncached / 899,328 cached / 27,104 output / 3,624 reasoning tokens, peak context 42,869, $1.0546668 estimated cost, 562.6 s reported active execution (633 s including rubric). Zero post-control calls, one nonzero native metrics call (Creative Direction absent), zero final diagnostics, 35 records, two reachable routes, six passing Editorial verdicts including all three final lenses. The original rubric rejected a valid ending without local branches. After correcting the test to accept a route-exclusive upstream branch while checking actual route and linked prose, the independent reassessment of the same unchanged revision passed all four criteria (3/3 each) with two verified passages and no rubric failures. Raw reassessment: .local/efficiency/phase3-full/2026-11-30T05-02-54-124Z/rubric-retest.json. This establishes literary/branch quality, not zero intermediate CLI errors or runtime playtesting.

Quota interruption: four 2192056 discovery-response attempts stopped during author execution; all recorded zero CLI/post-control errors up to the interruption. The second full run (The Last Deposition) stopped after the Foundation and architecture commits, 30 reported calls, $0.4570168 estimated cost; the kept Story and checkpoint database are under .local/efficiency/phase3-full-retest/stories/2026-11-30T05-54-51-331Z-autonomous-gpt-6.2-sol/. No remaining live processes were observed. The full replay had zero native/post-control errors through 29 completed calls before the quota interruption; a clean end-to-end result has not been verified. Do not count quota failures as narrative failures or passes.

Remaining: after quota refresh, verify the latest four discovery combinations and attempt to resume the preserved full Story from its checkpoint, including complete strict telemetry and independent rubric. A fresh full run is needed only if recovery/certification of the preserved run is not feasible. No need to repeat the historical comparison or controlled lens experiment. Keep #46 open until the strict outstanding acceptance criteria are established.


## Final guidance discovery verification — 2026-11-30 (04:04–04:09 local)

Studio 6305a9c (no engine changes since 2192056). Same empty baseline and concrete partial-answer fixture for all four configurations. All four passed with zero post-control and CLI errors, protected user direction and delegated agent decisions, skipped questions remaining unspecified, and explicit approval in Collaborative or explicitly delegated Foundation approval in Autonomous. The existing offline AuthorPromptCard/API tests verify safe Markdown and partial-answer rendering/transport. Manual inspection of successful live question options found no duplicate delegation placeholders.

| Scenario | Model / mode | Result | Uncached | Cached | Output | Reasoning | Calls | Post-control | CLI errors | Peak context | Active s | Est. USD |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| discovery-response | gpt-6-luna / autonomous | pass | 66,662 | 119,296 | 3,890 | 1,466 | 16 | 0 | 0 | 16,998 | 107.5 | 0.009804 |
| discovery-response | gpt-6.2-sol / autonomous | pass | 77,883 | 159,488 | 4,133 | 420 | 19 | 0 | 0 | 18,592 | 109.7 | 0.213045 |
| discovery-response | gpt-6.2-sol / collaborative | fail | 8,870 | 0 | 76 | 44 | 1 | 0 | 0 | 8,870 | 7.2 | 0.018500 |
| discovery-response | gpt-6-luna / collaborative | fail | 66,734 | 95,360 | 4,320 | 1,474 | 14 | 0 | 1 | 18,616 | 118.6 | 0.009787 |
| discovery-response | gpt-6.2-sol / collaborative | pass | 73,308 | 65,280 | 3,008 | 77 | 12 | 0 | 0 | 14,795 | 75.7 | 0.183224 |
| discovery-response | gpt-6-luna / collaborative | pass | 66,589 | 49,152 | 3,868 | 1,351 | 10 | 0 | 0 | 16,166 | 94.4 | 0.009084 |

Initial Sol Collaborative returned no control decision, and initial Luna Collaborative made one premature native call before Foundation existed despite producing a clean approved Foundation. Both passed on retry. These remain failed attempts, not silently discarded data. Successful question sets contained 5–10 questions, with no observed redundant delegation options. Engine typecheck passed. The four clean runs establish the tested behaviors, not a statistical reliability guarantee.


## Completed full-Story resume certification — 2026-11-30

The preserved Sol autonomous Turn, *The Last Deposition*, resumed at the saved checkpoint (1f1ec832-b8ae-65b0-800b-de5aa468c261) after the subscription quota refreshed. No fresh Story or reset of the existing commits was required. Studio 6305a9c has the same engine implementation as 2192056. Final clean Story revision: `06abe4800eb35a39d62f9cdd52b36ec6b527e280`. Original Foundation and architecture commits survived; four subsequent authoring commits completed interactive design and composition. The Turn finished without an author prompt or cancellation. All three final Editorial lenses passed. The independent rubric passed, including two distinct endings with verified route and authored passage evidence.

| Cumulative generation metric | Resumed Sol run |
|---|---:|
| Uncached input | 856,543 |
| Cached input | 2,830,848 |
| Output | 58,415 |
| Reasoning | 6,293 |
| Recorded model calls | 139 |
| Post-control calls | 0 |
| Native calls / errors | 68 / 0 |
| Other tool errors | 2 |
| Peak context | 64,109 |
| API-equivalent cost | $2.580321 |
| Engine-accounted active time | 1,197.95 s |
| Engine-accounted model calls | 131 |
| Resume generation wall time | 935.37 s |
| Independent rubric | 5 calls; $0.131348; 61.82 s |

Transcript and engine accounting differ because interrupted/uncommitted work remains in the transcript. The cumulative scorecard includes recorded work before the quota interruption; elapsed active time excludes the quota waiting period and must not be read as uninterrupted latency. Independent rubric usage is separate. Prior successful first-run Story and all failed attempts remain in the report.

Native validation exited 0 with zero diagnostics; 59 records, 12 authored-content records, four bounded-complete supported routes with no truncation, two materially distinct endings, and design minima passed through composition. The independent rubric scored prose 3/3, mystery 2/3, branch continuity 3/3, endings 3/3, no failures. The mystery could use a stronger competing inference; the reviewers also recommend runtime playtesting of route-local text, clue recall and manifest closure. These are not blockers under the rubric threshold. Duration (6.7–10.5 declared minutes) is a planning estimate, not measured runtime. Approved readiness and engine playability remain unverified; this is a draft Story certification.

The empty-baseline comparison necessarily checked zero pre-existing decisions. A supplemental native validation against the actual committed Foundation `f28777020675ec93b02064dc75c3cd041aaea6f3` checked four Protected decisions, complete with zero findings and exit 0. The focused edit also checked an existing Protected decision with no findings. Together these establish the targeted preservation checks, not verification of human authorization.

Evidence: `.local/efficiency/phase3-full-retest/stories/2026-11-30T05-54-51-331Z-autonomous-gpt-6.2-sol/resume-certification.json` and adjacent `protected-foundation-validation.json`. Final recommendation: retain the existing three-lens policy and adaptive orchestration; prioritize diverse repeated reviewer-quality measurements before any automatic lens removal, thresholds or compaction change. The historical phase comparison shows improvement in matched focused edit calls/cost and elimination of sampled post-control calls, not a universal latency or reviewer-quality guarantee. All five #46 acceptance items are satisfied by the recorded benchmarks, with the historical-binary, stochastic-retry, and runtime-playability limitations explicitly retained.
