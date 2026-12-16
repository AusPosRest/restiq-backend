// Offline sync, read side (restiq-backend#185, docs/SYNC-DESIGN.md §4, §6).
// Bootstrap and pull both hand the hub till plain table rows (column names as
// in the database) for the cloud-owned tables, so the hub can load them into
// its own copy of the schema with one generic path, and pull is just "the
// rows that changed since the cursor".
import { BadRequestException, GoneException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit } from '@nestjs/common'
import type { Prisma } from '../../generated/prisma/client'
import { heartbeatData, type HeartbeatDto } from '../../ops'
import { DevicePrincipal, permissionsFor, RegionRegistryService } from '../../platform'
import { setTenantContext } from '../tenant-context'

type Tx = Prisma.TransactionClient
type Row = Record<string, unknown>

/** The tables the cloud owns (same list as the sync_record_change trigger), parents first. */
export const CLOUD_TABLES = [
  // restiq-backend#292: the hub's own tenant row and brands, so its guards,
  // tax and receipts read the same tenant the cloud does.
  'tenants',
  'brands',
  'outlets',
  'menu_categories',
  'menu_items',
  'item_variants',
  'item_prices',
  'modifier_groups',
  'modifiers',
  'item_modifier_groups',
  'combos',
  'combo_slots',
  'combo_slot_options',
  'item_outlet_overrides',
  'floors',
  'dining_tables',
  'stations',
  'roles',
  'staff_users',
  'tenant_tax_registrations',
  'printers',
] as const
type CloudTable = (typeof CLOUD_TABLES)[number]

// Tables whose rows belong to one outlet (outlet_id, null = every outlet).
const OUTLET_SCOPED: ReadonlySet<CloudTable> = new Set(['item_prices', 'item_outlet_overrides', 'floors', 'stations', 'printers'])

/**
 * restiq-backend#301 (B6): the outlet's sales still in progress, parents first.
 * Hub-owned (the hub writes them), so never in CLOUD_TABLES or the change feed;
 * sent only by bootstrap?include=open_sales, for a hub's re-bootstrap.
 */
export const OPEN_SALES_TABLES = [
  'orders',
  'order_lines',
  'order_line_modifiers',
  'bills',
  'tenders',
  'tickets',
  'ticket_lines',
  'shifts',
  'cash_movements',
  'token_number_counters',
] as const
type OpenSalesTable = (typeof OPEN_SALES_TABLES)[number]

// $1 = tenant, $2 = outlet, as scopeSql. Orders not closed (combo children
// share the parent's order_id) plus any order with a queued ticket (paid but
// still cooking - the hub's kitchen needs its lines), open bills, queued
// tickets, the open shift.
const QUEUED_TICKETS = `SELECT id FROM tickets WHERE tenant_id = $1::uuid AND outlet_id = $2::uuid AND status = 'queued'`
const OPEN_ORDERS = `SELECT id FROM orders WHERE tenant_id = $1::uuid AND outlet_id = $2::uuid AND (status <> 'closed' OR id IN (SELECT order_id FROM tickets WHERE id IN (${QUEUED_TICKETS})))`
const OPEN_BILLS = `SELECT id FROM bills WHERE tenant_id = $1::uuid AND outlet_id = $2::uuid AND status = 'open'`
const OPEN_SHIFTS = `SELECT id FROM shifts WHERE tenant_id = $1::uuid AND outlet_id = $2::uuid AND closed_at IS NULL`
const OPEN_SALES_SCOPE: Record<OpenSalesTable, string> = {
  orders: `t.id IN (${OPEN_ORDERS})`,
  order_lines: `t.order_id IN (${OPEN_ORDERS})`,
  order_line_modifiers: `t.order_line_id IN (SELECT id FROM order_lines WHERE order_id IN (${OPEN_ORDERS}))`,
  bills: `t.id IN (${OPEN_BILLS})`,
  tenders: `t.bill_id IN (${OPEN_BILLS})`,
  tickets: `t.id IN (${QUEUED_TICKETS})`,
  ticket_lines: `t.ticket_id IN (${QUEUED_TICKETS})`,
  shifts: `t.id IN (${OPEN_SHIFTS})`,
  cash_movements: `t.shift_id IN (${OPEN_SHIFTS})`,
  // ponytail: one counter row per outlet, no date - the outlet's row is "today's".
  token_number_counters: `t.tenant_id = $1::uuid AND t.outlet_id = $2::uuid`,
}

// How often the hub should sync when online.
const SYNC_INTERVAL_SECONDS = 30
// ponytail: a change becomes visible to pull only once it is this old, so a
// slower transaction that took a lower id but committed later is not skipped
// past. Holds while no admin write transaction runs longer than this; switch
// to a commit-ordered feed (logical replication) if that ever stops holding.
const SETTLE_SECONDS = 30
const PULL_LIMIT_DEFAULT = 500
const PULL_LIMIT_MAX = 1000
// restiq-backend#292 (SYNC-DESIGN §6): sync_changes keeps 30 days; a hub
// further behind than that gets cursor_expired and bootstraps again.
const RETAIN_DAYS = 30
const PRUNE_EVERY_MS = 24 * 3600 * 1000

export interface SyncPolicy {
  maxOfflineHours: number
  syncIntervalSeconds: number
}

export interface SyncChangeView {
  entity: string
  id: string
  action: 'upsert' | 'delete'
  version: number
  data?: Row
}

// #344: the encrypted staff PIN never leaves the cloud database. Removed from every
// row bootstrap and pull send (a no-op for tables without the column); the hub's
// import fills keys the payload lacks with null.
const HUB_ROW = `to_jsonb(t) - 'pin_encrypted'`

function isCloudTable(name: string): name is CloudTable {
  return (CLOUD_TABLES as readonly string[]).includes(name)
}

// Table names below only ever come from CLOUD_TABLES, never from a request.
// $1 = tenant, $2 = outlet. The explicit tenant filter sits on top of RLS, as
// everywhere else in this codebase.
function scopeSql(table: CloudTable): string {
  if (table === 'tenants') return 't.id = $1::uuid AND $2::uuid IS NOT NULL'
  const tenant = 't.tenant_id = $1::uuid'
  if (table === 'outlets') return `${tenant} AND t.id = $2::uuid`
  if (table === 'dining_tables') return `${tenant} AND t.floor_id IN (SELECT id FROM floors WHERE outlet_id = $2::uuid)`
  if (OUTLET_SCOPED.has(table)) return `${tenant} AND (t.outlet_id IS NULL OR t.outlet_id = $2::uuid)`
  // Tenant-wide row. $2 is still named so Postgres can type every parameter.
  return `${tenant} AND $2::uuid IS NOT NULL`
}

@Injectable()
export class SyncService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SyncService.name)
  private timer?: ReturnType<typeof setInterval>

  constructor(private readonly registry: RegionRegistryService) {}

  // Same timer shape as SyncHealthService's sweep. A hub runs this backend
  // against its own local database (RESTIQ_HUB=1), whose feed is not pruned.
  onModuleInit(): void {
    if (process.env.NODE_ENV === 'test' || process.env.RESTIQ_HUB === '1') return
    const run = () => {
      void this.prune().catch((error: unknown) => this.logger.error('sync_changes prune failed', error instanceof Error ? error.message : error))
    }
    run()
    this.timer = setInterval(run, PRUNE_EVERY_MS)
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer)
  }

  /** Deletes changes older than RETAIN_DAYS, tenant by tenant (sync_changes has tenant RLS only). */
  async prune(): Promise<void> {
    const plane = this.plane()
    const tenants = await plane.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.operator_context', 'operator', true)`
      return tx.tenant.findMany({ select: { id: true } })
    })
    for (const { id } of tenants) {
      await plane.$transaction(async (tx) => {
        await setTenantContext(tx, id)
        // ponytail: each tenant's newest change is always kept, so a quiet
        // tenant's caught-up hub (cursor = that row) never reads as expired.
        await tx.$executeRaw`
          DELETE FROM sync_changes WHERE tenant_id = ${id}::uuid
            AND changed_at < now() - make_interval(days => ${RETAIN_DAYS})
            AND id < (SELECT max(id) FROM sync_changes WHERE tenant_id = ${id}::uuid)`
      })
    }
  }

  private plane() {
    return this.registry.planeFor(this.registry.homeRegion())
  }

  private async policy(tx: Tx, tenantId: string): Promise<SyncPolicy> {
    const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { maxOfflineHours: true } })
    return { maxOfflineHours: tenant.maxOfflineHours, syncIntervalSeconds: SYNC_INTERVAL_SECONDS }
  }

  private async settledCursor(tx: Tx, tenantId: string): Promise<bigint> {
    const [{ max }] = await tx.$queryRaw<[{ max: bigint | null }]>`
      SELECT max(id) AS max FROM sync_changes WHERE tenant_id = ${tenantId}::uuid AND changed_at < now() - make_interval(secs => ${SETTLE_SECONDS})`
    return max ?? 0n
  }

  private async markSynced(tx: Tx, deviceId: string): Promise<void> {
    await tx.device.update({ where: { id: deviceId }, data: { lastSyncAt: new Date() } })
  }

  private async rows(tx: Tx, device: DevicePrincipal, table: string, where: string): Promise<Row[]> {
    const [{ rows }] = await tx.$queryRawUnsafe<[{ rows: Row[] }]>(
      `SELECT coalesce(jsonb_agg(${HUB_ROW}), '[]'::jsonb) AS rows FROM "${table}" t WHERE ${where}`,
      device.tenantId,
      device.outletId,
    )
    return rows
  }

  async bootstrap(
    device: DevicePrincipal,
    includeOpenSales = false,
  ): Promise<{
    cursor: string
    outletId: string
    policy: SyncPolicy
    permissions: Record<string, readonly string[]>
    data: Record<string, Row[]>
    openSales?: Record<string, Row[]>
  }> {
    return this.plane().$transaction(
      async (tx) => {
        await setTenantContext(tx, device.tenantId)
        // Cursor first: anything changing while the rows are read lands after
        // it and is sent again by the next pull - an upsert, so harmless.
        const cursor = await this.settledCursor(tx, device.tenantId)
        const data: Record<string, Row[]> = {}
        for (const table of CLOUD_TABLES) data[table] = await this.rows(tx, device, table, scopeSql(table))
        // Roles carry no permission column - the catalogue lives in code (#169).
        const permissions = Object.fromEntries((data.roles ?? []).map((r) => [String(r.name), permissionsFor(String(r.name))]))
        const policy = await this.policy(tx, device.tenantId)
        await this.markSynced(tx, device.deviceId)
        const result = { cursor: cursor.toString(), outletId: device.outletId, policy, permissions, data }
        if (!includeOpenSales) return result
        const openSales: Record<string, Row[]> = {}
        for (const table of OPEN_SALES_TABLES) openSales[table] = await this.rows(tx, device, table, OPEN_SALES_SCOPE[table])
        return { ...result, openSales }
      },
      { isolationLevel: 'RepeatableRead' },
    )
  }

  async pull(device: DevicePrincipal, cursorParam: string | undefined, limitParam: string | undefined) {
    if (!cursorParam || !/^\d{1,19}$/.test(cursorParam)) {
      throw new BadRequestException({ code: 'validation_failed', message: 'cursor must be the cursor from bootstrap or the last pull' })
    }
    const limit = limitParam === undefined ? PULL_LIMIT_DEFAULT : Number(limitParam)
    if (!Number.isInteger(limit) || limit < 1 || limit > PULL_LIMIT_MAX) {
      throw new BadRequestException({ code: 'validation_failed', message: `limit must be 1 to ${PULL_LIMIT_MAX}` })
    }
    const cursor = BigInt(cursorParam)

    return this.plane().$transaction(async (tx) => {
      await setTenantContext(tx, device.tenantId)
      // A hub's cursor is always one of its tenant's own change ids (or 0), so
      // one below the oldest kept means changes it never saw were pruned.
      if (cursor > 0n) {
        const [{ min }] = await tx.$queryRaw<[{ min: bigint | null }]>`SELECT min(id) AS min FROM sync_changes WHERE tenant_id = ${device.tenantId}::uuid`
        if (min !== null && cursor < min) {
          throw new GoneException({ code: 'cursor_expired', message: 'This cursor is older than the kept change history; bootstrap again' })
        }
      }
      const upper = await this.settledCursor(tx, device.tenantId)
      const rows = await tx.$queryRaw<{ id: bigint; entity: string; entity_id: string; action: string }[]>`
        SELECT id, entity, entity_id, action FROM sync_changes
        WHERE tenant_id = ${device.tenantId}::uuid AND id > ${cursor} AND id <= ${upper}
          AND (outlet_id IS NULL OR outlet_id = ${device.outletId}::uuid)
        ORDER BY id LIMIT ${limit}`

      // Latest change per row wins; the row itself is read as it is now.
      const latest = new Map<string, (typeof rows)[number]>()
      for (const row of rows) latest.set(`${row.entity}:${row.entity_id}`, row)

      const changes: SyncChangeView[] = []
      for (const change of latest.values()) {
        if (!isCloudTable(change.entity)) continue
        const version = Number(change.id)
        if (change.action === 'delete') {
          changes.push({ entity: change.entity, id: change.entity_id, action: 'delete', version })
          continue
        }
        const [found] = await tx.$queryRawUnsafe<{ row: Row }[]>(
          `SELECT ${HUB_ROW} AS row FROM "${change.entity}" t WHERE t.id = $3::uuid AND ${scopeSql(change.entity)}`,
          device.tenantId,
          device.outletId,
          change.entity_id,
        )
        changes.push(
          found
            ? { entity: change.entity, id: change.entity_id, action: 'upsert', version, data: found.row }
            : { entity: change.entity, id: change.entity_id, action: 'delete', version },
        )
      }
      changes.sort((a, b) => a.version - b.version)

      await this.markSynced(tx, device.deviceId)
      const next = rows.length > 0 ? rows[rows.length - 1].id : cursor
      return { changes, nextCursor: next.toString(), hasMore: rows.length === limit, serverTime: new Date().toISOString() }
    })
  }

  async sessionStatus(device: DevicePrincipal) {
    return this.plane().$transaction(async (tx) => {
      await setTenantContext(tx, device.tenantId)
      const row = await tx.device.findUniqueOrThrow({ where: { id: device.deviceId }, select: { status: true, lastSyncAt: true, enrolledAt: true } })
      const policy = await this.policy(tx, device.tenantId)
      const since = row.lastSyncAt ?? row.enrolledAt
      const mustSyncBefore = new Date(since.getTime() + policy.maxOfflineHours * 3600 * 1000)
      // The guard already refused a revoked device; these stay in the shape
      // the planned contract gives so a hub reads one answer either way.
      return { active: row.status === 'active', revoked: row.status !== 'active', isHub: device.isHub, policy, mustSyncBefore: mustSyncBefore.toISOString() }
    })
  }

  /** restiq-backend#292: the signed heartbeat - the same snapshot columns the ops heartbeat writes. */
  async heartbeat(device: DevicePrincipal, dto: HeartbeatDto): Promise<void> {
    await this.plane().$transaction(async (tx) => {
      await setTenantContext(tx, device.tenantId)
      await tx.device.update({ where: { id: device.deviceId }, data: heartbeatData(dto) })
    })
  }

  /** restiq-backend#301 (B4): the hub announces where it answers on the shop's LAN. */
  async setHubAddress(device: DevicePrincipal, urls: string[]): Promise<void> {
    await this.plane().$transaction(async (tx) => {
      await setTenantContext(tx, device.tenantId)
      await tx.device.update({ where: { id: device.deviceId }, data: { lanUrls: urls, lanAnnouncedAt: new Date() } })
    })
  }

  /** restiq-backend#301 (B4): where this device's outlet hub said it answers. */
  async hubAddress(device: DevicePrincipal): Promise<{ deviceId: string; urls: string[]; announcedAt: string }> {
    const hub = await this.plane().$transaction(async (tx) => {
      await setTenantContext(tx, device.tenantId)
      return tx.device.findFirst({
        where: { tenantId: device.tenantId, outletId: device.outletId, role: 'hub', status: 'active', lanAnnouncedAt: { not: null } },
        orderBy: { lanAnnouncedAt: 'desc' },
        select: { id: true, lanUrls: true, lanAnnouncedAt: true },
      })
    })
    if (!hub?.lanAnnouncedAt) throw new NotFoundException({ code: 'no_hub', message: 'This outlet has no hub till that has announced its address' })
    return { deviceId: hub.id, urls: hub.lanUrls, announcedAt: hub.lanAnnouncedAt.toISOString() }
  }

  async rejections(device: DevicePrincipal, since: string | undefined, includeAcknowledged: string | undefined) {
    const sinceDate = since === undefined ? undefined : new Date(since)
    if (sinceDate && Number.isNaN(sinceDate.getTime())) {
      throw new BadRequestException({ code: 'validation_failed', message: 'since must be an ISO timestamp' })
    }
    return this.plane().$transaction(async (tx) => {
      await setTenantContext(tx, device.tenantId)
      const letters = await tx.syncDeadLetter.findMany({
        where: {
          deviceId: device.deviceId,
          ...(sinceDate && { createdAt: { gte: sinceDate } }),
          ...(includeAcknowledged !== 'true' && { resolvedAt: null }),
        },
        orderBy: { createdAt: 'asc' },
      })
      return letters.map((l) => {
        const meta = (l.payloadMeta ?? {}) as { type?: string }
        return { opId: l.opId, type: meta.type ?? 'unknown', code: l.reasonCode, message: l.reasonText, at: l.createdAt.toISOString(), acknowledged: l.resolvedAt !== null }
      })
    })
  }

  async acknowledge(device: DevicePrincipal, opId: string): Promise<void> {
    await this.plane().$transaction(async (tx) => {
      await setTenantContext(tx, device.tenantId)
      const result = await tx.syncDeadLetter.updateMany({ where: { deviceId: device.deviceId, opId, resolvedAt: null }, data: { resolvedAt: new Date() } })
      if (result.count === 0) {
        const exists = await tx.syncDeadLetter.count({ where: { deviceId: device.deviceId, opId } })
        if (exists === 0) throw new NotFoundException({ code: 'not_found', message: 'No such rejected operation for this device' })
      }
    })
  }
}
