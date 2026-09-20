import { describe, expect, it } from 'vitest'
import { deriveKitchenState } from './kitchen-state'

describe('deriveKitchenState', () => {
  it('no tickets -> none', () => {
    expect(deriveKitchenState([], null)).toBe('none')
  })

  it('any ticket queued -> cooking, even alongside a bumped one', () => {
    expect(deriveKitchenState([{ status: 'bumped', bumpedAt: new Date() }, { status: 'queued', bumpedAt: null }], null)).toBe('cooking')
  })

  it('any ticket preparing -> cooking, even alongside a bumped one (issue #166)', () => {
    expect(deriveKitchenState([{ status: 'bumped', bumpedAt: new Date() }, { status: 'preparing', bumpedAt: null }], null)).toBe('cooking')
  })

  it('all bumped, never served -> ready', () => {
    expect(deriveKitchenState([{ status: 'bumped', bumpedAt: new Date('2026-01-01T10:00:00Z') }], null)).toBe('ready')
  })

  it('all bumped, served before the last bump -> ready (a later add-on batch re-queued and bumped again since)', () => {
    const servedAt = new Date('2026-01-01T09:00:00Z')
    const bumpedAt = new Date('2026-01-01T10:00:00Z')
    expect(deriveKitchenState([{ status: 'bumped', bumpedAt }], servedAt)).toBe('ready')
  })

  it('all bumped, served at/after the last bump -> served', () => {
    const bumpedAt = new Date('2026-01-01T10:00:00Z')
    const servedAt = new Date('2026-01-01T10:00:00Z')
    expect(deriveKitchenState([{ status: 'bumped', bumpedAt }], servedAt)).toBe('served')
  })

  it('takes the LATEST bumpedAt across multiple tickets, not just any one', () => {
    const servedAt = new Date('2026-01-01T10:30:00Z')
    const tickets = [
      { status: 'bumped' as const, bumpedAt: new Date('2026-01-01T10:00:00Z') },
      { status: 'bumped' as const, bumpedAt: new Date('2026-01-01T11:00:00Z') },
    ]
    expect(deriveKitchenState(tickets, servedAt)).toBe('ready')
  })
})
