# NovelTea Studio

NovelTea Studio is a workspace for developing canonical NovelTea Stories through ongoing author–agent conversations.

## Language

### Repository Access

**Login method**:
An identity authorized to sign into a Studio user account.
_Avoid_: Git connection

**Git connection**:
An authorization to access Git repositories on behalf of a Studio user, distinct from permission to sign into Studio.
_Avoid_: Login method

**Repository**:
A Git repository in a Studio user's catalog that can contain multiple Stories. A Repository is Studio-managed, local, or remote.
_Avoid_: Story

**Registered repository**:
A remote Repository explicitly added to a Studio user's catalog.
_Avoid_: Discovered repository

**Repository binding**:
The association between a Registered repository and the Git connection authorized to access it.

### Core Workspace

**Story**:
A canonical NovelTea narrative project rooted in a repository directory and composed of typed narrative records.

**Thread**:
A continuous author–agent conversation that develops an independent revision lineage of one Story.
_Avoid_: Job, session, workspace

**Turn**:
One author request and the resulting agent response or work within a Thread, optionally producing reviewable Story changes without ending the Thread.
_Avoid_: Job run, task run

**Thread fork**:
A new Thread descended from an exact verified checkpoint in another Thread, preserving visible ancestry while evolving independently.

**Checkpoint**:
A verified snapshot of Story content and Turn execution state that a Thread can inspect, rewind to, or fork from.
_Avoid_: Savepoint, snapshot receipt

**Creative mode**:
A policy governing how much creative initiative an agent takes and when it asks for author input; a Thread has a default mode that individual requests may override.

**Role profile**:
A user-configured model and thinking-level profile assigned to one or more execution scopes (such as planning, authoring, or Editorial review) and overridable per Thread.
_Avoid_: Hardcoded preset, model tier

### Authoring & Review

**Baseline discovery**:
The initial author–agent conversation that establishes a new Story's Creative Direction before full Story development.
_Avoid_: Onboarding pipeline

**Work unit**:
A bounded authoring objective dispatched within a Turn, such as Foundation, Architecture and Cast, a Milestone, or a focused revision.
_Avoid_: Specialist assignment, stage job

**Editorial review**:
An independent, read-only critique of proposed Story changes against the author's objective and narrative craft standards.
_Avoid_: Specialist review, protocol audit

### Author Authority & Interaction

**Protected canon**:
Story decisions marked as author-protected that cannot be altered without explicit author approval.

**Author question**:
A bounded request for author direction with structured options or free-text input and optional recommendations; answering it never grants approval to alter Protected canon.
_Avoid_: Author choice

**Question set**:
One or more related Author questions presented together for a single author response round.

**Studio delegation**:
An explicit author response authorizing NovelTea Studio to decide a bounded question or proceed without pausing for approval where permitted; delegation never authorizes silent changes to Protected canon.

**Steering**:
Author guidance submitted while a Turn is actively running, queued to reshape remaining work at the next planning boundary.
_Avoid_: Live injection, mid-run override

**Author review**:
An author's inspection of proposed or committed changes in a Thread, distinct from automatic Editorial review and external Publication.

**Publication**:
An explicit author action that publishes a verified Story revision to an external repository review workflow such as a pull request or merge request.
