# POS refund authorization (#240)

`POST /pos/v1/bills/:id/refund` retains its request and response fields and returns 201 with a credit note. The POS guard accepts authenticated staff and retains tenant, device, session and outlet checks. Refund authorization runs in the service so the PIN approver can supply the `refunds` permission.

The approving PIN must belong to an active staff member in the bill's tenant whose role has `refunds` and who may work at the bill's outlet. Empty `outletIds` means all outlets. `isManager` alone does not authorize a refund.

- Cashier without `managerPin`: 403 `forbidden`.
- PIN belonging to staff without `refunds` or outside the outlet: 401 `invalid_credentials`, the same as an incorrect PIN. These attempts count toward the PIN attempt limit.
- Incorrect, revoked or another tenant's PIN: existing 401 `invalid_credentials`.
- Manager without PIN: existing 400 `validation_failed`; manager with valid approval: 201.

Other body validation and bill/line validation remain in force. `approvedByStaffId` and the audit event's `approverId` record the PIN approver; `createdByStaffId` and audit `actorId` record the cashier. No schema or response changes.

## Custom-amount refund (#330)

`POST /pos/v1/bills/:id/refund` also takes `amountMinor` (integer, at least 1): the money going back, tax included, instead of items. Same PIN, reason, `method` and card path (a card method refunds through Stripe, keyed by the credit note id) as an item refund. The credit note has `lines: []`; no order line, refunded quantity or kitchen ticket changes.

- `amountMinor` together with `lines`, or not a positive integer: 400 `validation_failed`.
- More than the bill total minus every earlier credit note (tax included): 400 `over_refund`.
- Tax: cumulative over every note on the bill. Tax-exclusive (IN): `(earlier + amount) * billTax / billTotal`, rounded down, minus the tax earlier notes took; `subtotalMinor = amount - taxMinor`. Tax-inclusive (AU): the GST rule item refunds use on the cumulative money, capped at the bill's tax; `subtotalMinor = amount` (includes its GST). The notes' tax never exceeds the bill's, and equals it once the whole bill is back.
- An item refund on a bill that already has a custom-amount note, or that would refund more than is left, is cut to the money left and split the same way; nothing left: 400 `nothing_to_refund`.

## Refund a late-captured card payment (#329)

`POST /pos/v1/payment-intents/:id/refund-due` `{ managerPin, reason }` refunds a payment listed in `refundsDue[]` of `GET /pos/v1/outlets/:outletId/payments`. 200 `{ id, billId, amountMinor, refunded: true }`. Same PIN rules as a bill refund (403 `forbidden`, 400 `validation_failed`, 401 `invalid_credentials` as above).

- A Stripe payment is refunded in full (what is left at Stripe; nothing when already refunded there) on the restaurant's account, idempotency key `refund-due:<id>`. Stripe refusing: 502 `refund_failed`, the payment stays owed. A simulated payment makes no provider call.
- The intent's `failureReason` becomes `late_capture_refunded`, so it leaves `refundsDue[]`; audit `payment.late_capture_refunded` (actor, approver, reason, amount). No credit note: the money was never a tender.
- Not this tenant's or the signed-in outlet's: 404 `not_found`. Not owed back: 409 `not_refund_due`. Already refunded: 200 with the same body, no second refund.

## Which payments are real money (web #594)

`livemode` is on `payments[]` and `refundsDue[]` of `GET /pos/v1/outlets/:outletId/payments` and on a bill's `tenders[]`: `true` = Stripe live, so a refund sends real money whatever mode the restaurant is in now; `false` = Stripe sandbox; `null` = not a Stripe payment.

## Cancelling a card payment open on a guest's phone (#340)

`GET /pos/v1/bills/:id/intents/active` returns `{ intent, guestPayments: [{ id, guestName, amountMinor, startedAt }] }`. `guestName` is null when the guest is paying the whole bill.

`POST /pos/v1/payment-intents/:id/cancel-guest-payment` `{ managerPin, reason }` stops one, before any money has moved. 200 with the payment intent (`cancelled`, `cancelled_by_staff`); same PIN rules as a refund; same tenant and outlet only (404). Repeating it is safe.

- 409 `already_succeeded`: the card had already gone through. It is recorded on the bill; nothing was cancelled.
- 502 `cancel_failed`: Stripe could not be reached, or is charging the card right now. Nothing changed.
