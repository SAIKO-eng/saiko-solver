import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { resolve } from 'path'

const shim = (name: string) => resolve(__dirname, 'src/web/shims', `${name}.ts`)

/**
 * Vite config for the static web build deployed to GitHub Pages.
 *
 * Every `@tauri-apps/*` module used by `src/` is redirected to a browser shim
 * under `src/web/shims/`, and `invoke()` lands in the web command dispatcher
 * (`src/web/invoke.ts`). The desktop config is untouched, so the Tauri
 * bundles keep talking to the real Rust backend.
 *
 * `base` must match the GitHub Pages project path (`<user>.github.io/<repo>/`).
 */
export default defineConfig({
  base: '/saiko-solver/',
  plugins: [vue()],

  clearScreen: false,

  resolve: {
    alias: {
      // Must come before the bare `@` alias: `@/utils/tokenVault` also matches
      // the `@/` prefix, and the desktop stub would win otherwise.
      '@/utils/tokenVault': resolve(__dirname, 'src/web/vault.ts'),
      '@': resolve(__dirname, 'src'),
      '@tauri-apps/api/core': shim('api-core'),
      '@tauri-apps/api/event': shim('api-event'),
      '@tauri-apps/api/path': shim('api-path'),
      '@tauri-apps/api/window': shim('api-window'),
      '@tauri-apps/plugin-dialog': shim('plugin-dialog'),
      '@tauri-apps/plugin-fs': shim('plugin-fs'),
      '@tauri-apps/plugin-shell': shim('plugin-shell'),
    },
  },

  define: {
    // Build-time marker for `isWebPlatform()`; the runtime fallback also
    // detects plain browsers by the absence of Tauri's IPC bridge.
    'import.meta.env.VITE_PLATFORM': JSON.stringify('web'),
  },

  envPrefix: ['VITE_'],
})
