---
status: accepted
---

# Strict Separation of Structural Validation, Craft Methodology, and Host Control

NovelTea Studio will never implement its own Story schema rules, prose-length/heading checks, or bespoke JSON review protocols in TypeScript. Deterministic structural validation, reachability, readiness, context assembly, and Protected canon diffs live exclusively in the `nt` native CLI (`noveltea narrative`); narrative craft and semantic/logic review criteria live exclusively in `noveltea-skills`; Studio enforces only sandbox isolation, Git concurrency, author consent gates, and review/resource budgets.

## Considered Options

- **Strict separation (chosen):** Guarantees portable skills and Studio author the exact same Story format, eliminates drift between external agents and Studio, and stops fragile TypeScript prose/quote regexes from blocking valid Stories.
- **Studio-level prose and review-schema guards (rejected):** In `noveltea-gen`, adding controller-only constraints (e.g., 1-Event-per-file checks, 70-char minimums, `v1`–`v5` quote-proof JSON review schemas, and rejecting `unverified` Events as hard stage failures) contradicted canonical `schema: '0.1'` and caused repeated `protocol-exhausted` failures on structurally valid drafts.

## Consequences

- Any genuinely universal structural invariant belongs in `nt` (`noveltea narrative`), not Studio.
- Any semantic or continuity check (knowledge leaks, clue fairness, voice, ending completeness) belongs in `noveltea-skills` (`nt-narrative-review`) and is judged by an independent read-only Reviewer Pi session.
- `noveltea-skills` must be cleaned of Studio-specific host-grant/receipt phrasing and CLI mismatches (such as `noveltea narrative --help`).
