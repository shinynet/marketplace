import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { viteSingleFile } from 'vite-plugin-singlefile'

// One self-contained HTML page to publish as the Claude Artifact (no runtime CDN requests).
// Not part of the marketplace release: it is never copied into plugins/ or the release lock.
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  publicDir: false,
  plugins: [vue(), viteSingleFile()],
  define: { __VUE_OPTIONS_API__: false, __VUE_PROD_DEVTOOLS__: false },
  build: { outDir: '../../dist/efitware-today', emptyOutDir: true }
})
