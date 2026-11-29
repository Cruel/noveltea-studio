import type { GitProvider } from './auth-config'

export type DraftReview = { number: number; url: string; headSha: string; open: boolean; draft: boolean }
type ProtectedDecision = { statement: string; origin: 'user' | 'agent'; authority: 'user-protected' | 'delegated' }
export type PublicationPreview = {
  provider: GitProvider
  commitSha: string
  baseSha: string
  remoteBranch: string
  targetBranch: string
  diagnostics: { code: string; message: string; severity: string; path?: string }[]
  protection: 'checked' | 'unverified'
  protectedFindings: { decisionId: string; category: string; message: string; before: ProtectedDecision; after: ProtectedDecision | null }[]
  blockers: string[]
  linked: DraftReview | null
}
export type PublishRequest = { commitSha: string; confirmProtectedCanon: boolean }
