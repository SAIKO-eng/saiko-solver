/**
 * Browser stand-in for `@tauri-apps/plugin-dialog`.
 *
 * Native message boxes degrade to `alert`. File pickers have no browser
 * equivalent in this app's flows (they only feed desktop-only settings), so
 * they reject with a clear message instead of silently returning nothing.
 */

export async function message(
  payload: string | { message?: string; title?: string },
  _options?: unknown,
): Promise<void> {
  const text = typeof payload === 'string'
    ? payload
    : payload.message ?? payload.title ?? ''
  window.alert(text)
}

export async function open(_options?: unknown): Promise<never> {
  throw new Error('File dialogs are not available in the browser build.')
}

export async function save(_options?: unknown): Promise<never> {
  throw new Error('File dialogs are not available in the browser build.')
}
