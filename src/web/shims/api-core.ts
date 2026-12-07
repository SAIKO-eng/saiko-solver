/**
 * Browser stand-in for `@tauri-apps/api/core`.
 *
 * `invoke` routes every command name to the web command dispatcher instead of
 * the Rust backend; `Channel` keeps the auth-progress callback shape that
 * `src/api/tauri.ts` builds for `set_token` / `auto_detect_token`.
 * Vite aliases `@tauri-apps/api/core` to this module in the web build only.
 */
import type { InvokeArgs } from '@tauri-apps/api/core'
import { webInvoke } from '../invoke'

let nextChannelId = 1

export class Channel<T> {
  readonly id: number
  onmessage: ((message: T) => void) | null

  constructor(onmessage?: (message: T) => void) {
    this.id = nextChannelId++
    this.onmessage = onmessage ?? null
  }

  close(): void {
    this.onmessage = null
  }
}

export function invoke<T>(cmd: string, args?: InvokeArgs): Promise<T> {
  // Tauri's InvokeArgs also allows raw payloads (number[], ArrayBuffer) that
  // this dispatcher never receives; every web command passes a plain record.
  return webInvoke<T>(cmd, (args ?? {}) as Record<string, unknown>)
}
