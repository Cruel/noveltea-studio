---
status: accepted
---

# Independent Login Methods and Git Connections

Separate Studio login authority from Git repository authorization. Login-backed Git access is provisioned automatically for authorized login identities on their first authenticated Studio request, without a separate activation step. Existing Git connections are authoritative: automatic provisioning never reconnects a disconnected identity, overwrites independent authorization, or changes a Repository binding. Independently authorized Git connections do not confer permission to sign in. Every registered remote Repository has an explicit binding to an authorized identity; repository operations never silently select another identity.

This refines ADR 0009: linking an additional login method is not a prerequisite for connecting an additional Git identity. Better Auth retains ownership of login identities and sessions. The independent Git connection lifecycle and credential persistence are separate from login account management; their detailed schema and upgrade strategy require review before implementation.

Disconnecting or losing Git authorization preserves the binding, Repository and retained authoring state; only operations that need remote credentials are blocked. Reconnecting the same provider identity restores the connection; a different identity requires explicit rebinding. Removing login authority must preserve independent repository authority, and removal of the final login method is prohibited. The transition of login-backed credentials to independent authorization requires a reviewed credential lifecycle contract.

Each OAuth credential grant has one refresh authority. Login-backed Git connections reference the Better Auth account instead of duplicating its tokens. Before removing a login method that supplies repository authorization, independently authorize the same provider identity and preserve its existing bindings through the transition. Independent Git connection credentials are encrypted under a dedicated NT_GIT_CREDENTIAL_KEY, bound to owner and provider identity, with database-backed refresh concurrency protection and explicit reauthorization on uncertain refresh outcomes. Web owns provider credentials and refresh; workers receive only ephemeral operation-scoped access as in ADR 0010.
