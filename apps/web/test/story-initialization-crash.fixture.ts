import { join } from 'node:path'
import { openSchemaConnection } from '../src/db/kysely-connection'
import type { StudioDb } from '../src/db/studio-db'
import { StudioStore } from '../src/db/studio-store'
import { StoryRepoManager } from '../src/lib/story-repo.server'

const [dir, repositoryId, phase] = process.argv.slice(2)
if (!dir || !phase) throw new Error('Missing crash fixture arguments')
const connection = openSchemaConnection<StudioDb>({ backend: 'sqlite', path: join(dir, 'studio.sqlite') })
const store = new StudioStore(connection.shared)
const original = store.createStory.bind(store)
store.createStory = async (...args) => {
  if (phase === 'after') await original(...args)
  process.kill(process.pid, 'SIGKILL')
  throw new Error('Unreachable')
}
try {
  await new StoryRepoManager(store, join(dir, 'data')).createStory('local-admin', {
    sourceKind: 'managed', repositoryId: repositoryId || undefined, title: 'Interrupted', storySubdir: 'interrupted',
  })
} finally { await connection.shared.close() }
