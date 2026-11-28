---
status: accepted
---

# Dual Authentication Modes and Per-User Encrypted Pi Credential Vault

NovelTea Studio supports two explicit authentication modes controlled by `STUDIO_AUTH_MODE`: loopback-only `local` mode (seeded `local-admin`, local host-path repos, and local host Pi credentials for frictionless development) and fail-closed Better Auth `oauth` mode (mandatory in Docker Compose and whenever binding beyond loopback), pairing both GitHub and GitLab OAuth behind a single `GitHostingProvider` seam with an AES-256-GCM per-user Pi credential vault.

## Considered Options

- **Dual `local | oauth` mode + GitHub/GitLab OAuth + encrypted per-user Pi vault (chosen):** Keeps single-user `pnpm dev` and offline tests zero-config while guaranteeing multi-user/network deployments fail closed on missing OAuth config, block host-filesystem repo paths, isolate per-user Pi credentials with `ownerId\0provider` AAD, and support Pi device-code OAuth alongside API keys.
- **Better Auth OAuth mandatory everywhere, including local dev (rejected):** Adds OAuth app registration and HTTPS/callback friction to everyday local development and automated headless testing.
- **Host-shared Pi credentials or API-keys-only storage (rejected):** Host-shared keys cannot isolate per-user spend/access in multi-user deployments, and omitting device-code OAuth blocks `openai-codex` (`gpt-6.2-sol` / `gpt-6-luna`) subscriptions.

## Consequences

- `local` mode refuses to boot if bound to a non-loopback host; `oauth` mode fails closed on startup unless `BETTER_AUTH_URL`, `BETTER_AUTH_SECRET`, OAuth provider credentials, and `NT_PI_CREDENTIAL_KEY` are valid, and rejects `sourceKind: 'local'` host-path repository connections.
- Better Auth account linking supports linking both GitHub (GitHub App fine-grained user OAuth with `offline_access`) and GitLab (`api` + `write_repository`) even when personal/work email addresses differ.
- Per-user Pi credentials live in Kysely (`pi_credentials`) sealed with AES-256-GCM (`NT_PI_CREDENTIAL_KEY`, AAD = `ownerId\0provider`), supporting API keys and device-code-only Pi OAuth (forbidding browser-callback auth flows) injected into `@noveltea/engine`'s `(ownerId) => ModelRuntime` seam.
