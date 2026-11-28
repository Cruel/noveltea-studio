import { definePlugin } from 'nitro'
import { studioContext } from '../src/lib/studio.server'

export default definePlugin(async () => {
  await studioContext()
})
