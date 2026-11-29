import type { GitProvider } from './auth-config'

export type DraftReview = { number: number; url: string; headSha: string; open: boolean; draft: boolean }
export type PublicationPreview = {
  provider: GitProvider
  commitSha: string
  baseSha: string
  remoteBranch: string
  targetBranch: string
  diagnostics: { code: string; message: string; severity: string; path?: string }[]
  protection: 'checked' | 'unverified'
  protectedFindings: { decisionId: string; message: string; before: { statement: string }; after: { statement: string } | null }[]
  blockers: string[]
  linked: DraftReview | null
}
export type PublishRequest = { commitSha: string; confirmProtectedCanon: boolean }
