/**
 * Browser stand-in for `@tauri-apps/api/path`.
 *
 * Only `appLocalDataDir` and `join` are imported by the frontend (simulation
 * path defaults). Game simulation is unavailable in the browser build, so the
 * returned "directory" is a harmless placeholder that never touches disk.
 */

export async function appLocalDataDir(): Promise<string> {
  return '/saiko-solver'
}

export async function join(...parts: string[]): Promise<string> {
  return parts
    .filter(part => part.length > 0)
    .join('/')
    .replace(/\/{2,}/g, '/')
}
