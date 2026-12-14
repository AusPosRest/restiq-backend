import { Controller, Get, Header, Query } from '@nestjs/common'
import { AdminPrincipal, CurrentOwner } from '../../platform'
import type { GstBasView, MenuEngineeringView, OperationsView, Priced, SalesSummaryView, ZReportView } from './analytics'
import { ReportAnalyticsService } from './analytics.service'
import { ExportDestinationView, ListPaymentsQueryDto, PaymentsFilterDto, PaymentsListResult, ReportCatalogueEntry, ReportRangeDto } from './reports.dtos'
import { ReportsService } from './reports.service'

@Controller('admin/v1/reports')
export class AdminReportsController {
  constructor(
    private readonly reports: ReportsService,
    private readonly analytics: ReportAnalyticsService,
  ) {}

  // Issue #152: JSON for each report's detail page, CSV for its Export button.
  @Get('sales-summary')
  salesSummary(@CurrentOwner() owner: AdminPrincipal, @Query() query: ReportRangeDto): Promise<Priced<SalesSummaryView>> {
    return this.analytics.salesSummary(owner, query)
  }

  @Get('sales-summary/export')
  @Header('Content-Type', 'text/csv')
  @Header('Content-Disposition', 'attachment; filename="sales-summary.csv"')
  exportSalesSummary(@CurrentOwner() owner: AdminPrincipal, @Query() query: ReportRangeDto): Promise<string> {
    return this.analytics.exportCsv(owner, 'sales-summary', query)
  }

  @Get('gst-bas')
  gstBas(@CurrentOwner() owner: AdminPrincipal, @Query() query: ReportRangeDto): Promise<Priced<GstBasView>> {
    return this.analytics.gstBas(owner, query)
  }

  @Get('gst-bas/export')
  @Header('Content-Type', 'text/csv')
  @Header('Content-Disposition', 'attachment; filename="gst-bas.csv"')
  exportGstBas(@CurrentOwner() owner: AdminPrincipal, @Query() query: ReportRangeDto): Promise<string> {
    return this.analytics.exportCsv(owner, 'gst-bas', query)
  }

  @Get('z-report')
  zReport(@CurrentOwner() owner: AdminPrincipal, @Query() query: ReportRangeDto): Promise<Priced<ZReportView>> {
    return this.analytics.zReport(owner, query)
  }

  @Get('z-report/export')
  @Header('Content-Type', 'text/csv')
  @Header('Content-Disposition', 'attachment; filename="z-report.csv"')
  exportZReport(@CurrentOwner() owner: AdminPrincipal, @Query() query: ReportRangeDto): Promise<string> {
    return this.analytics.exportCsv(owner, 'z-report', query)
  }

  @Get('menu-engineering')
  menuEngineering(@CurrentOwner() owner: AdminPrincipal, @Query() query: ReportRangeDto): Promise<Priced<MenuEngineeringView>> {
    return this.analytics.menuEngineering(owner, query)
  }

  @Get('menu-engineering/export')
  @Header('Content-Type', 'text/csv')
  @Header('Content-Disposition', 'attachment; filename="menu-engineering.csv"')
  exportMenuEngineering(@CurrentOwner() owner: AdminPrincipal, @Query() query: ReportRangeDto): Promise<string> {
    return this.analytics.exportCsv(owner, 'menu-engineering', query)
  }

  @Get('operations-summary')
  operations(@CurrentOwner() owner: AdminPrincipal, @Query() query: ReportRangeDto): Promise<Priced<OperationsView>> {
    return this.analytics.operations(owner, query)
  }

  @Get('operations-summary/export')
  @Header('Content-Type', 'text/csv')
  @Header('Content-Disposition', 'attachment; filename="operations-summary.csv"')
  exportOperations(@CurrentOwner() owner: AdminPrincipal, @Query() query: ReportRangeDto): Promise<string> {
    return this.analytics.exportCsv(owner, 'operations-summary', query)
  }

  @Get()
  catalogue(): ReportCatalogueEntry[] {
    return this.reports.catalogue()
  }

  @Get('export-destinations')
  exportDestinations(): ExportDestinationView[] {
    return this.reports.exportDestinations()
  }

  @Get('payments')
  listPayments(@CurrentOwner() owner: AdminPrincipal, @Query() query: ListPaymentsQueryDto): Promise<PaymentsListResult> {
    return this.reports.listPayments(owner, query)
  }

  @Get('payments/export')
  @Header('Content-Type', 'text/csv')
  @Header('Content-Disposition', 'attachment; filename="payments.csv"')
  exportPayments(@CurrentOwner() owner: AdminPrincipal, @Query() query: PaymentsFilterDto): Promise<string> {
    return this.reports.exportPaymentsCsv(owner, query)
  }

  @Get('menu-catalogue/export')
  @Header('Content-Type', 'text/csv')
  @Header('Content-Disposition', 'attachment; filename="menu-catalogue.csv"')
  exportMenuCatalogue(@CurrentOwner() owner: AdminPrincipal, @Query('format') format: string): Promise<string> {
    return this.reports.exportMenuCatalogueCsv(owner, format)
  }

  @Get('staff-roster/export')
  @Header('Content-Type', 'text/csv')
  @Header('Content-Disposition', 'attachment; filename="staff-roster.csv"')
  exportStaffRoster(@CurrentOwner() owner: AdminPrincipal, @Query('format') format: string): Promise<string> {
    return this.reports.exportStaffRosterCsv(owner, format)
  }
}
