/**
 * Browser stand-in for `@tauri-apps/plugin-shell`.
 *
 * External links open in a new tab with `noopener` so the opened page cannot
 * reach back into this tab's JavaScript (where the unlocked token lives).
 */

export async function open(url: string | URL, _options?: unknown): Promise<void> {
  window.open(url.toString(), '_blank', 'noopener,noreferrer')
}
