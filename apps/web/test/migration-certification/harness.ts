import assert from 'node:assert/strict'

export const stages = ['preflight', 'backup', 'stage', 'migrate', 'activate', 'verify'] as const
export type Stage = typeof stages[number]
export interface CertificationScenario<Manifest, Backup> {
  capture(): Promise<Manifest>
  backup(): Promise<Backup>
  restore(backup: Backup): Promise<void>
  discard(backup: Backup): Promise<void>
  preflight(): Promise<void>
  stage(): Promise<void>
  migrate(): Promise<void>
  activate(): Promise<void>
  verify(before: Manifest, after: Manifest): Promise<void>
}

/**
 * Offline disposable-state rehearsal only. Every adapter must quiesce writers
 * before capture/backup; stages must close handles before returning or throwing.
 * The converter owns staging and activation, not the SQL migration registry.
 */
export async function certify<Manifest, Backup>(
  scenario: CertificationScenario<Manifest, Backup>,
  fault?: { stage: Stage; when: 'before' | 'after' },
) {
  const before = await scenario.capture()
  let backup: { value: Backup } | undefined
  const injected = new Error('Injected certification failure')
  const step = async (stage: Stage, action: () => Promise<void>) => {
    if (fault?.stage === stage && fault.when === 'before') throw injected
    await action()
    if (fault?.stage === stage && fault.when === 'after') throw injected
  }
  try {
    await step('preflight', () => scenario.preflight())
    await step('backup', async () => { backup = { value: await scenario.backup() } })
    await step('stage', () => scenario.stage())
    await step('migrate', () => scenario.migrate())
    await step('activate', () => scenario.activate())
    await step('verify', async () => scenario.verify(before, await scenario.capture()))
  } catch (error) {
    // Even an unexpected error must restore before it is reported.
    if (backup) {
      await scenario.restore(backup.value)
      assert.deepEqual(await scenario.capture(), before, 'coordinated restoration changed preserved state')
      await scenario.discard(backup.value)
    } else {
      assert.deepEqual(await scenario.capture(), before, 'pre-backup failure changed preserved state')
    }
    if (error !== injected) throw error
    // Retry the same scenario without fault injection, from verified original state.
    return certify(scenario)
  }
  if (backup) await scenario.discard(backup.value)
  assert.equal(fault, undefined, 'requested failure was not exercised')
}
