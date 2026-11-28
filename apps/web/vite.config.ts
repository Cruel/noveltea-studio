import { defineConfig } from 'vite'
import { tanstackStart } from '@tanstack/react-start/plugin/vite'
import { nitro } from 'nitro/vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { fileURLToPath, URL } from 'node:url'

export default defineConfig({
  envDir: '../..',
  server: { port: 3000, host: '127.0.0.1' },
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  // Pi's OAuth and provider loaders resolve variable imports relative to
  // their installed module URLs. Preserve their package layout in production.
  ssr: { external: ['@noveltea/engine'] },
  plugins: [tailwindcss(), tanstackStart(), nitro({ plugins: ['./plugins/studio.ts'],
    traceDeps: ['@noveltea/engine*', '@earendil-works/pi-ai*', '@earendil-works/pi-coding-agent*'] }), react()],
})
