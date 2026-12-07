/**
 * Browser stand-in for `@tauri-apps/plugin-fs`.
 *
 * Static sites have no filesystem access; the commands that use it belong to
 * desktop-only settings sections, which are hidden in the web build.
 */

const UNAVAILABLE = 'Filesystem access is not available in the browser build.'

export async function writeTextFile(..._args: unknown[]): Promise<never> {
  throw new Error(UNAVAILABLE)
}

export async function mkdir(..._args: unknown[]): Promise<never> {
  throw new Error(UNAVAILABLE)
}
