import assert from 'node:assert/strict'
import { test } from 'node:test'
import { resolveRoleProfile } from '@noveltea/engine'
import { openCurrentTestDatabase as openMigratedDatabase } from './current-schema-fixture'
import { StudioStore } from '../src/db/studio-store'
import { resolveTurnSettings, starterProfiles, validateProfiles } from '../src/lib/settings'
import { SettingsService } from '../src/lib/settings.server'
import { withDisposablePostgres } from '../src/db/disposable-postgres'
import type { DatabaseOptions } from '../src/db/kysely-connection'
import type { ModelCatalog } from '../src/lib/settings'

const catalog: ModelCatalog = { models: [
  { provider: 'example', id: 'first', thinkingLevels: ['off', 'high'] },
  { provider: 'other', id: 'second', thinkingLevels: ['off'] },
], message: null }

test('starter profiles cover each base; specialized scopes and Thread overrides resolve independently', () => {
  const profiles = starterProfiles(catalog.models)
  assert.deepEqual(profiles.map(p => [p.name, p.scopes]), [
    ['Plan & Review', ['planner', 'reviewer']], ['Author', ['author']],
  ])
  const specialized = { id: 'special', name: 'Puzzle author', provider: 'other', modelId: 'second', thinking: 'off' as const, scopes: ['author:puzzle' as const] }
  const settings = { profiles: [...profiles, specialized], budget: { maxTokens: 100, maxModelCalls: 4 } }
  const resolved = resolveTurnSettings(settings, { profiles: null, budget: { maxTokens: 0 }, mode: 'autonomous' })
  assert.deepEqual(resolved.roleProfiles['author:puzzle'], { model: 'other/second', thinking: 'off' })
  assert.deepEqual(resolved.roleProfiles.author, { model: 'example/first', thinking: 'high' })
  assert.deepEqual(resolveRoleProfile('author:puzzle', resolved.roleProfiles), { model: 'other/second', thinking: 'off' })
  assert.deepEqual(resolveRoleProfile('author:other-skill', resolved.roleProfiles), { model: 'example/first', thinking: 'high' })
  assert.deepEqual(resolved.budget, { maxTokens: 0, maxModelCalls: 4 })
  const merged = [{ ...profiles[0]!, scopes: ['planner', 'author', 'reviewer'] as const }]
  assert.equal(resolveTurnSettings(settings, { profiles: merged.map(p => ({...p, scopes: [...p.scopes]})), budget: {}, mode: 'collaborative' }).roleProfiles['author:puzzle'], undefined)
  assert.throws(() => validateProfiles([profiles[0]!], catalog.models), /author/)
  assert.throws(() => validateProfiles([...profiles, {...specialized, scopes: ['author']}], catalog.models), /author/)
  assert.throws(() => validateProfiles([{...profiles[0]!, thinking: 'max'}, profiles[1]!], catalog.models), /thinking/i)
})

async function conformance(options: DatabaseOptions) {
  const connection = await openMigratedDatabase(options)
  try {
    const store = new StudioStore(connection.shared)
    for (const id of ['a', 'b']) await store.ensureUser({ id, email: id+'@local.invalid', name: id, role: 'author' })
    const service = new SettingsService(store, async () => catalog)
    let modelsAvailable = false
    const unauthenticated = new SettingsService(store, async () => modelsAvailable ? catalog : { models: [], message: 'Connect Pi' })
    assert.deepEqual((await unauthenticated.get('a')).settings, { profiles: [], budget: {} })
    await unauthenticated.save('a', { profiles: [], budget: { maxModelCalls: 7 } })
    modelsAvailable = true
    const first = await service.get('a')
    assert.equal(first.settings.budget.maxModelCalls, 7)
    assert.equal(first.settings.profiles.length, 2)
    const profiles = [{ ...first.settings.profiles[0]!, name: 'All roles', scopes: ['planner', 'author', 'reviewer'] as ('planner'|'author'|'reviewer')[] }]
    await service.save('a', { profiles, budget: { maxCostUsd: 0.5 } })
    assert.deepEqual((await service.get('a')).settings, { profiles, budget: { maxCostUsd: 0.5 } })
    assert.equal((await service.get('b')).settings.profiles.length, 2)
    await store.createStory('a', { id: 's', title: 'Story', sourceKind: 'managed', repoPath: '/repo', storySubdir: '' })
    await store.createThread('a', { id: 't', storyId: 's', title: 'Thread', branchName: 'studio/t', worktreePath: '/work' })
    const overrides = { profiles: first.settings.profiles, budget: { maxModelCalls: 0 }, mode: 'autonomous' as const }
    await service.saveThread('a', 't', overrides)
    assert.deepEqual(await service.getThread('a', 't'), overrides)
    const resolved = await service.resolve('a', 't')
    assert.deepEqual(resolved.budget, { maxCostUsd: 0.5, maxModelCalls: 0 })
    assert.deepEqual(resolved.roleProfiles.author, { model: 'example/first', thinking: 'high' })
    await service.save('a', { profiles, budget: { maxTokens: 42 } })
    assert.deepEqual((await service.resolve('a', 't')).budget, { maxTokens: 42, maxModelCalls: 0 })
    await service.saveThread('a', 't', { profiles: null, budget: {}, mode: 'collaborative' })
    assert.deepEqual((await service.resolve('a', 't')).budget, { maxTokens: 42 })
    modelsAvailable = false
    const offlineProfiles = [{ ...profiles[0]!, name: 'Renamed offline' }]
    await unauthenticated.save('a', { profiles: offlineProfiles, budget: {} })
    assert.deepEqual((await unauthenticated.get('a')).settings.profiles, offlineProfiles)
    await assert.rejects(unauthenticated.save('a', { profiles: [{ ...offlineProfiles[0]!, modelId: 'unknown' }], budget: {} }), /unavailable/)
    await assert.rejects(unauthenticated.resolve('a', 't'), /unavailable/)
    await service.save('a', { profiles, budget: { maxTokens: 42 } })
    await assert.rejects(service.saveThread('b', 't', overrides))
    await assert.rejects(service.save('a', { profiles: [], budget: {} }))
    assert.deepEqual((await service.get('a')).settings.profiles, profiles)
  } finally { await connection.shared.close() }
}
test('settings persist and isolate owners and Threads in SQLite', () => conformance({ backend: 'sqlite', path: ':memory:' }))
const url = process.env.NT_TEST_PG_URL ?? process.env.DATABASE_URL
test('settings persist and isolate owners and Threads in PostgreSQL', { skip: !url }, () => withDisposablePostgres(url!, conformance))
