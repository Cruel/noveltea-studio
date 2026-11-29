export type PiCredentialInfo = { providerId: string; type: 'api_key' | 'oauth' }
export type PiProviderInfo = { id: string; apiKey: boolean; deviceCode: boolean }
export type DeviceLogin = {
  provider: string
  status: 'starting' | 'pending' | 'connected' | 'failed'
  device?: { userCode: string; verificationUri: string }
}
export type PiCredentialView = {
  providers: PiProviderInfo[]
  connected: readonly PiCredentialInfo[]
  oauth: DeviceLogin | null
}
export type PiCredentialAction =
  | { action: 'save'; provider: string; key: string }
  | { action: 'test'; provider: string }
  | { action: 'remove'; provider: string }
  | { action: 'connect'; provider: string }
  | { action: 'cancel' }
