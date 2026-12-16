// #344: the readable PIN copy opens only for its own staff row and key, is
// off without STAFF_PIN_KEY, and a too-short key fails loudly.
import { afterEach, describe, expect, it } from 'vitest'
import { decryptPin, encryptPin } from './pin-cipher'

const KEY = 'a-test-key-that-is-at-least-32-chars-long'
const original = process.env.STAFF_PIN_KEY

describe('pin cipher', () => {
  afterEach(() => {
    // Assigning undefined to process.env would store the string "undefined".
    if (original === undefined) delete process.env.STAFF_PIN_KEY
    else process.env.STAFF_PIN_KEY = original
  })

  it('round-trips a PIN for the same staff id', () => {
    process.env.STAFF_PIN_KEY = KEY
    const stored = encryptPin('staff-a', '0427') as string
    expect(stored).toMatch(/^v1\.[\w-]+\.[\w-]+\.[\w-]+$/)
    expect(decryptPin('staff-a', stored)).toBe('0427')
  })

  it('refuses another staff id, a tampered value and an unknown format', () => {
    process.env.STAFF_PIN_KEY = KEY
    const stored = encryptPin('staff-a', '0427') as string
    expect(decryptPin('staff-b', stored)).toBeNull()
    const [v, iv, tag, data] = stored.split('.')
    const flipped = (data[0] === 'A' ? 'B' : 'A') + data.slice(1)
    expect(decryptPin('staff-a', [v, iv, tag, flipped].join('.'))).toBeNull()
    expect(decryptPin('staff-a', 'v2.x.y.z')).toBeNull()
  })

  it('is off when the key is unset', () => {
    process.env.STAFF_PIN_KEY = KEY
    const stored = encryptPin('staff-a', '0427') as string
    delete process.env.STAFF_PIN_KEY
    expect(encryptPin('staff-a', '0427')).toBeNull()
    expect(decryptPin('staff-a', stored)).toBeNull()
  })

  it('throws on a key shorter than 32 characters', () => {
    process.env.STAFF_PIN_KEY = 'too-short'
    expect(() => encryptPin('staff-a', '0427')).toThrow('STAFF_PIN_KEY')
  })
})
