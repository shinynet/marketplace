import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import { viteSingleFile } from 'vite-plugin-singlefile'

// One immutable file shared by staging and production: the application origin arrives at runtime.
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  publicDir: false,
  plugins: [viteSingleFile()],
  build: {
    outDir: '../../dist/embed', emptyOutDir: true,
    rollupOptions: { input: fileURLToPath(new URL('./embed.html', import.meta.url)) }
  }
})
