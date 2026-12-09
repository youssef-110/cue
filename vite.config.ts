import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { resolve } from 'node:path'
import { defineConfig } from 'vite'

// open tabs compare this id with version.json and reload when a newer build is live (src/lib/fresh.ts)
const BUILD = process.env.GITHUB_SHA ?? String(Date.now())

// base './' so the build runs from any static host path (GitHub Pages, Vercel, Netlify).
// index.html = marketing site, app.html = the product.
export default defineConfig({
  base: './',
  plugins: [
    react(),
    tailwindcss(),
    { name: 'version-json', generateBundle() { this.emitFile({ type: 'asset', fileName: 'version.json', source: JSON.stringify({ build: BUILD }) }) } },
  ],
  define: { 'import.meta.env.VITE_BUILD': JSON.stringify(BUILD) },
  // team data in development: `npx wrangler dev` (the Worker and its Durable Object) on 8787
  server: { proxy: { '/api': { target: 'http://127.0.0.1:8787', ws: true }, '/authorize': 'http://127.0.0.1:8787' } },
  build: {
    rollupOptions: {
      input: { index: resolve(__dirname, 'index.html'), app: resolve(__dirname, 'app.html') },
    },
  },
})
