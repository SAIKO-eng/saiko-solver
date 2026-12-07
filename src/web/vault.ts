/**
 * Encrypted token vault for the browser build.
 *
 * The Discord token never leaves the page: when the user chooses to remember
 * it, the token is encrypted with a passphrase-derived key (PBKDF2-SHA256 →
 * AES-GCM-256) and only the ciphertext is written to localStorage. Without a
 * passphrase the token stays in memory for the current page load only.
 *
 * Security properties:
 * - A fresh random 16-byte salt and 12-byte IV per save.
 * - 310,000 PBKDF2 iterations (OWASP-class work factor for SHA-256).
 * - The passphrase itself is never stored; a wrong passphrase simply fails
 *   to decrypt.
 * - Unlock output is returned to the caller and held in memory only.
 */

const VAULT_STORAGE_KEY = 'saiko.web.vault'
const KDF_ITERATIONS = 310_000
const MIN_PASSPHRASE_LENGTH = 6
const VAULT_VERSION = 1

interface StoredVault {
  v: number
  iterations: number
  /** base64 salt (16 bytes) */
  salt: string
  /** base64 IV (12 bytes) */
  iv: string
  /** base64 AES-GCM ciphertext of the UTF-8 token */
  data: string
}

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

function fromBase64(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

async function deriveKey(
  passphrase: string,
  salt: Uint8Array<ArrayBuffer>,
  iterations: number,
  usages: KeyUsage[],
): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey'],
  )
  return await crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    usages,
  )
}

function readStoredVault(): StoredVault | null {
  try {
    const raw = localStorage.getItem(VAULT_STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as StoredVault
    if (
      parsed.v !== VAULT_VERSION
      || typeof parsed.salt !== 'string'
      || typeof parsed.iv !== 'string'
      || typeof parsed.data !== 'string'
    ) {
      return null
    }
    return parsed
  } catch {
    return null
  }
}

/** Whether an encrypted token is stored on this device. */
export function hasSavedToken(): boolean {
  return readStoredVault() !== null
}

/** Minimum accepted passphrase length (mirrored by the login form). */
export function minPassphraseLength(): number {
  return MIN_PASSPHRASE_LENGTH
}

/**
 * Encrypt and persist the token. Throws if the passphrase is too short or
 * Web Crypto / storage is unavailable.
 */
export async function saveToken(token: string, passphrase: string): Promise<void> {
  if (passphrase.length < MIN_PASSPHRASE_LENGTH) {
    throw new Error(`Passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters.`)
  }
  if (typeof crypto === 'undefined' || !crypto.subtle) {
    throw new Error('This browser does not provide Web Crypto; the token cannot be saved.')
  }

  const salt = crypto.getRandomValues(new Uint8Array(16))
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const key = await deriveKey(passphrase, salt, KDF_ITERATIONS, ['encrypt'])
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    new TextEncoder().encode(token),
  )

  const stored: StoredVault = {
    v: VAULT_VERSION,
    iterations: KDF_ITERATIONS,
    salt: toBase64(salt),
    iv: toBase64(iv),
    data: toBase64(new Uint8Array(ciphertext)),
  }
  localStorage.setItem(VAULT_STORAGE_KEY, JSON.stringify(stored))
}

/**
 * Decrypt the stored token. Returns `null` when there is no vault, the
 * passphrase is wrong, or the payload is corrupt — the UI reports all three
 * as "wrong passphrase" so no oracle is exposed.
 */
export async function unlockVault(passphrase: string): Promise<string | null> {
  const stored = readStoredVault()
  if (!stored) return null
  if (passphrase.length === 0) return null

  try {
    const salt = fromBase64(stored.salt)
    const iv = fromBase64(stored.iv)
    const ciphertext = fromBase64(stored.data)
    const key = await deriveKey(passphrase, salt, stored.iterations, ['decrypt'])
    const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext)
    const token = new TextDecoder().decode(plaintext)
    return token.length > 0 ? token : null
  } catch {
    return null
  }
}

/** Remove the saved token from this device. */
export function deleteSavedToken(): void {
  try {
    localStorage.removeItem(VAULT_STORAGE_KEY)
  } catch {
    // Storage may be unavailable; nothing to remove then.
  }
}
