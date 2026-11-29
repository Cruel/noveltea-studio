import { defineConfig } from 'vite'
import { tanstackStart } from '@tanstack/react-start/plugin/vite'
import { nitro } from 'nitro/vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { readAuthConfig } from './src/lib/auth-config.ts'
import { loadStudioEnv } from './src/db/options.ts'
import { fileURLToPath, URL } from 'node:url'

export default defineConfig({
  envDir: '../..',
  server: { port: 3000, host: '127.0.0.1' },
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  // Pi's OAuth and provider loaders resolve variable imports relative to
  // their installed module URLs. Preserve their package layout in production.
  ssr: { external: ['@noveltea/engine', '@earendil-works/pi-ai', '@earendil-works/pi-coding-agent'] },
  plugins: [{ name: 'studio-auth-listener', configResolved(config) {
    if (config.command !== 'serve') return
    loadStudioEnv()
    const host = config.server.host
    readAuthConfig(process.env, typeof host === 'string' ? host : host === true ? '0.0.0.0' : '127.0.0.1')
  } }, tailwindcss(), tanstackStart(), nitro({ plugins: ['./plugins/studio.ts'],
    traceDeps: ['@noveltea/engine*', '@earendil-works/pi-ai*', '@earendil-works/pi-coding-agent*'] }), react()],
})
