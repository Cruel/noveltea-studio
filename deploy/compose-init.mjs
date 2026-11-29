// Run with node --import tsx from the repository root inside the trusted image.
import { createHash, randomBytes } from 'node:crypto'
import { cp, writeFile, lstat, readFile, chmod, readdir, rm } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { initializeSchema } from '../apps/web/src/db/compose-init.ts'
import { resolveInstalledSkills } from '../packages/engine/dist/index.js'

const verifyOnly = process.argv.includes('--verify-only')
const runtime = '/run/noveltea'
const destination = '/opt/noveltea-skills'
const tokenPath = join(runtime, 'token')
const source = await resolveInstalledSkills({ skillsDir: '/source-skills' })
async function fingerprint(inventory) {
  const hash = createHash('sha256')
  for (const skill of inventory.list()) {
    for (const file of skill.files) {
      hash.update(relative(inventory.skillsRoot, file) + '\0')
      hash.update(createHash('sha256').update(await readFile(file)).digest())
    }
  }
  return hash.digest('hex')
}
if (verifyOnly) {
  // A controller holds the lifecycle lock. Repeated compose up is harmless
  // only if the current database and skills already match the desired state.
  const installed = await resolveInstalledSkills({ skillsDir: destination })
  if (await fingerprint(installed) !== await fingerprint(source))
    throw new Error('Installed skills changed; stop the stack before running init.')
  await initializeSchema('verify')
} else {
  await initializeSchema('migrate')
  await chmod(runtime, 0o700)
  try { await writeFile(tokenPath, randomBytes(48).toString('hex'), { flag: 'wx', mode: 0o600 }) }
  catch (error) { if (error.code !== 'EEXIST') throw error }
  // All services are stopped, so replacement cannot race an active reader.
  for (const entry of await readdir(destination)) await rm(join(destination, entry), { recursive: true, force: true })
  for (const skill of source.list()) {
    await cp(skill.rootDir, join(destination, skill.name), { recursive: true, dereference: true,
      filter: path => !path.split('/').some(part => part.startsWith('.')) })
  }
  await resolveInstalledSkills({ skillsDir: destination })
}
const info = await lstat(tokenPath)
if (!info.isFile() || (info.mode & 0o077) || (await readFile(tokenPath, 'utf8')).trim().length < 48)
  throw new Error('Invalid existing sandbox token.')
console.log(verifyOnly ? 'Active Studio schema and skills already current.' : 'Studio schema, checkpoint store and sandbox resources ready.')
