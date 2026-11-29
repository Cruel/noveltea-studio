const callbackErrors: Record<string, string> = {
  account_not_linked: 'This email is already in use. Sign in with your existing provider first, then link this account in Connected Git Accounts.',
  social_account_already_linked: 'This Git hosting identity is already linked to another Studio user.',
  access_denied: 'Authorization was cancelled or denied by the provider.',
  oauth_provider_not_found: 'This sign-in provider is not configured on Studio.',
  unable_to_create_user: 'Studio could not create an account using that provider.',
  state_mismatch: 'Sign-in session expired or did not match. Try signing in again.',
  invalid_code: 'Provider authorization code was rejected. Try signing in again.',
}

/** Map Better Auth callback error codes to safe, non-reflected UI copy. */
export function oauthErrorMessage(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const code = raw.toLowerCase().replace(/[^a-z0-9_]/g, '')
  if (!code) return null
  return callbackErrors[code] ?? 'Provider authorization did not complete (' + code.slice(0, 48) + '). Try again.'
}
