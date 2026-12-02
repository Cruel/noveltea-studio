# Studio targeted narrative certification (#66)

## Contract and rollout

The model-facing Pi tool calls the restricted `agentNovelteaNarrative` backend method; both local and Docker backends route it through the same strict validator. The trusted `novelteaNarrative` / `runNovelteaNarrative` path retains native full reports for host inspection and validation consumers. No trust switch is exposed to the model. Help is restricted to the actual agent contract. Native JSON is returned unchanged when complete and within budget; overflow returns valid, explicitly incomplete JSON with narrowing guidance and intact diagnostics/authority evidence where it fits, never a partial JSON document or an implied successful check. Exact route-index branch identities containing a slash are accepted only for that selector; path-like arguments remain prohibited elsewhere. Native selection matches are not whole-Story passes or consent.

Compatible artifacts verified on 2026-12-02:

- Native selector implementation: Cruel/nt#668, `b82e167cd60579aa5dea8a58ef412fd6a2fdd9dd`; local CLI checkout `2caede0a075d3d1f559e91e7b1985a6a657b0a8b`.
- Production CLI binary SHA-256: `e4e2e9b96c6d694822ebf2b7708572e22e367cff25c998b2b656dece86d01337`.
- Runtime skill guidance: Cruel/noveltea-skills#47, `81d4e45e9c05affdc2ec83c5b57063d6532f59d2`.
- Built the agent and init images; initialized a separate Compose project and verified its actual mounted skills, role prompts, tool schemas, restricted help, compact hints, targeted queries and blocked full reports using the production CLI. Rebuilt the agent after the branch-ID fix and verified branch filtering with the mounted skill fixture.
- The existing stopped production stack's mounted skills were older. Its data and services were not changed; normal Compose initialization with the compatible skill source must run before serving the new agent. Image certification is not a claim that the production stack is running.

## Fixed revision live evidence

The Quiet Index (Story5), pinned at `6f3b066fc94eedc08e038725d5a516c17686297f`, with verified comparison base `3ac59198b5087ca5fd338075f7f0a036eb6b70a1`. Used a disposable sparse checkout with local object alternates because the source is a partial clone missing an unrelated README blob. The source Story was not edited. Both checks used the actual Studio Pi reviewer runtime, Codex `gpt-6-luna`, low thinking, and the same restricted tools as ordinary reviewers.

| Task | Trusted full reference bytes | Targeted returned bytes | Estimated full tokens | Estimated targeted tokens | Bytes saved | Targeted tool calls | Tool errors |
|---|---:|---:|---:|---:|---:|---:|---:|
| Pacing (metrics) | 136526 | 22796 | 34132 | 5701 | 83.3% | 4 | 0 |
| Progression (validation + readiness) | 258303 | 14921 | 64558 | 3733 | 94.2% | 6 | 0 |

Estimates are ceil(characters/4) per response, not provider tokenizer counts; full references were obtained by the trusted harness and never sent to the model. Targeted totals include repeated calls. These are returned-evidence comparisons, not end-to-end context or latency benchmarks.

Pacing identified 24 witnessed routes, the first fingerprint, 3,143 words, 26–42 minutes, disposition branch and exact budget finding. Progression retrieved Event witness and branch progress, Milestone alternatives, impact index and exact affected rows, verified base SHA, protected-canon status and composition readiness obligations. Both distinguished structural evidence from playtesting and human authorization. The progression summary mistyped one character group in the pinned HEAD SHA; the actual checkout was pinned and tool requests used the correct comparison base. No full-report requests occurred. An earlier pacing run tripped the test's thousands-separator assertion; an earlier progression run made incompatible position/detail calls and an unnecessary readiness ID filter. The final run used explicit valid scoped readiness guidance and succeeded without tool errors. These retries are not evidence that every future model will choose valid flags without errors.

Reproduce (with the pinned Story5 checkout and compatible binaries/skills):

```sh
NT_LIVE_TARGETED_NARRATIVE=1 NT_TARGETED_STORY_REPO=/path/to/pinned-checkout \
  pnpm --filter @noveltea/engine exec tsx --test test/live-targeted-narrative.test.ts
```

Raw local results: `.local/targeted-narrative-66/latest.json` (not checked in).

## Regression coverage

Native selector parity with trusted full results on the installed harbor-note fixture; local and Docker backend paths; exact branch-ID selector and path rejection; baseline SHA and protected-canon finding preservation; unsupported flags/help; bounded JSON and recovery; actual role methodology and mounted skill checks. Existing host-only full report and exact-revision validation reuse tests remain intact. No orchestration, review-depth, database or sandbox authority changes.
