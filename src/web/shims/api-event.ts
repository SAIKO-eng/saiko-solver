/**
 * Browser stand-in for `@tauri-apps/api/event`.
 *
 * The desktop app delivers backend events over Tauri's IPC bus. The web build
 * has no backend process, so "Rust-emitted" events (quest-progress, ...) and
 * frontend-emitted events (event_disconnect, ...) share one in-page bus.
 * Vite aliases `@tauri-apps/api/event` to this module in the web build only.
 */
import type { Event, EventCallback, EventName, UnlistenFn } from '@tauri-apps/api/event'

type Listener = (payload: unknown) => void

const listeners = new Map<string, Set<Listener>>()

function subscribe(event: string, listener: Listener): UnlistenFn {
  let set = listeners.get(event)
  if (!set) {
    set = new Set()
    listeners.set(event, set)
  }
  set.add(listener)
  return () => {
    listeners.get(event)?.delete(listener)
  }
}

export async function listen<T>(event: EventName, handler: EventCallback<T>): Promise<UnlistenFn> {
  return subscribe(event, payload => handler({
    event,
    id: -1,
    payload,
  } as unknown as Event<T>))
}

export async function emit<T>(event: EventName, payload?: T): Promise<void> {
  const set = listeners.get(event)
  if (!set) return
  // Copy first: a handler may unlisten itself while the event is in flight.
  for (const listener of [...set]) listener(payload)
}
