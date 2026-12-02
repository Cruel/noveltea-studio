# Primed Role-Specific Methodology Prefixes (#65)

Follow-up to #38 superseding the earlier deferral of cross-session Codex prompt-cache reuse without forking `@earendil-works/pi-coding-agent` or `@earendil-works/pi-ai`.

## Runtime Design Summary

- **Primed role templates ([pi-methodology.ts](../packages/engine/src/pi-methodology.ts)):**
  - Replaces Pi's generic coding-assistant boilerplate and host-path `<cwd>` with a concise NovelTea-specific system prompt and constant virtual `<cwd>/story</cwd>` (set via `before_agent_start` on `event.systemPromptOptions.cwd`, leaving `SessionManager` storage paths untouched).
  - Places each role's minimum stable core corpus first in `primedPrefix`:
    - `planner`: `nt-catalog`, `nt-story-orchestrate`
    - `author`: `nt-catalog`
    - `reviewer`: `nt-catalog`, `nt-narrative-review`
  - Places any non-core task-selected specialist skills (`unit.skills`, `nt-story-discovery`) in a deterministic, non-duplicated `specialistSuffix` (`appendSystemPromptOverride`), keeping reference documents on-demand via `skill://`.
  - Separates `primedFingerprint` (immutable core prefix + `/story` virtual cwd, used for provider cache identity) from `fullFingerprint` (including specialist skills, used for local Pi session invalidation and checkpoint matching).
- **Codex provider/runtime seam ([pi-codex-cache.ts](../packages/engine/src/pi-codex-cache.ts), [pi-provider.ts](../packages/engine/src/pi-provider.ts)):**
  - For `model.api === "openai-codex-responses"` main-session calls (`cacheRetention !== "none"` and `sessionId === sessionManager.getSessionId()`), derives a 54-character `nt-p1-<48-hex>` key from `ownerId`, credential scope (`isolated`/`ambient`, `agentDir`/vault tag, auth source, normalized endpoint stripped of userinfo/query/fragment), physical `api`/`provider`/`model`, canonical leading declared tool schema (`name`, `description`, `parameters`, optional `constrainedSampling` — distinguishing writer/read-only, pinned vs incremental `git_diff`, and control tool variants), `primedFingerprint`, initial baseline reasoning effort (`effortBaseline: "initial"`), and `serviceTier`.
  - Raw credentials, Story content, Thread IDs, and revision SHAs never enter cache key material.
  - Warm reopened sessions (e.g., Editorial review Round 2 where `git_diff` adds `scope` mid-session or a Role profile adjusts thinking level) fingerprint their leading declared tools (`messages[0].toolsAdded`) and initial `providerThinkingLevel` so Round 2 stays on its Round-1 cache key and reuses its full conversation history.
- **Transport policy & Pi 1.7.0 limitation:**
  - In Pi 1.7.0, `openai-codex-responses` uses `options.sessionId` both for `prompt_cache_key`/`session-id` routing and as the map key for process-global WebSocket pooling and `previous_response_id` continuation (`websocketSessionCache` / `websocketSseFallbackSessions`), while `AgentSession.dispose()` cleans up by the local session UUID.
  - Rather than conflating cache routing with WebSocket continuation state, shared Codex caching explicitly selects stateless `transport: "sse"` (zstd-compressed HTTP POST SSE with per-request `AbortSignal` and Codex-SSE-scoped HTTP retry for transient 429/5xx errors).
  - Non-Codex providers, compaction/summary calls (`cacheRetention: "none"`), and `codexPromptCache: "session"` retain default Pi session-ID, retry, and `"auto"` transport behavior (including WebSocket-to-SSE fallback).

## Controlled Live Verification (2026-12-02)

Harness: [live-prefix-cache.test.ts](../packages/engine/test/live-prefix-cache.test.ts) (`NT_LIVE_TEST=1`).
Model: `openai-codex/gpt-6-luna` (`thinking: low`), fixed Story revision `d6fb90d5424f325932923dc3cd6d23e0dc7e07e2`, skills `08c659d241072bd9784115c87ce73b169a81ecf1`, isolated unique `ownerId` per arm (`session` unique-UUID baseline vs `shared` primed SSE policy). Raw artifact: `.local/efficiency/prefix-cache-65/2026-12-02T23-04-53-847Z.json`.

### Role Corpus Accounting (Separate from Uncached Input)

| Role | Core skills | Specialist skills | Primed prefix bytes | Specialist suffix bytes | Full prompt bytes | Redundant preloaded `SKILL.md` reads |
|---|---|---|---:|---:|---:|---:|
| Reviewer (Exp A) | `nt-catalog`, `nt-narrative-review` | none | 21,335 | 0 | 21,335 | 0 |
| Author (Exp B) | `nt-catalog` | `nt-character-development` | 7,930 | 8,716 | 16,648 | 0 |

### Experiment A — Same-Role Cross-Session Hits (3 Independent Reviewer Sessions: R1 primes, R2 & R3 concurrent)

All three reviewers executed real workspace tools (`find`, `read`, `noveltea_narrative`) and submitted valid `submit_review` verdicts with zero Story mutations.

| Arm | Calls | Uncached input | Cached input | Output | Peak context | Avg TTFT (ms) | Active time (ms) | Cache-miss calls | Fresh R2/R3 Call-1 cached / total |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---|
| `session` (baseline) | 10 | 25,261 | 32,256 | 839 | 6,652 | 1,504 | 16,812 | 4 | 0 / 5,291 and 0 / 5,290 |
| `shared` (primed SSE) | 15 | 14,956 (-40.8%) | 77,440 (+140.1%) | 917 | 9,395 | 1,692 | 24,310 | 1 | **5,120 / 5,291 (96.8%)** and **5,120 / 5,290 (96.8%)** |

Notes: The single miss in `shared` was R1's cold priming call (5,290 uncached). Both concurrent fresh lenses hit 5,120 cached tokens on Call 1 (TTFT 825 ms and 839 ms) and continued growing independently without interference. Total active time and call count reflect model-chosen inspection depth (15 calls vs 10 calls in this single sample).

### Experiment B — Alternating Growing Histories (3 Independent Author Sessions: A1 → A2 → B1 → A3 → B2 → C1)

All three authors executed real workspace tools (`find`, `ls`, `read`, `git_status`, `noveltea_narrative validate`) on isolated disposable worktrees.

| Arm | Calls | Uncached input | Cached input | Output | Peak context | Avg TTFT (ms) | Active time (ms) | Cache-miss calls |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `session` (baseline) | 17 | 28,233 | 59,776 | 353 | 5,802 | 1,030 | 21,036 | 5 (3 fresh cold starts + 2 intra-session misses) |
| `shared` (primed SSE) | 18 | 14,343 (-49.2%) | 79,360 (+32.8%) | 382 | 5,831 | 1,160 | 25,279 | 2 (A1 cold prime + 1 provider miss on A2 Call 1) |

Per-step alternating cache behavior in `shared`:
- `A1` cold-primed 4,910 tokens and grew to 5,052 (`4,736` cached on follow-up tool calls).
- `A2` experienced one normal provider-side cache miss on its first call (`5,120` uncached, recorded as a non-fatal miss), then hit `4,992`–`5,248` cached tokens and grew to 5,722.
- Fresh `B1` hit **4,736 / 4,908 (96.5%)** on Call 1 (vs 0 / 4,908 in baseline) and grew to 5,084.
- Returning to `A3` after `B1` hit **5,632 / 5,796 (97.2%)** — reusing A's entire growing history without interference from B.
- Returning to `B2` after `A3` hit **4,992 / 5,133 (97.3%)** — reusing B's entire growing history without interference from A.
- Fresh `C1` hit **4,736 / 4,906 (96.5%)** on Call 1 (vs 0 / 4,906 in baseline).

Limitations: Single-sample live run; hit rates, provider-side cache misses (such as A2's miss above), and TTFT vary with provider load and model-chosen tool calls and are not guaranteed constants.

## Follow-up: specialized Editorial review

Final review lenses now preload distinct specialist procedures (see
[Editorial review](editorial-review.md)); they have separate stable primed
methodology fingerprints and cache keys rather than one shared key across
the three lenses. Compatible sessions of a given lens can reuse their own
prefix; warm repair rounds retain the original session and incremental
diff behavior. The original live experiment above remains historical evidence.
