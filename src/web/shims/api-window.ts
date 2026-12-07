/**
 * Browser stand-in for `@tauri-apps/api/window`.
 *
 * The frameless title bar and the CDP exit dialog are desktop-only chrome and
 * are not mounted in the web build; these stubs exist so their top-level
 * `getCurrentWindow()` calls resolve if the bundle evaluates them anyway.
 * Window-control actions silently do nothing because a browser page has no
 * native window to drive.
 */
import type { UnlistenFn } from '@tauri-apps/api/event'

async function ignoreEvents(): Promise<UnlistenFn> {
  return () => undefined
}

async function noop(): Promise<void> {
  return undefined
}

export function getCurrentWindow() {
  return {
    listen: ignoreEvents,
    onResized: ignoreEvents,
    onCloseRequested: ignoreEvents,
    isMaximized: async () => false,
    minimize: noop,
    toggleMaximize: noop,
    setFocus: noop,
    startDragging: noop,
    close: noop,
  }
}
