import { PanelSkeleton } from './ui/panel-skeleton'
import { useEffect, useId, useRef, useState, type FormEvent, type RefObject, type ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { RoleScope, TurnBudget } from '@noveltea/engine'
import { PiCredentialsPanel } from './pi-credentials-panel'
import { Button } from './ui/button'
import { Alert, AlertDescription } from './ui/alert'
import { Badge } from './ui/badge'
import { Card, CardContent, CardHeader, CardTitle } from './ui/card'
import { Checkbox } from './ui/checkbox'
import { Field, FieldLabel, FieldDescription, FieldSet, FieldLegend } from './ui/field'
import { Input } from './ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select'
import { Tabs, TabsContent, TabsList, TabsTrigger } from './ui/tabs'
import { Dialog, DialogContent, DialogTitle } from './ui/dialog'
import { Sheet, SheetContent, SheetTitle } from './ui/sheet'
import { AppearanceSettings } from './appearance-settings'
import { getSettings, getThreadSettings, saveSettings, saveThreadSettings } from '../lib/studio.functions'
import { baseScopes, preferredThinking, validateProfiles, budgetSchema, type LocalPiModel, type ModelCatalog, type OwnerSettings, type RoleProfile, type ThreadSettings } from '../lib/settings'

const budgetFields = [
  ['maxWallTimeMs', 'Wall time (ms)'],
  ['maxModelCalls', 'Model calls'],
  ['maxTokens', 'Tokens'],
  ['maxCostUsd', 'Cost (USD)'],
] as const

const fieldGrid = 'grid gap-3 grid-cols-[repeat(auto-fit,minmax(min(180px,100%),1fr))]'

function SettingsSelect<T extends string>({ label, value, options, onChange, disabled }: {
  label: string; value: T; options: { value: T; label: string }[]; onChange: (value: T) => void; disabled: boolean
}) {
  const id = useId()
  return <Field>
    <FieldLabel htmlFor={id}>{label}</FieldLabel>
    <Select value={value} items={options} disabled={disabled} onValueChange={next => { if (next !== null) onChange(next) }}>
      <SelectTrigger id={id} className="w-full min-w-0"><SelectValue /></SelectTrigger>
      <SelectContent alignItemWithTrigger={false}>{options.map(option => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}</SelectContent>
    </Select>
  </Field>
}

function SettingsCheck({ label, checked, onChange, disabled }: {
  label: string; checked: boolean; onChange: (checked: boolean) => void; disabled: boolean
}) {
  const id = useId()
  return <Field orientation="horizontal" className="w-fit">
    <Checkbox id={id} checked={checked} onCheckedChange={onChange} disabled={disabled} />
    <FieldLabel htmlFor={id}>{label}</FieldLabel>
  </Field>
}

function BudgetFields({ budget, defaults, onChange }: { budget: TurnBudget; defaults?: TurnBudget; onChange: (value: TurnBudget) => void }) {
  const id = useId()
  return <div className={fieldGrid}>
    {budgetFields.map(([key, label]) => <Field key={key}><FieldLabel htmlFor={id + key}>{label}</FieldLabel>
      <Input id={id + key} type="number" min="0" step={key === 'maxCostUsd' ? 'any' : 1} value={budget[key] ?? ''}
        placeholder={defaults ? String(defaults[key] ?? 'Unlimited') : 'Unlimited'}
        onChange={e => {
          const next = { ...budget }
          if (e.target.value === '') delete next[key]
          else next[key] = Number(e.target.value)
          onChange(next)
        }} />
    </Field>)}
  </div>
}

function ProfileFields({ profiles, models, onChange, disabled }: { profiles: RoleProfile[]; models: LocalPiModel[]; onChange: (profiles: RoleProfile[]) => void; disabled: boolean }) {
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
  const id = useId()
  return <div className="grid gap-3 min-w-0">
    <FieldDescription>Assign each base scope to one profile. Specialized scopes inherit their base assignment unless explicitly assigned.</FieldDescription>
    {profiles.map(profile => {
      const modelKey = profile.provider + '/' + profile.modelId
      const model = models.find(m => m.provider === profile.provider && m.id === profile.modelId)
      const modelOptions = models.map(m => ({ value: m.provider + '/' + m.id, label: m.provider + '/' + m.id }))
      if (!model) modelOptions.unshift({ value: modelKey, label: modelKey + ' (unavailable)' })
      const levels = model?.thinkingLevels ?? []
      const nameId = id + profile.id
      return <Card key={profile.id} size="sm" role="group" aria-labelledby={nameId + '-title'}>
        <CardHeader><CardTitle id={nameId + '-title'}>{profile.name || 'Role profile'}</CardTitle>
          {!model && <Badge variant="outline">Model unavailable</Badge>}
        </CardHeader>
        <CardContent className="grid gap-3 min-w-0">
          <Field><FieldLabel htmlFor={nameId}>Profile name</FieldLabel><Input id={nameId} value={profile.name} required maxLength={200} onChange={e => update(profile.id, { name: e.target.value })} /></Field>
          <div className={fieldGrid}>
            <SettingsSelect label="Model" value={modelKey} options={modelOptions} disabled={disabled} onChange={value => {
              const next = models.find(m => m.provider + '/' + m.id === value)
              if (next) update(profile.id, { provider: next.provider, modelId: next.id, thinking: preferredThinking(next) })
            }} />
            <SettingsSelect label="Thinking" value={profile.thinking} disabled={disabled}
              options={[...new Set([profile.thinking, ...levels])].map(level => ({ value: level, label: level + (levels.includes(level) ? '' : ' (unavailable)') }))}
              onChange={thinking => update(profile.id, { thinking })} />
          </div>
          <div className="flex flex-wrap gap-3" role="group" aria-label="Execution scopes">
            {baseScopes.map(scope => <SettingsCheck key={scope} label={scope} checked={profile.scopes.includes(scope)} disabled={disabled} onChange={checked => {
              if (checked) assign(profile.id, scope)
              else update(profile.id, { scopes: profile.scopes.filter(s => s !== scope) })
            }} />)}
          </div>
          <SpecializedScopes profile={profile} assign={scope => assign(profile.id, scope)} remove={scope => update(profile.id, { scopes: profile.scopes.filter(s => s !== scope) })} />
          <Button className="justify-self-start" type="button" size="sm" variant="destructive" onClick={() => onChange(profiles.filter(p => p.id !== profile.id))}>Delete profile</Button>
        </CardContent>
      </Card>
    })}
    <Button className="justify-self-start" type="button" variant="outline" disabled={disabled || !models.length} onClick={addProfile}>Add Role profile</Button>
  </div>
}

function SpecializedScopes({ profile, assign, remove }: { profile: RoleProfile; assign: (scope: RoleScope) => void; remove: (scope: RoleScope) => void }) {
  const [value, setValue] = useState('')
  const id = useId()
  const valid = /^(planner|author|reviewer):[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(value.trim())
  return <div className="grid gap-2">
    <div className="flex flex-wrap gap-2">{profile.scopes.filter(s => s.includes(':')).map(scope =>
      <Button key={scope} type="button" variant="outline" size="xs" onClick={() => remove(scope)} aria-label={'Remove scope ' + scope}>{scope} ×</Button>)}</div>
    <div className="flex flex-wrap items-end gap-2">
      <Field className="flex-1 min-w-0"><FieldLabel htmlFor={id}>Specialized scope</FieldLabel><Input id={id} value={value} onChange={e => setValue(e.target.value)} placeholder="author:puzzle" /></Field>
      <Button type="button" variant="outline" size="sm" disabled={!valid} onClick={() => { assign(value.trim() as RoleScope); setValue('') }}>Assign scope</Button>
    </div>
  </div>
}

function errorText(error: unknown) { return error instanceof Error ? error.message : 'Unable to save settings.' }

export function OwnerSettingsForm({ initial, catalog, onSave, onCancel, onRefresh }: {
  initial: OwnerSettings; catalog: ModelCatalog; onSave: (settings: OwnerSettings) => Promise<unknown>; onCancel: () => void; onRefresh: () => Promise<OwnerSettings | undefined>
}) {
  const [draft, setDraft] = useState(initial)
  const hadProfiles = useRef(!!initial.profiles.length)
  useEffect(() => {
    if (!hadProfiles.current && initial.profiles.length) setDraft(d => d.profiles.length ? d : { ...d, profiles: initial.profiles })
    hadProfiles.current = !!initial.profiles.length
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
  return <form className="grid gap-4 min-w-0" onSubmit={submit}>
    <div className="flex flex-wrap items-center justify-between gap-2"><h2 className="font-medium">Role Profiles &amp; Budgets</h2><Button type="button" variant="ghost" onClick={async () => {
      setError(''); setBusy(true)
      try {
        await onRefresh()
      } catch (e) { setError(errorText(e)) }
      finally { setBusy(false) }
    }} disabled={busy}>Refresh models</Button></div>
    {catalog.message && <Alert role="status"><AlertDescription>{catalog.message}</AlertDescription></Alert>}
    {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
    <FieldSet disabled={busy} className="min-w-0"><FieldLegend>Role profiles</FieldLegend>
      <ProfileFields profiles={draft.profiles} models={catalog.models} disabled={busy} onChange={profiles => setDraft(d => ({ ...d, profiles }))} />
    </FieldSet>
    <FieldSet disabled={busy} className="min-w-0"><FieldLegend>Default Turn budgets</FieldLegend>
      <FieldDescription>Blank means unlimited. Zero stops execution at that limit.</FieldDescription>
      <BudgetFields budget={draft.budget} onChange={budget => setDraft(d => ({ ...d, budget }))} />
    </FieldSet>
    <div className="flex flex-wrap gap-2"><Button type="submit" disabled={busy}>Save settings</Button><Button type="button" variant="ghost" onClick={onCancel} disabled={busy}>Cancel</Button></div>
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
  return <form className="grid gap-4 min-w-0" onSubmit={submit}>
    {catalog.message && <Alert role="status"><AlertDescription>{catalog.message}</AlertDescription></Alert>}
    {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
    <FieldSet disabled={busy} className="min-w-0">
      <SettingsSelect label="Creative mode" value={draft.mode} disabled={busy}
        options={[{ value: 'collaborative', label: 'Collaborative' }, { value: 'autonomous', label: 'Autonomous' }]}
        onChange={mode => setDraft(d => ({ ...d, mode }))} />
      <SettingsCheck label="Override Role profiles" checked={draft.profiles !== null} disabled={busy}
        onChange={checked => setDraft(d => ({ ...d, profiles: checked ? owner.profiles.map(p => ({ ...p, scopes: [...p.scopes] })) : null }))} />
      {draft.profiles && <ProfileFields profiles={draft.profiles} models={catalog.models} disabled={busy} onChange={profiles => setDraft(d => ({ ...d, profiles }))} />}
      <h3 className="font-medium">Turn budget overrides</h3><FieldDescription>Blank inherits the owner limit shown as a placeholder.</FieldDescription>
      <BudgetFields budget={draft.budget} defaults={owner.budget} onChange={budget => setDraft(d => ({ ...d, budget }))} />
    </FieldSet>
    <div className="flex flex-wrap gap-2"><Button type="submit" disabled={busy}>Save Thread settings</Button><Button type="button" variant="outline" disabled={busy} onClick={() => { setDraft({ mode: initial.mode, profiles: null, budget: {} }); setError('') }}>Reset overrides</Button><Button type="button" variant="ghost" disabled={busy} onClick={onCancel}>Cancel</Button></div>
  </form>
}

export function SettingsOverlay({ open, threadId, onClose, authMode, trigger }: {
  open: boolean; threadId?: string; authMode?: 'local' | 'oauth'; onClose: () => void; trigger: RefObject<HTMLButtonElement | null>
}) {
  const client = useQueryClient()
  const owner = useQuery({ queryKey: ['settings'], queryFn: () => getSettings(), staleTime: 0, enabled: open })
  const thread = useQuery({ queryKey: ['thread-settings', threadId], queryFn: () => getThreadSettings({ data: threadId! }), enabled: open && !!threadId })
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
  function dismiss(next: boolean) { if (!next && !save.isPending) onClose() }
  const error = (!owner.data && owner.error) || (threadId && !thread.data && thread.error)
  const form = error ? <Alert variant="destructive"><AlertDescription>{errorText(error)}</AlertDescription><Button onClick={onClose}>Close</Button></Alert>
    : !owner.data || (threadId && !thread.data) ? <div className="grid gap-3"><PanelSkeleton label="Loading settings…" /><Button onClick={onClose}>Cancel</Button></div>
    : threadId && thread.data
      ? <ThreadSettingsForm key={threadId} initial={thread.data} owner={owner.data.settings} catalog={owner.data.catalog} onSave={save.mutateAsync} onCancel={onClose} />
      : <OwnerSettingsForm initial={owner.data.settings} catalog={owner.data.catalog} onSave={save.mutateAsync} onCancel={onClose} onRefresh={async () => (await owner.refetch({ throwOnError: true })).data?.settings} />

  if (threadId) return <Sheet open={open} onOpenChange={dismiss}>
    <SheetContent side="right" closeLabel="Close Thread settings" finalFocus={trigger} className="w-[min(30rem,95vw)] gap-3">
      <SheetTitle>Thread settings</SheetTitle>
      <div className="min-h-0 flex-1 overflow-y-auto p-1">{open && form}</div>
    </SheetContent>
  </Sheet>

  return <Dialog open={open} onOpenChange={dismiss}>
    <DialogContent finalFocus={trigger} showCloseButton={!save.isPending} className="max-h-[90dvh] overflow-y-auto sm:max-w-3xl">
      <DialogTitle>Settings</DialogTitle>
      {open && <WorkspaceSettingsTabs authMode={authMode} onCredentialsChanged={async () => { await owner.refetch() }}>{form}</WorkspaceSettingsTabs>}
    </DialogContent>
  </Dialog>
}

/** Keep the draft and credential observer alive for the lifetime of the open Dialog. */
export function WorkspaceSettingsTabs({ authMode, onCredentialsChanged, children }: {
  authMode?: 'local' | 'oauth'; onCredentialsChanged: () => Promise<unknown>; children: ReactNode
}) {
  return <Tabs defaultValue="roles" className="min-w-0 flex-col">
    <TabsList className={`grid h-auto! w-full min-w-0 shrink-0 ${authMode === 'oauth' ? 'grid-cols-3' : 'grid-cols-2'}`}>
      <TabsTrigger value="roles" className="h-auto! min-w-0 whitespace-normal">Role Profiles &amp; Budgets</TabsTrigger>
      {authMode === 'oauth' && <TabsTrigger value="credentials" className="h-auto! min-w-0 whitespace-normal">Pi Credentials</TabsTrigger>}
      <TabsTrigger value="appearance" className="h-auto! min-w-0 whitespace-normal">Appearance</TabsTrigger>
    </TabsList>
    <TabsContent value="roles" keepMounted className="min-w-0 p-1">{children}</TabsContent>
    {authMode === 'oauth' && <TabsContent value="credentials" keepMounted className="min-w-0 p-1"><PiCredentialsPanel onChanged={onCredentialsChanged} /></TabsContent>}
    <TabsContent value="appearance" className="min-w-0 p-1"><AppearanceSettings /></TabsContent>
  </Tabs>
}
