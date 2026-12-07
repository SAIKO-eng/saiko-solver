/**
 * Resolve a file from `public/` against the build's base URL.
 *
 * The desktop bundle serves assets from `/`, while the GitHub Pages build
 * lives under `/saiko-solver/`. Vite stamps `import.meta.env.BASE_URL` at
 * compile time, so this is a no-op on desktop and prefixes correctly on the
 * web build.
 */
export function asset(path: string): string {
  const base = import.meta.env.BASE_URL || '/'
  return `${base.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`
}
