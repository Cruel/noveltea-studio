---
status: accepted
---

# Independent Login Methods and Git Connections

Separate Studio login authority from Git repository authorization. Login-backed Git access is available as a convenience, and independently authorized Git connections do not confer permission to sign in. Every registered remote Repository has an explicit binding to an authorized identity; repository operations never silently select another identity.

This refines ADR 0009: linking an additional login method is not a prerequisite for connecting an additional Git identity. Better Auth retains ownership of login identities and sessions. The independent Git connection lifecycle and credential persistence are separate from login account management; their detailed schema and upgrade strategy require review before implementation.
