import { Body, Controller, ForbiddenException, Get, HttpCode, Param, ParseUUIDPipe, Post, Query, Res } from '@nestjs/common'
import type { Response } from 'express'
import { AnyStaff, CurrentStaff, PosPrincipal, RequirePermission, roleHasPermission } from '../../platform'
import { DeviceSourceDto } from '../devices/devices.dtos'
import type { PaymentIntentView } from '../payments/intents.dtos'
import { BillsService } from './bills.service'
import { BillView, CreditNoteView, FinalizeBillDto, InvoiceView, PaymentHistoryView, PrintJobView, RefundBillDto, RefundDueDto, RefundDueView } from './bills.dtos'

@Controller('pos/v1')
export class PosBillsController {
  constructor(private readonly bills: BillsService) {}

  // Issue #98: 201 for a genuinely new Bill, 200 when one already existed
  // for this order (idempotent - see BillsService.createBill) - the status
  // code depends on a runtime flag, so it's set here rather than via a
  // static @HttpCode.
  @Post('orders/:orderId/bill')
  @RequirePermission('take_orders')
  async create(@CurrentStaff() staff: PosPrincipal, @Param('orderId') orderId: string, @Res({ passthrough: true }) res: Response): Promise<BillView> {
    const { view, created } = await this.bills.createBill(staff, orderId)
    res.status(created ? 201 : 200)
    return view
  }

  // issue #158: today's payments at the outlet, for the POS Payments screen.
  @Get('outlets/:outletId/payments')
  @AnyStaff() // ponytail: same reach as before the permission catalogue; narrow to a permission key if waiters shouldn't see tender totals
  listPayments(@CurrentStaff() staff: PosPrincipal, @Param('outletId', ParseUUIDPipe) outletId: string): Promise<PaymentHistoryView> {
    return this.bills.listPaymentsToday(staff, outletId)
  }

  @Get('bills/:id')
  @AnyStaff()
  getOne(@CurrentStaff() staff: PosPrincipal, @Param('id') id: string): Promise<BillView> {
    return this.bills.getBill(staff, id)
  }

  // issue #125: 200s with a pro-forma view before finalize too (bill-core.ts's buildInvoiceView) - same auth/ownership as getOne above (owner-unrestricted, unlike create).
  @Get('bills/:id/invoice')
  @AnyStaff()
  getInvoice(@CurrentStaff() staff: PosPrincipal, @Param('id') id: string): Promise<InvoiceView> {
    return this.bills.getInvoice(staff, id)
  }

  @Post('bills/:id/finalize')
  @RequirePermission('settle_bills')
  @HttpCode(200)
  finalize(@CurrentStaff() staff: PosPrincipal, @Param('id') id: string, @Body() dto: FinalizeBillDto): Promise<BillView> {
    // restiq-backend#209 (SE-29): a discount also needs the Discounts permission; a manager PIN above the threshold is a second gate on top.
    if (dto.discountMinor && !roleHasPermission(staff.role, 'discounts')) {
      throw new ForbiddenException({ code: 'forbidden', message: 'Your role cannot give discounts' })
    }
    return this.bills.finalize(staff, id, dto)
  }

  // restiq-backend#209 (SE-29), #240: enforce Refunds in the service, allowing a PIN approver to supply the permission.
  @Post('bills/:id/refund')
  @AnyStaff()
  @HttpCode(201)
  refund(@CurrentStaff() staff: PosPrincipal, @Param('id') id: string, @Body() dto: RefundBillDto): Promise<CreditNoteView> {
    return this.bills.refund(staff, id, dto)
  }

  // #329: refund a late-captured card payment (the Payments screen's refundsDue) - same gate as a bill refund.
  @Post('payment-intents/:id/refund-due')
  @AnyStaff()
  @HttpCode(200)
  refundDue(@CurrentStaff() staff: PosPrincipal, @Param('id', ParseUUIDPipe) id: string, @Body() dto: RefundDueDto): Promise<RefundDueView> {
    return this.bills.refundDue(staff, id, dto)
  }

  // #340: a manager stops a card payment left open on a guest's phone - same PIN + reason gate as refund-due.
  @Post('payment-intents/:id/cancel-guest-payment')
  @AnyStaff()
  @HttpCode(200)
  cancelGuestPayment(@CurrentStaff() staff: PosPrincipal, @Param('id', ParseUUIDPipe) id: string, @Body() dto: RefundDueDto): Promise<PaymentIntentView> {
    return this.bills.cancelGuestPayment(staff, id, dto)
  }

  // Simulated printer spool (issue #127). Same owner-unrestricted auth as
  // getInvoice - any staff member at the outlet can send a bill to print.
  @Post('bills/:id/print')
  @RequirePermission('take_orders')
  @HttpCode(201)
  print(@CurrentStaff() staff: PosPrincipal, @Param('id') id: string, @Body() dto?: DeviceSourceDto): Promise<PrintJobView> {
    // No body at all (older clients) arrives as undefined, not {}.
    return this.bills.printBill(staff, id, dto?.deviceId)
  }

  // ?deviceId= is the polling printer (issue #134): a linked printer drains only its own queue.
  @Get('outlets/:outletId/print-jobs')
  @AnyStaff()
  listPrintJobs(
    @CurrentStaff() staff: PosPrincipal,
    @Param('outletId') outletId: string,
    @Query('deviceId', new ParseUUIDPipe({ optional: true })) deviceId?: string,
  ): Promise<PrintJobView[]> {
    return this.bills.listPendingPrintJobs(staff, outletId, deviceId)
  }

  @Post('print-jobs/:id/printed')
  @AnyStaff()
  @HttpCode(200)
  markPrinted(@CurrentStaff() staff: PosPrincipal, @Param('id') id: string): Promise<PrintJobView> {
    return this.bills.markPrinted(staff, id)
  }
}
