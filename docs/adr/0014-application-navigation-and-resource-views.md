---
status: accepted
---

# Application Navigation and Resource Views

Use persistent Story and Thread URLs (`/stories/:storyId/:threadId`), with `/` as the Dashboard, `/repos` for registered repositories, `/repos/add` for discovery, `/stories` for the Story catalog, and `/settings` for general settings. Story-only URLs open the most recently accessed non-archived Thread or the empty Story workspace; explicit Thread URLs never silently substitute another Thread. Persist Thread access timestamps for cross-device navigation. Archived resources remain directly addressable and restorable; archived Threads cannot start Turns.

Store Thread-scoped Inspector and Story Reader navigation state (`tab`, `file`, `record`, `route`, `rev`, `scope`) in typed URL search parameters on `/stories/:storyId/:threadId` so opening records, files, diffs, Graph nodes, or reading routes pushes browser Back/Forward history without rewriting Thread access timestamps or re-running the Thread route loader. Keep pure layout preferences (panel collapse, split widths, diff layout, appearance) in `localStorage`. Stale or missing Inspector search parameters degrade with an inline fallback notice rather than failing a valid Thread route. Switching Threads preserves the active `tab` while clearing Thread-specific parameters (`file`, `record`, `route`, `rev`, `scope`).

Adapt provider icons, Geist typography, and semantic theme tokens into a compact, full-height three-pane workspace shell on `/stories/*` (collapsible/resizable left navigation sidebar, center Chat pane, and collapsible/resizable/maximizable right Story Inspector) with Dashboard, Repositories, and the avatar menu (Settings and Sign-out) anchored in the left sidebar rail so all three panes share a single aligned top header row. Keep a slim shared top header on standalone catalog and settings routes (`/`, `/repos/*`, `/stories`, `/settings`). Thread-specific settings remain contextual. Dashboard attention and activity views derive from bounded owner-scoped queries of durable state, without a separate activity table or background aggregation service. Reuse existing settings persistence.

Parent archival derives effective descendant visibility and operational restrictions without mutating descendant archive timestamps; restoring a parent therefore does not restore independently archived children.
