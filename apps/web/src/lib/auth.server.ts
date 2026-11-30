import { betterAuth, APIError } from 'better-auth'
import { tanstackStartCookies } from 'better-auth/tanstack-start'
import { kyselyAdapter } from '@better-auth/kysely-adapter'
import type { Kysely } from 'kysely'
import type { StudioDb } from '../db/studio-db'
import type { AuthConfig } from './auth-config'

export function createStudioAuth(db: Kysely<StudioDb>, config: Extract<AuthConfig, { mode: 'oauth' }>, permitsRemoval?: (account: { id: string; userId: string }) => boolean) {
  // The Studio schema deliberately stores dates as ISO TEXT and booleans as
  // INTEGER on both engines. The portable Kysely adapter encoding matches it.
  // Kysely migrations/typegen/parity, not Better Auth's schema migrator, own DDL.
  return betterAuth({
    appName: 'NovelTea Studio',
    database: kyselyAdapter(db, { transaction: true }),
    baseURL: config.baseURL,
    secret: config.secret,
    emailAndPassword: { enabled: false },
    rateLimit: { enabled: true, storage: 'database', modelName: 'rateLimits' },
    socialProviders: {
      ...(config.providers.github && { github: { ...config.providers.github, disableDefaultScope: true, scope: ['offline_access'] } }),
      ...(config.providers.gitlab && { gitlab: { ...config.providers.gitlab, scope: ['api', 'write_repository'] } }),
    },
    user: { modelName: 'users', additionalFields: { role: { type: 'string', required: true, defaultValue: 'author', input: false } } },
    session: { modelName: 'sessions' },
    account: {
      modelName: 'accounts', encryptOAuthTokens: true, updateAccountOnSignIn: true, storeStateStrategy: 'database',
      accountLinking: {
        enabled: true, disableImplicitLinking: true, allowDifferentEmails: true,
        trustedProviders: Object.keys(config.providers),
      },
    },
    ...(permitsRemoval && { databaseHooks: { account: { delete: { before: async account => {
      if (!permitsRemoval(account)) throw new APIError('FORBIDDEN', { message: 'Remove login methods through Studio Settings.' })
    } } } } }),
    verification: { modelName: 'verifications' },
    advanced: {
      database: { validateSchema: false },
      ...(config.ipAddress ? { ipAddress: config.ipAddress } : {}),
    },
    plugins: [tanstackStartCookies()],
  })
}

export type StudioAuth = ReturnType<typeof createStudioAuth>
