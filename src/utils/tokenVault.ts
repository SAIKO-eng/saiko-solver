/**
 * Token vault for the desktop build.
 *
 * The desktop app never persists the Discord token, so "remember my token" is a
 * browser-only feature. `vite.web.config.ts` swaps this module for
 * `src/web/vault.ts`, which implements the encrypted vault with Web Crypto.
 * Keeping a desktop stub lets shared components import `@/utils/tokenVault`
 * unconditionally instead of branching on the platform at every call site.
 */

export function hasSavedToken(): boolean {
  return false
}

export function minPassphraseLength(): number {
  return 6
}

export async function saveToken(_token: string, _passphrase: string): Promise<void> {
  throw new Error('The token vault is only available in the browser build.')
}

export async function unlockVault(_passphrase: string): Promise<string | null> {
  return null
}

export function deleteSavedToken(): void {
  // Nothing is ever written to disk on desktop.
}
