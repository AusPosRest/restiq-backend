// kitchen-display/CAP-6 (issue #162): "ready to serve" derivation for the POS
// floor view, framework/DB-free by design - buildOrderView is the only
// caller, same posture as pos/bills/tax.ts's computeTax.
export type KitchenState = 'none' | 'cooking' | 'ready' | 'served'

export function deriveKitchenState(tickets: { status: 'queued' | 'preparing' | 'bumped'; bumpedAt: Date | null }[], servedAt: Date | null): KitchenState {
  if (tickets.length === 0) return 'none'
  // Not-yet-bumped covers both queued and preparing (issue #166) - either one is still cooking.
  if (tickets.some((t) => t.status !== 'bumped')) return 'cooking'

  // Every ticket is bumped here, so every bumpedAt is set (bump() always
  // stamps it) - the fallback below only guards the type, not a real case.
  const maxBumpedAt = tickets.reduce<Date | null>((max, t) => (t.bumpedAt && (!max || t.bumpedAt > max) ? t.bumpedAt : max), null)
  if (servedAt && maxBumpedAt && servedAt >= maxBumpedAt) return 'served'
  return 'ready'
}
