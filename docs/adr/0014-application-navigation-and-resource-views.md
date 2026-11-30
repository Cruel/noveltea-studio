---
status: accepted
---

# Application Navigation and Resource Views

Use persistent Story and Thread URLs (`/stories/:storyId/:threadId`), with `/` as the Dashboard, `/repos` for registered repositories, `/repos/add` for discovery, `/stories` for the Story catalog, and `/settings` for general settings. Story-only URLs open the most recently accessed non-archived Thread or the empty Story workspace; explicit Thread URLs never silently substitute another Thread. Persist Thread access timestamps for cross-device navigation. Archived resources remain directly addressable and restorable; archived Threads cannot start Turns.

Use the existing noveltea-gen UI as the visual and interaction reference, adapting its shared avatar header, provider icons, typography and theme tokens to Studio without copying obsolete application dependencies. Settings and sign-out live in the avatar menu; Thread-specific settings remain contextual. Dashboard attention and activity views derive from bounded owner-scoped queries of durable state, without a separate activity table or background aggregation service. Reuse existing settings persistence.

Parent archival derives effective descendant visibility and operational restrictions without mutating descendant archive timestamps; restoring a parent therefore does not restore independently archived children.
