---
status: accepted
---

# Single Flat LangGraph Execution Owner

We will run all Story authoring—Baseline discovery, focused collaborative edits, and full autonomous generation—through one flat ~6-node LangGraph `StateGraph` with zero nested subgraphs, rather than multiple specialist graphs or a custom Kysely workflow engine.

## Considered Options

- **Single flat LangGraph `StateGraph` (chosen):** Gives durable `interrupt()`/`Command(resume)` human-in-the-loop pauses, `Send()` fan-out/fan-in for parallel work, and LangSmith Studio interactive graph visualization and time-travel debugging while keeping graph wiring small (~150–250 LOC) and domain-agnostic.
- **Custom Kysely-led TypeScript runner:** Simpler dependency footprint and single database, but forfeits LangSmith Studio interactive graph debugging and requires hand-building durable wait states and parallel fan-out/join scheduling.
- **Nested LangGraph subgraphs per specialist (rejected):** Prior experience in `noveltea-gen` showed nested subgraphs cause checkpoint-namespace and `Command(resume)` workarounds while encoding narrative methodology into TypeScript.

## Consequences

- **Strict four-store ownership:** LangGraph owns active execution state (plan, task status, pending interrupt, commit pointers); Git owns Story content and history; Pi sessions own agent conversation context; Kysely owns application records (users, Stories, Threads, chat messages, steering queue, publications). Never duplicate execution state across Kysely and LangGraph.
- **Exit criterion:** If integrating the graph with Studio Web's chat, steering, and forking endpoints forces duplicating execution state back into Kysely or adding replay-defense receipt chains, drop the `StateGraph` wrapper and run the same plain node functions directly on Kysely.
