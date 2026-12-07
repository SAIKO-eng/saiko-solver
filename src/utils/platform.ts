/**
 * Runtime platform detection for the UI.
 *
 * Tauri injects `import.meta.env.TAURI_ENV_*` at build time, but the mobile and
 * desktop bundles are produced by different builds, and the desktop bundle is
 * also opened in a plain browser during development. The user agent is the one
 * signal that is correct in every case, and it is already the pattern used by
 * `DesktopClientPicker.vue`.
 *
 * Used to hide desktop-only chrome (the frameless title bar, the CDP exit
 * dialog) that would otherwise call window APIs Android does not implement.
 */
export function isMobilePlatform(): boolean {
  if (typeof navigator === 'undefined') return false
  const ua = navigator.userAgent
  return /Android|iPhone|iPad|iPod/i.test(ua)
}

/**
 * Whether this build runs as a plain web page (GitHub Pages) instead of
 * inside a Tauri window.
 *
 * The web build stamps `VITE_PLATFORM=web` at compile time; the runtime
 * fallback keys off Tauri's IPC bridge, which also keeps a desktop bundle
 * opened in a normal browser during development on the web path (where the
 * Rust backend is unreachable anyway).
 *
 * Used to hide desktop-only chrome: the frameless title bar, the CDP exit
 * dialog, auto-detect/CDP login cards, the game simulator tab and the
 * desktop-only settings sections.
 */
export function isWebPlatform(): boolean {
  if (import.meta.env.VITE_PLATFORM === 'web') return true
  if (typeof window === 'undefined') return false
  return !('__TAURI_INTERNALS__' in window)
}

/**
 * Whether a local Discord client exists on this host.
 *
 * Automatic token extraction reads Discord's local database and CDP login
 * attaches to a running desktop process. The browser build has no client at
 * all, and Android has no desktop client to attach to — the backend reports
 * `token_auto_detection: manual_only` and `cdp_launcher: false` for both — so
 * on those platforms manual token entry is the *primary* method rather than an
 * advanced fallback, and the UI must present it that way.
 *
 * Pure and synchronous: the user agent and build stamp never change while the
 * app is running, so callers can read it once instead of computing a ref.
 */
export function hasLocalDiscordClient(): boolean {
  return !isWebPlatform() && !isMobilePlatform()
}
