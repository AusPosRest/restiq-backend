// #344: the readable copy of a staff PIN the owner console can show. Sign-in
// still checks only pin_hash. AES-256-GCM with the staff id as AAD, so a
// ciphertext copied onto another staff row fails to open. The key lives in
// STAFF_PIN_KEY (never the database); unset = the feature is off.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'

const MIN_KEY_LENGTH = 32

// Read at call time, as adminJwtSecret() does, so tests and config changes see the current value.
function key(): Buffer | null {
  const raw = process.env.STAFF_PIN_KEY
  if (!raw) return null
  if (raw.length < MIN_KEY_LENGTH) throw new Error(`STAFF_PIN_KEY must be at least ${MIN_KEY_LENGTH} characters - see .env.example`)
  return createHash('sha256').update(raw).digest()
}

/** `v1.<iv>.<tag>.<ciphertext>` (base64url), or null when STAFF_PIN_KEY is unset. */
export function encryptPin(staffId: string, pin: string): string | null {
  const k = key()
  if (!k) return null
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', k, iv).setAAD(Buffer.from(staffId))
  const data = Buffer.concat([cipher.update(pin, 'utf8'), cipher.final()])
  return `v1.${[iv, cipher.getAuthTag(), data].map((part) => part.toString('base64url')).join('.')}`
}

/** The PIN, or null when the key is unset, the format is unknown, or it fails to authenticate (wrong key, wrong row, tampered). */
export function decryptPin(staffId: string, stored: string): string | null {
  const k = key()
  if (!k) return null
  const [version, iv, tag, data, ...rest] = stored.split('.')
  if (version !== 'v1' || !iv || !tag || data === undefined || rest.length > 0) return null
  try {
    // authTagLength pins the tag at 16 bytes, so a truncated tag is refused rather than checked weakly.
    const decipher = createDecipheriv('aes-256-gcm', k, Buffer.from(iv, 'base64url'), { authTagLength: 16 }).setAAD(Buffer.from(staffId))
    decipher.setAuthTag(Buffer.from(tag, 'base64url'))
    return Buffer.concat([decipher.update(Buffer.from(data, 'base64url')), decipher.final()]).toString('utf8')
  } catch {
    return null
  }
}
