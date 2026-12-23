// pos/CAP-7 bill & settle. staffId/tenantId are never accepted from the
// request body - they come from the signed-in pos session, same posture as
// every other pos DTO (AD-5).
import { Type } from 'class-transformer'
import { ArrayMinSize, IsArray, IsBoolean, IsIn, IsInt, IsOptional, IsString, IsUUID, MaxLength, Min, MinLength, ValidateIf, ValidateNested } from 'class-validator'
import type { BillStatus, GstSplitRounding, PaymentRail, TenderMethod } from '../../generated/prisma/client'

// Only the cashier-asserted methods are postable here. The electronic ones
// (card_terminal, ...) are written by src/pos/payments' confirmIntent when
// the provider confirms, never by this DTO (issue #130, ADR-001). `external`
// (issue #146) is money taken outside RESTIQ - asserted by the cashier too.
export const TENDER_METHODS = ['cash', 'upi_manual', 'external'] as const

// restiq-backend#221: a refund can go back by any tender method, including
// the electronic ones the bill may have been paid with.
export const REFUND_METHODS = ['cash', 'upi_manual', 'upi_intent', 'upi_qr', 'card_online', 'card_terminal', 'external'] as const satisfies readonly TenderMethod[]

export class TenderDto {
  @IsIn(TENDER_METHODS)
  method!: TenderMethod

  // A tender is a real payment - zero or negative isn't one.
  @IsInt() @Min(1)
  amountMinor!: number

  // FR-52: the cashier's own verification of a manual UPI payment. Stored
  // as given (default false); enforcement (400 risk_ack_required for
  // upi_manual without it) lands with epic #129 B5 once the web sends it.
  @IsOptional() @IsBoolean()
  riskAcknowledged?: boolean

  // issue #146: required for an external tender (the outside receipt / bill
  // number); ignored for every other method.
  @ValidateIf((tender: TenderDto) => tender.method === 'external')
  @IsString() @MinLength(1) @MaxLength(64)
  reference?: string

  // restiq-backend#241 (Q28): cash only - what the guest handed over; the
  // change is tenderedMinor - amountMinor. amountMinor stays what went into
  // the drawer. Checked against method/amountMinor in the service.
  @IsOptional() @IsInt() @Min(1)
  tenderedMinor?: number
}

// discountMinor/discountReason are optional, but only together - a bare
// discount with no reason (or a reason with no amount) is rejected in the
// service, not here, since class-validator has no clean "both or neither"
// decorator for two independent optional fields.
export class FinalizeBillDto {
  @IsOptional() @IsInt() @Min(1)
  discountMinor?: number

  @IsOptional() @IsString() @MinLength(1)
  discountReason?: string

  // Only required when the discount clears CAP-7's above-threshold gate
  // (platform/manager-auth, AD-15) - checked in the service, not validated
  // as required here, since whether it's needed depends on discountMinor.
  @IsOptional() @IsString() @MinLength(1)
  managerPin?: string

  // May be empty (issue #130): when the terminal already covered the whole
  // total, the cashier has nothing left to key - commitFinalize's tender-sum
  // check is what guarantees coverage, not this array's length.
  @IsArray() @ValidateNested({ each: true }) @Type(() => TenderDto)
  tenders!: TenderDto[]
}

export interface TenderView {
  id: string
  method: TenderMethod
  amountMinor: number
  // The confirmed intent this tender came from (issue #130) - null for cash
  // / upi_manual, always set for an electronic method (DB CHECK).
  paymentIntentId: string | null
  riskAcknowledged: boolean
  // The external tender's reference / bill number (issue #146); null otherwise.
  reference: string | null
  // restiq-backend#241: cash handed over and the change given back - null
  // unless the client recorded tenderedMinor on a cash tender.
  tenderedMinor: number | null
  changeMinor: number | null
  // web#594: a Stripe payment's own mode - true = refunding it sends real money, whatever mode the
  // restaurant is in now; false = Stripe sandbox; null = not a Stripe payment.
  livemode: boolean | null
  createdAt: string
}

// issue #103: the country-aware tax engine's own breakdown line shape
// (src/pos/bills/tax.ts's TaxBreakdownLine, with amountMinor converted from
// bigint to number the same way every other *Minor field on these views is).
export interface TaxBreakdownLineView {
  label: string
  ratePercent: number
  amountMinor: number
}

export interface BillView {
  id: string
  tenantId: string
  outletId: string
  orderId: string
  billNumber: number | null
  subtotalMinor: number
  taxMinor: number
  // Snapshotted from the order's lines while the bill is open, and
  // recomputed once at finalize on the discounted value when a discount is
  // given (SE-2) - immutable after that.
  taxBreakdown: TaxBreakdownLineView[]
  // The India CGST/SGST odd-paisa rule taxBreakdown was computed with
  // (restiq-backend#244), snapshotted with it; null for AU, IGST,
  // composition, and bills computed before #244's setting existed.
  gstSplitRounding: GstSplitRounding | null
  // True only for a tax-inclusive country (AU GST) - see tax.ts.
  pricesIncludeTax: boolean
  discountMinor: number | null
  discountReason: string | null
  // Convenience total the client would otherwise have to recompute itself:
  // subtotal + tax - discount. Never persisted as its own column - always
  // derived from the three that are.
  totalMinor: number
  // restiq-backend#241 (Q28): the cash round-off settled at finalize (tenders
  // sum to totalMinor + this). Null when none was taken. Not taxed.
  roundOffMinor: number | null
  status: BillStatus
  // qr-self-order/CAP-5 (issue #80): null for a guest-checkout Bill (no
  // staff creator - see Bill.createdByStaffId's schema comment).
  createdByStaffId: string | null
  createdAt: string
  finalizedByStaffId: string | null
  finalizedAt: string | null
  tenders: TenderView[]
}

// pos/CAP-9 refunds & adjustments. A refund line names an existing OrderLine
// on the bill's order and how many of its units to reverse - see
// bills.service.ts's refund() for why itemization targets OrderLine rather
// than a Bill line (Bill has none of its own).
export class RefundLineDto {
  @IsUUID()
  orderLineId!: string

  // How many units of this line to refund - at least 1, and never more than
  // that line's own quantity minus whatever earlier credit notes already
  // reversed (checked in the service, not here).
  @IsInt() @Min(1)
  quantity!: number
}

// Every refund requires PIN approval and a reason. Missing PIN is handled
// by the service so an unprivileged cashier gets 403 (#240), while a
// manager retains the existing 400 validation error.
export class RefundBillDto {
  @ValidateIf((dto: RefundBillDto) => dto.managerPin !== undefined) @IsString() @MinLength(1)
  managerPin?: string

  @IsString() @MinLength(1)
  reason!: string

  // Omitted entirely: refund every order line's full remaining
  // (not-yet-refunded) quantity - a whole-bill refund, not a separate code
  // path from a partial one.
  @IsOptional() @IsArray() @ArrayMinSize(1) @ValidateNested({ each: true }) @Type(() => RefundLineDto)
  lines?: RefundLineDto[]

  // #330: a custom (goodwill) amount instead of items - the money going back,
  // tax included. Not together with `lines` (refused in the service).
  @IsOptional() @IsInt() @Min(1)
  amountMinor?: number

  // restiq-backend#221: how the money went back to the guest. Omitted: the
  // bill's main tender (its largest; earliest on a tie) - what a refund to
  // "the original payment" means.
  @IsOptional() @IsIn(REFUND_METHODS)
  method?: TenderMethod
}

// #329: refund a late-captured card payment (RefundDueEntry) from the till - same PIN + reason as a bill refund.
// #340: also the body of cancel-guest-payment.
export class RefundDueDto {
  @ValidateIf((dto: RefundDueDto) => dto.managerPin !== undefined) @IsString() @MinLength(1)
  managerPin?: string

  @IsString() @MinLength(1)
  reason!: string
}

export interface RefundDueView {
  /** The payment intent id. */
  id: string
  billId: string
  amountMinor: number
  refunded: true
}

export interface CreditNoteLineView {
  id: string
  orderLineId: string
  quantity: number
  unitPriceMinor: number
  amountMinor: number
}

export interface CreditNoteView {
  id: string
  tenantId: string
  originalBillId: string
  reason: string
  approvedByStaffId: string
  createdByStaffId: string
  subtotalMinor: number
  taxMinor: number
  // Same never-persisted-derived-total convention as BillView.totalMinor.
  totalMinor: number
  // How the money went back; null on a note issued before this was recorded.
  method: TenderMethod | null
  createdAt: string
  lines: CreditNoteLineView[]
}

// issue #103: GET .../bills/:id/invoice - a read-only, customer-facing
// projection of a Bill (never itself persisted; built fresh from the Bill's
// own snapshot plus the order's lines and the tenant's tax registration).
// issue #125: also servable pre-finalize as a pro-forma "Bill" - see
// bill-core.ts's buildInvoiceView for what's null/empty on that path.
export interface InvoiceLineView {
  name: string
  quantity: number
  unitPriceMinor: number
  lineTotalMinor: number
  // restiq-backend#160: a combo's chosen items ("2× Garlic naan"), printed
  // under it. Their extra charges are already in this line's total. Empty
  // for a plain item.
  components: string[]
}

export interface InvoiceSellerView {
  legalEntityName: string
  phone: string
  email: string
  // "GSTIN" for an IN seller, "ABN" for AU - derived from country, not from
  // TenantTaxRegistration.registrationType, so it's still well-defined for a
  // tenant that somehow has no registration row.
  registrationLabel: 'GSTIN' | 'ABN'
  registrationNumber: string
  fssaiLicense: string | null
  outletName: string
  outletAddress: string
}

export interface InvoiceCreditNoteView {
  id: string
  amountMinor: number
  method: TenderMethod | null
  reason: string
  createdAt: string
}

export interface InvoiceView {
  // issue #125: 'open' for a still-open bill's pro-forma view, 'finalized'
  // once billed - lets the client gate legal-document behaviour (e.g.
  // printing as a final receipt) without parsing title text.
  status: BillStatus
  // The gapless bill number, formatted as-is (no leading zeros or prefix
  // invented here - a future receipt-template story owns any of that). Null
  // on the pro-forma view - an open bill has none yet.
  invoiceNumber: string | null
  // restiq-backend#213: true when the bill was rung up while the tenant was in Test mode. Clients print
  // "Test mode - not a valid tax invoice" on it.
  testMode: boolean
  // "Tax Invoice" for a GST-registered seller (both countries' GST law
  // requires the literal phrase), "Bill of Supply" for an IN composition
  // dealer, "Receipt" for an unregistered AU seller; "Bill" for an open
  // bill's pro-forma view, regardless of country (issue #125).
  title: string
  // Null on the pro-forma view - an open bill has no finalizedAt yet.
  issuedAt: string | null
  currency: string
  seller: InvoiceSellerView
  footerMessage: string | null
  lines: InvoiceLineView[]
  // IN GST invoice fields (PE-18): SAC 996331 (restaurant service) and the
  // place of supply read off the seller's GSTIN state code. Null for AU and
  // for an IN composition dealer.
  sacCode: string | null
  placeOfSupply: string | null
  // The counter token the customer was called by; null for a table order.
  tokenNumber: number | null
  subtotalMinor: number
  discountMinor: number | null
  discountReason: string | null
  taxBreakdown: TaxBreakdownLineView[]
  taxMinor: number
  totalMinor: number
  // restiq-backend#241 (Q28): the cash round-off line; amount paid is
  // totalMinor + roundOffMinor. Null when none. GST totals exclude it.
  roundOffMinor: number | null
  pricesIncludeTax: boolean
  // Empty on the pro-forma view even if a guest has partially paid shares
  // pre-finalize (issue #125) - a pro-forma bill shows no payments.
  tenders: TenderView[]
  creditNotes: InvoiceCreditNoteView[]
  notes: string[]
}

// A spooled print job for the simulated `printer` device (issue #127).
// `payload` is the InvoiceView exactly as it stood when "Send to printer"
// was pressed - the printer renders the snapshot, not a live re-read.
export interface PrintJobView {
  id: string
  billId: string
  payload: InvoiceView
  createdAt: string
  printedAt: string | null
  // restiq-backend#210 (CU-18): set only on the POST .../print response -
  // false when no active printer would ever pick this job up, so the till
  // can offer the bill on screen instead of claiming "Sent to printer".
  printerAvailable?: boolean
}

// issue #158: today's payment history at an outlet - every Tender on a
// finalized bill created today in the outlet's local calendar day.
export interface PaymentHistoryEntry {
  id: string
  billId: string
  billNumber: number | null
  orderId: string
  tableLabel: string | null
  tokenNumber: number | null
  method: TenderMethod
  amountMinor: number
  reference: string | null
  takenBy: { staffId: string; name: string } | null
  /** web#594: as TenderView.livemode. */
  livemode: boolean | null
  createdAt: string
}

export interface PaymentMethodTotal {
  method: TenderMethod
  count: number
  amountMinor: number
}

// #316: a card payment captured after its bill was settled another way - no
// tender was written, the customer is owed the money back.
export interface RefundDueEntry {
  /** The payment intent id. */
  id: string
  billId: string
  billNumber: number | null
  orderId: string
  tableLabel: string | null
  tokenNumber: number | null
  /** The intent's rail - the same names tenders use. */
  method: PaymentRail
  amountMinor: number
  /** web#594: as TenderView.livemode. */
  livemode: boolean | null
  /** succeededAt, or updatedAt when the capture landed on a cancelled/failed intent. */
  flaggedAt: string
}

export interface PaymentHistoryView {
  outletId: string
  /** The outlet's local calendar day, YYYY-MM-DD. */
  date: string
  asOf: string
  currency: string
  totalMinor: number
  count: number
  byMethod: PaymentMethodTotal[]
  payments: PaymentHistoryEntry[]
  /** Not tenders, so not in the totals above. */
  refundsDue: RefundDueEntry[]
}
