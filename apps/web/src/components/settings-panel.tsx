import { PanelSkeleton } from './ui/panel-skeleton'
import { useEffect, useState, type FormEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { RoleScope, TurnBudget } from '@noveltea/engine'
import { PiCredentialsPanel } from './pi-credentials-panel'
import { Button } from './ui/button'
import { getSettings, getThreadSettings, saveSettings, saveThreadSettings } from '../lib/studio.functions'
import { baseScopes, preferredThinking, validateProfiles, budgetSchema, type LocalPiModel, type ModelCatalog, type OwnerSettings, type RoleProfile, type ThreadSettings } from '../lib/settings'

const budgetFields = [
  ['maxWallTimeMs', 'Wall time (ms)'],
  ['maxModelCalls', 'Model calls'],
  ['maxTokens', 'Tokens'],
  ['maxCostUsd', 'Cost (USD)'],
] as const

function BudgetFields({ budget, defaults, onChange }: { budget: TurnBudget; defaults?: TurnBudget; onChange: (value: TurnBudget) => void }) {
  return <div className="settings-grid">
    {budgetFields.map(([key, label]) => <label key={key}>{label}
      <input type="number" min="0" step={key === 'maxCostUsd' ? 'any' : 1} value={budget[key] ?? ''}
        placeholder={defaults ? String(defaults[key] ?? 'Unlimited') : 'Unlimited'}
        onChange={e => {
          const next = { ...budget }
          if (e.target.value === '') delete next[key]
          else next[key] = Number(e.target.value)
          onChange(next)
        }} />
    </label>)}
  </div>
}

function ProfileFields({ profiles, models, onChange }: { profiles: RoleProfile[]; models: LocalPiModel[]; onChange: (profiles: RoleProfile[]) => void }) {
  function update(id: string, patch: Partial<RoleProfile>) {
    onChange(profiles.map(p => p.id === id ? { ...p, ...patch } : p))
  }
  function assign(id: string, scope: RoleScope) {
    onChange(profiles.map(p => p.id === id
      ? { ...p, scopes: [...new Set([...p.scopes, scope])] }
      : { ...p, scopes: p.scopes.filter(s => s !== scope) }))
  }
  function addProfile() {
    const model = models[0]
    if (!model) return
    let name = 'New profile'
    for (let i = 2; profiles.some(p => p.name === name); i++) name = 'New profile ' + i
    onChange([...profiles, { id: crypto.randomUUID(), name, provider: model.provider, modelId: model.id, thinking: preferredThinking(model), scopes: [] }])
  }
  return <div className="role-profiles">
    <p className="muted">Assign each base scope to one profile. Specialized scopes inherit their base assignment unless explicitly assigned.</p>
    {profiles.map(profile => <fieldset key={profile.id} className="profile-fields">
      <legend>{profile.name || 'Role profile'}</legend>
      <label>Profile name<input value={profile.name} required maxLength={200} onChange={e => update(profile.id, { name: e.target.value })} /></label>
      <div className="settings-grid">
        <label>Model<select aria-label="Model" value={profile.provider + '/' + profile.modelId} onChange={e => {
          const model = models.find(m => m.provider + '/' + m.id === e.target.value)
          if (model) update(profile.id, { provider: model.provider, modelId: model.id, thinking: preferredThinking(model) })
        }}>
          {!models.some(m => m.provider === profile.provider && m.id === profile.modelId) && <option value={profile.provider + '/' + profile.modelId}>{profile.provider}/{profile.modelId} (unavailable)</option>}
          {models.map(m => <option key={m.provider + '/' + m.id} value={m.provider + '/' + m.id}>{m.provider}/{m.id}</option>)}
        </select></label>
        <label>Thinking<select aria-label="Thinking" value={profile.thinking} onChange={e => update(profile.id, { thinking: e.target.value as RoleProfile['thinking'] })}>
          {(() => {
            const levels = models.find(m => m.provider === profile.provider && m.id === profile.modelId)?.thinkingLevels ?? []
            return [...new Set([profile.thinking, ...levels])].map(level => <option key={level} value={level}>{level}{levels.includes(level) ? '' : ' (unavailable)'}</option>)
          })()}
        </select></label>
      </div>
      <div className="scope-options" aria-label="Execution scopes">
        {baseScopes.map(scope => <label key={scope}><input type="checkbox" checked={profile.scopes.includes(scope)} onChange={e => {
          if (e.target.checked) assign(profile.id, scope)
          else update(profile.id, { scopes: profile.scopes.filter(s => s !== scope) })
        }} />{scope}</label>)}
      </div>
      <SpecializedScopes profile={profile} assign={scope => assign(profile.id, scope)} remove={scope => update(profile.id, { scopes: profile.scopes.filter(s => s !== scope) })} />
      <Button type="button" size="sm" variant="destructive" onClick={() => onChange(profiles.filter(p => p.id !== profile.id))}>Delete profile</Button>
    </fieldset>)}
    <Button type="button" variant="outline" disabled={!models.length} onClick={addProfile}>Add Role profile</Button>
  </div>
}

function SpecializedScopes({ profile, assign, remove }: { profile: RoleProfile; assign: (scope: RoleScope) => void; remove: (scope: RoleScope) => void }) {
  const [value, setValue] = useState('')
  const valid = /^(planner|author|reviewer):[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(value.trim())
  return <div className="specialized-scopes">
    <div className="actions">{profile.scopes.filter(s => s.includes(':')).map(scope =>
      <Button key={scope} type="button" variant="outline" size="xs" onClick={() => remove(scope)} aria-label={'Remove scope ' + scope}>{scope} ×</Button>)}</div>
    <div className="actions">
      <label>Specialized scope<input value={value} onChange={e => setValue(e.target.value)} placeholder="author:puzzle" /></label>
      <Button type="button" variant="outline" size="sm" disabled={!valid} onClick={() => { assign(value.trim() as RoleScope); setValue('') }}>Assign scope</Button>
    </div>
  </div>
}

function errorText(error: unknown) { return error instanceof Error ? error.message : 'Unable to save settings.' }

export function OwnerSettingsForm({ initial, catalog, onSave, onCancel, onRefresh }: {
  initial: OwnerSettings; catalog: ModelCatalog; onSave: (settings: OwnerSettings) => Promise<unknown>; onCancel: () => void; onRefresh: () => Promise<OwnerSettings | undefined>
}) {
  const [draft, setDraft] = useState(initial)
  useEffect(() => {
    if (initial.profiles.length) setDraft(d => d.profiles.length ? d : { ...d, profiles: initial.profiles })
  }, [initial.profiles])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  async function submit(e: FormEvent) {
    e.preventDefault(); setError(''); setBusy(true)
    try {
      if (JSON.stringify(draft.profiles) !== JSON.stringify(initial.profiles)) validateProfiles(draft.profiles, catalog.models, initial.profiles)
      budgetSchema.parse(draft.budget)
      await onSave(draft)
    } catch (e) { setError(errorText(e)) }
    finally { setBusy(false) }
  }
  return <form className="editor settings-editor" onSubmit={submit}>
    <div className="section-heading"><h2>Settings</h2><Button type="button" variant="ghost" onClick={async () => {
      setError(''); setBusy(true)
      try {
        const latest = await onRefresh()
        if (!initial.profiles.length && latest?.profiles.length) setDraft(d => ({ ...d, profiles: latest.profiles }))
      } catch (e) { setError(errorText(e)) }
      finally { setBusy(false) }
    }} disabled={busy}>Refresh models</Button></div>
    {catalog.message && <p role="status">{catalog.message}</p>}
    {error && <p role="alert" className="error">{error}</p>}
    <fieldset disabled={busy} className="settings-section"><legend>Role profiles</legend>
      <ProfileFields profiles={draft.profiles} models={catalog.models} onChange={profiles => setDraft(d => ({ ...d, profiles }))} />
    </fieldset>
    <fieldset disabled={busy} className="settings-section"><legend>Default Turn budgets</legend>
      <p className="muted">Blank means unlimited. Zero stops execution at that limit.</p>
      <BudgetFields budget={draft.budget} onChange={budget => setDraft(d => ({ ...d, budget }))} />
    </fieldset>
    <div className="actions"><Button type="submit" disabled={busy}>Save settings</Button><Button type="button" variant="ghost" onClick={onCancel} disabled={busy}>Cancel</Button></div>
  </form>
}

export function ThreadSettingsForm({ initial, owner, catalog, onSave, onCancel }: {
  initial: ThreadSettings; owner: OwnerSettings; catalog: ModelCatalog; onSave: (settings: ThreadSettings) => Promise<unknown>; onCancel: () => void
}) {
  const [draft, setDraft] = useState(initial)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  async function submit(e: FormEvent) {
    e.preventDefault(); setError(''); setBusy(true)
    try {
      if (draft.profiles) validateProfiles(draft.profiles, catalog.models, initial.profiles ?? [])
      budgetSchema.parse(draft.budget)
      await onSave(draft)
    } catch (e) { setError(errorText(e)) }
    finally { setBusy(false) }
  }
  return <form className="editor settings-editor" onSubmit={submit}>
    <h2>Thread settings</h2>
    {catalog.message && <p role="status">{catalog.message}</p>}
    {error && <p role="alert" className="error">{error}</p>}
    <fieldset disabled={busy} className="settings-section">
      <label>Creative mode<select aria-label="Creative mode" value={draft.mode} onChange={e => setDraft(d => ({ ...d, mode: e.target.value as ThreadSettings['mode'] }))}>
        <option value="collaborative">Collaborative</option><option value="autonomous">Autonomous</option>
      </select></label>
      <label className="inline-check"><input type="checkbox" checked={draft.profiles !== null} onChange={e => setDraft(d => ({ ...d, profiles: e.target.checked ? owner.profiles.map(p => ({ ...p, scopes: [...p.scopes] })) : null }))} />Override Role profiles</label>
      {draft.profiles && <ProfileFields profiles={draft.profiles} models={catalog.models} onChange={profiles => setDraft(d => ({ ...d, profiles }))} />}
      <h3>Turn budget overrides</h3><p className="muted">Blank inherits the owner limit shown as a placeholder.</p>
      <BudgetFields budget={draft.budget} defaults={owner.budget} onChange={budget => setDraft(d => ({ ...d, budget }))} />
    </fieldset>
    <div className="actions"><Button type="submit" disabled={busy}>Save Thread settings</Button><Button type="button" variant="ghost" disabled={busy} onClick={onCancel}>Cancel</Button></div>
  </form>
}

export function SettingsPanel({ threadId, onClose, authMode }: { threadId?: string; authMode?: 'local' | 'oauth'; onClose: () => void }) {
  const client = useQueryClient()
  const owner = useQuery({ queryKey: ['settings'], queryFn: () => getSettings(), staleTime: 0 })
  const thread = useQuery({ queryKey: ['thread-settings', threadId], queryFn: () => getThreadSettings({ data: threadId! }), enabled: !!threadId })
  const save = useMutation({
    mutationFn: async (value: OwnerSettings | ThreadSettings) => {
      if (threadId) await saveThreadSettings({ data: { id: threadId, settings: value as ThreadSettings } })
      else await saveSettings({ data: value as OwnerSettings })
    },
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: threadId ? ['thread-settings', threadId] : ['settings'] })
      if (threadId) {
        await client.invalidateQueries({ queryKey: ['workspace'] })
        await client.invalidateQueries({ queryKey: ['thread', threadId] })
      }
      onClose()
    },
  })
  if (owner.error || thread.error) return <div className="editor"><p role="alert">{errorText(owner.error ?? thread.error)}</p><Button onClick={onClose}>Close</Button></div>
  if (!owner.data || (threadId && !thread.data)) return <div className="editor"><PanelSkeleton label="Loading settings…" /><Button onClick={onClose}>Cancel</Button></div>
  return threadId && thread.data
    ? <ThreadSettingsForm key={threadId} initial={thread.data} owner={owner.data.settings} catalog={owner.data.catalog} onSave={save.mutateAsync} onCancel={onClose} />
    : <div className="flex flex-col items-center">{authMode === 'oauth' && <div className="w-full max-w-[760px] px-3 pt-3"><PiCredentialsPanel onChanged={async () => { await owner.refetch() }} /></div>}<OwnerSettingsForm initial={owner.data.settings} catalog={owner.data.catalog} onSave={save.mutateAsync} onCancel={onClose} onRefresh={async () => (await owner.refetch({ throwOnError: true })).data?.settings} /></div>
}
