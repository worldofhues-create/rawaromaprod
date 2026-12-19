/**
 * StockService — stock operations + expiry: CRUD over STOCK_ADJUSTMENT, STOCK_AUDIT,
 * STOCK_AUDIT_DETAILS, STOCK_RESERVATION, STOCK_TRANSFER and EXPIRY_TRACKER.
 * createStockAudit writes the audit header + its detail lines in one transaction. numeric →
 * String(n); timestamps → Date; date columns kept as ISO strings.
 */
import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, desc, eq, isNull, lt, sql } from 'drizzle-orm';
import type { AuthPrincipal } from '@core/backend-kernel';
import { netQty, notTotalled, signOf, uuidv7 } from '@core/data-kernel';
import {
  INVENTORY_DB,
  inventorySchema,
  type InventoryDb,
} from '../cluster-inventory.tokens.js';
import type { Page, ListQuery } from '../cluster-inventory.dtos.js';
import type {
  CreateExpiryTracker,
  CreateStockAdjustment,
  CreateStockAudit,
  CreateStockAuditDetail,
  CreateStockReservation,
  CreateStockTransfer,
} from '../cluster-inventory.dtos.js';
import { ensure, paginate } from '../_helpers.js';

const {
  stockAdjustment,
  stockAudit,
  stockAuditDetails,
  stockReservation,
  stockTransfer,
  expiryTracker,
  inventoryBatch,
} = inventorySchema;

@Injectable()
export class StockService {
  constructor(@Inject(INVENTORY_DB) private readonly db: InventoryDb) {}

  /* ── stock_adjustment ───────────────────────────────────────────────── */

  async createStockAdjustment(body: CreateStockAdjustment, principal: AuthPrincipal, approvedBy: string | null = null) {
    // FA-16: stock never moves without a reason on file, and nobody approves by typing a name: the
    // client's `approvedBy` is ignored. An approver is recorded only when this service knows one (a
    // count posted by a second person: postStockAudit passes that person).
    const reason = typeof body.adjustmentReason === 'string' ? body.adjustmentReason.trim() : '';
    if (!reason) throw new BadRequestException('Say why the stock is adjusted: an adjustment needs a reason.');
    // Ledger→balance: the adjustment qty (signed) is applied to the batch on-hand in the same
    // transaction, so a physical-count correction actually moves the stock figure.
    return this.db.transaction(async (tx) => {
      const adj = ensure(
        (
          await tx
            .insert(stockAdjustment)
            .values({
              inventoryBatchId: body.inventoryBatchId ?? null,
              adjustmentQty: body.adjustmentQty != null ? String(body.adjustmentQty) : null,
              uomId: body.uomId ?? null,
              adjustmentReason: reason,
              adjustmentDt: body.adjustmentDt ? new Date(body.adjustmentDt) : new Date(),
              approvedBy,
              status: 'ACTIVE',
              createdBy: principal.userId,
              updatedBy: principal.userId,
            })
            .returning()
        )[0],
      );
      if (body.inventoryBatchId && body.adjustmentQty != null) {
        // Over-issue guard (audit #5): a correction must not take physical on-hand negative.
        // STAGE-2-RP: the row is locked, as createStockReservation locks it, so a reservation and a
        // decrease made at the same moment are judged one after the other, never against the same figure.
        const cur = ((await tx.execute(sql`
          select ib.quantity_on_hand::text as on_hand,
                 (select uom_code from platform.uom_master u where u.uom_id = ib.uom_id) as uom_code
            from inventory.inventory_batch ib
           where ib.inventory_batch_id = ${body.inventoryBatchId}
           for update`)) as unknown as Array<{ on_hand: string | null; uom_code: string | null }>)[0];
        if (Number(cur?.on_hand ?? 0) + Number(body.adjustmentQty) < 0) {
          throw new ConflictException(`Adjustment would take on-hand negative (${Number(cur?.on_hand ?? 0) + Number(body.adjustmentQty)}).`);
        }
        // STAGE-2-RP (STK-9's rule, at the one door every adjustment goes through): a DECREASE may not
        // leave the lot holding less than production has reserved from it. The sheet import refused
        // this in its own plan and this route did not, so a count correction typed on the screen could
        // take stock a planned run was counting on, and the run met the shortfall on the floor. Free
        // stock is on-hand minus active reservations, each in its own unit, compared exactly in the
        // lot's (createStockReservation's arithmetic). An increase is never refused for a reservation.
        if (Number(body.adjustmentQty) < 0) {
          const lotUom = cur?.uom_code ?? null;
          const held = (await tx.execute(sql`
            select coalesce(u.uom_code, ${lotUom}) as uom, sum(r.reserved_qty)::text as qty
              from inventory.stock_reservation r left join platform.uom_master u on u.uom_id = r.uom_id
             where r.inventory_batch_id = ${body.inventoryBatchId} and r.released_dt is null
             group by 1`)) as unknown as Array<{ uom: string | null; qty: string }>;
          if (held.length) {
            const after = netQty([{ qty: cur?.on_hand ?? '0', uom: lotUom }], [{ qty: String(Math.abs(Number(body.adjustmentQty))), uom: lotUom }], lotUom);
            const free = 'refused' in after ? after : netQty([{ qty: after.qty, uom: lotUom }], held, lotUom);
            if ('refused' in free) throw new ConflictException(`Cannot adjust this lot. ${notTotalled(free as { refused: string; units: string[] })}`);
            if (signOf(free.qty) < 0) {
              const reserved = netQty(held, [], lotUom);
              throw new ConflictException(
                `${'qty' in reserved ? reserved.qty : 'Part'} ${lotUom ?? ''} of this lot is reserved for production, and this decrease would leave ${(after as { qty: string }).qty}: `.replace(/\s+of this lot/, ' of this lot')
                  + 'it cuts into the reservation (on-hand − active reservations). Release the reservation first, or adjust by less.',
              );
            }
          }
        }
        await tx
          .update(inventoryBatch)
          .set({
            quantityOnHand: sql`coalesce(${inventoryBatch.quantityOnHand}, 0) + ${Number(body.adjustmentQty)}`,
            updatedBy: principal.userId,
          })
          .where(eq(inventoryBatch.inventoryBatchId, body.inventoryBatchId));
      }
      return adj;
    });
  }

  async listStockAdjustments(
    query: ListQuery,
  ): Promise<Page<typeof stockAdjustment.$inferSelect>> {
    const rows = await this.db
      .select()
      .from(stockAdjustment)
      .where(query.cursor ? lt(stockAdjustment.stockAdjustmentId, query.cursor) : undefined)
      .orderBy(desc(stockAdjustment.stockAdjustmentId))
      .limit(query.limit + 1);
    return paginate(rows, query.limit, (r) => r.stockAdjustmentId);
  }

  async getStockAdjustment(id: string) {
    return (
      (
        await this.db
          .select()
          .from(stockAdjustment)
          .where(eq(stockAdjustment.stockAdjustmentId, id))
          .limit(1)
      )[0] ?? null
    );
  }

  /* ── FLOW: stock_audit (+ details) create ───────────────────────────── */

  /** FA-16: the book figure for a counted lot, read by the server at the moment of the count (locked so
   *  a move in flight is judged before or after it, never half-way), and the variance computed exactly
   *  in numeric. The client's systemQty, varianceQty and countedBy are never stored. */
  private async blindLine(tx: Parameters<Parameters<InventoryDb['transaction']>[0]>[0], inventoryBatchId: string | null | undefined, countedQty: unknown) {
    if (!inventoryBatchId || countedQty == null) return { systemQty: null as string | null, varianceQty: null as string | null };
    const [r] = (await tx.execute(sql`
      select quantity_on_hand::text as book, (${String(countedQty)}::numeric - coalesce(quantity_on_hand, 0))::text as variance
        from inventory.inventory_batch where inventory_batch_id = ${inventoryBatchId} for update`)) as unknown as Array<{ book: string | null; variance: string }>;
    if (!r) throw new NotFoundException(`No stock row ${inventoryBatchId} to count.`);
    return { systemQty: r.book ?? '0', varianceQty: r.variance };
  }

  async createStockAudit(body: CreateStockAudit, principal: AuthPrincipal) {
    return this.db.transaction(async (tx) => {
      const stockAuditId = uuidv7();
      const audit = ensure(
        (
          await tx
            .insert(stockAudit)
            .values({
              stockAuditId,
              auditCode: body.auditCode ?? null,
              auditType: body.auditType ?? null,
              locationId: body.locationId ?? null,
              auditStartDt: body.auditStartDt ? new Date(body.auditStartDt) : null,
              auditEndDt: body.auditEndDt ? new Date(body.auditEndDt) : null,
              initiatedBy: principal.userId, // FA-16: who started it is who is signed in
              approvedBy: null, // FA-16: approved only by posting it (postStockAudit), never by a typed name
              approvedDt: null,
              remarks: body.remarks ?? null,
              status: 'ACTIVE',
              createdBy: principal.userId,
              updatedBy: principal.userId,
            })
            .returning()
        )[0],
      );

      const details: (typeof stockAuditDetails.$inferSelect)[] = [];
      for (const d of body.details) {
        const blind = await this.blindLine(tx, d.inventoryBatchId, d.countedQty);
        const row = ensure(
          (
            await tx
              .insert(stockAuditDetails)
              .values({
                stockAuditDetailId: uuidv7(),
                stockAuditId,
                materialId: d.materialId ?? null,
                inventoryBatchId: d.inventoryBatchId ?? null,
                storageLocationId: d.storageLocationId ?? null,
                systemQty: blind.systemQty,
                countedQty: d.countedQty != null ? String(d.countedQty) : null,
                varianceQty: blind.varianceQty,
                uomId: d.uomId ?? null,
                countedBy: principal.userId,
                countedDt: d.countedDt ? new Date(d.countedDt) : null,
                varianceReason: d.varianceReason ?? null,
                status: 'ACTIVE',
                createdBy: principal.userId,
                updatedBy: principal.userId,
              })
              .returning()
          )[0],
        );
        details.push(row);
      }

      return { stockAudit: audit, details };
    });
  }

  /**
   * FA-16: post a count's variances as stock adjustments. A second person's act: never whoever started
   * the count or counted a line. Every line with a variance needs its reason (`reasons[detailId]`); each
   * posts through createStockAdjustment (the one door: over-issue and reservation guards apply) with this
   * person as the approver. All or nothing; a count is posted once.
   */
  async postStockAudit(stockAuditId: string, body: { reasons?: Record<string, unknown>; reason?: unknown }, principal: AuthPrincipal) {
    const [a] = (await this.db.execute(sql`
      select stock_audit_id::text as id, audit_code, initiated_by::text as by, created_by, status from inventory.stock_audit where stock_audit_id = ${stockAuditId}`)) as unknown as Array<{ id: string; audit_code: string | null; by: string | null; created_by: string | null; status: string | null }>;
    if (!a) throw new NotFoundException('No such stock count.');
    if (a.status === 'POSTED') throw new ConflictException('This count is already posted.');
    const lines = (await this.db.execute(sql`
      select stock_audit_detail_id::text as id, inventory_batch_id::text as lot, variance_qty::text as variance, uom_id::text as uom, counted_by::text as counted_by, variance_reason
        from inventory.stock_audit_details where stock_audit_id = ${stockAuditId} order by stock_audit_detail_id`)) as unknown as Array<{ id: string; lot: string | null; variance: string | null; uom: string | null; counted_by: string | null; variance_reason: string | null }>;
    if ([a.by, a.created_by, ...lines.map((l) => l.counted_by)].includes(principal.userId)) {
      throw new ForbiddenException('A second person posts a count: not the person who started it or counted a line.');
    }
    const moves = lines.filter((l) => l.lot && l.variance !== null && Number(l.variance) !== 0);
    const reasons = body?.reasons && typeof body.reasons === 'object' ? body.reasons : {};
    // A line's own reason first (given now, or at the count), else the one reason given for the rest.
    const all = typeof body?.reason === 'string' ? body.reason : '';
    const why = (l: (typeof moves)[number]) => String(reasons[l.id] ?? l.variance_reason ?? all).trim();
    const missing = moves.filter((l) => !why(l));
    if (missing.length) throw new BadRequestException(`Give the reason for each line that differs from the book (${missing.length} without one).`);
    return this.db.transaction(async (tx) => {
      const [lock] = (await tx.execute(sql`select status from inventory.stock_audit where stock_audit_id = ${stockAuditId} for update`)) as unknown as Array<{ status: string | null }>;
      if (lock?.status === 'POSTED') throw new ConflictException('This count is already posted.');
      const svc = new StockService(tx as unknown as InventoryDb);
      for (const l of moves) {
        await svc.createStockAdjustment({ inventoryBatchId: l.lot, adjustmentQty: Number(l.variance), uomId: l.uom, adjustmentReason: `Count ${a.audit_code ?? a.id.slice(0, 8)}: ${why(l)}` } as never, principal, principal.userId);
        await tx.execute(sql`update inventory.stock_audit_details set variance_reason = ${why(l)}, updated_by = ${principal.userId} where stock_audit_detail_id = ${l.id}`);
      }
      await tx.execute(sql`update inventory.stock_audit set status = 'POSTED', approved_by = ${principal.userId}, approved_dt = now(), updated_by = ${principal.userId} where stock_audit_id = ${stockAuditId}`);
      return { stockAuditId, posted: moves.length };
    });
  }

  async listStockAudits(query: ListQuery): Promise<Page<typeof stockAudit.$inferSelect>> {
    const rows = await this.db
      .select()
      .from(stockAudit)
      .where(query.cursor ? lt(stockAudit.stockAuditId, query.cursor) : undefined)
      .orderBy(desc(stockAudit.stockAuditId))
      .limit(query.limit + 1);
    return paginate(rows, query.limit, (r) => r.stockAuditId);
  }

  async getStockAudit(id: string) {
    return (
      (
        await this.db
          .select()
          .from(stockAudit)
          .where(eq(stockAudit.stockAuditId, id))
          .limit(1)
      )[0] ?? null
    );
  }

  /* ── stock_audit_details ────────────────────────────────────────────── */

  async createStockAuditDetail(body: CreateStockAuditDetail, principal: AuthPrincipal) {
    // FA-16: a line added to a count is blind too, and never to a count already posted.
    return this.db.transaction(async (tx) => {
    if (body.stockAuditId) {
      const [a] = (await tx.execute(sql`select status from inventory.stock_audit where stock_audit_id = ${body.stockAuditId} for update`)) as unknown as Array<{ status: string | null }>;
      if (a?.status === 'POSTED') throw new ConflictException('This count is already posted: start a new count.');
    }
    const blind = await this.blindLine(tx, body.inventoryBatchId, body.countedQty);
    return ensure(
      (
        await tx
          .insert(stockAuditDetails)
          .values({
            stockAuditId: body.stockAuditId ?? null,
            materialId: body.materialId ?? null,
            inventoryBatchId: body.inventoryBatchId ?? null,
            storageLocationId: body.storageLocationId ?? null,
            systemQty: blind.systemQty,
            countedQty: body.countedQty != null ? String(body.countedQty) : null,
            varianceQty: blind.varianceQty,
            uomId: body.uomId ?? null,
            countedBy: principal.userId,
            countedDt: body.countedDt ? new Date(body.countedDt) : null,
            varianceReason: body.varianceReason ?? null,
            status: 'ACTIVE',
            createdBy: principal.userId,
            updatedBy: principal.userId,
          })
          .returning()
      )[0],
    );
    });
  }

  async listStockAuditDetails(
    query: ListQuery,
  ): Promise<Page<typeof stockAuditDetails.$inferSelect>> {
    const rows = await this.db
      .select()
      .from(stockAuditDetails)
      .where(
        query.cursor ? lt(stockAuditDetails.stockAuditDetailId, query.cursor) : undefined,
      )
      .orderBy(desc(stockAuditDetails.stockAuditDetailId))
      .limit(query.limit + 1);
    return paginate(rows, query.limit, (r) => r.stockAuditDetailId);
  }

  async getStockAuditDetail(id: string) {
    return (
      (
        await this.db
          .select()
          .from(stockAuditDetails)
          .where(eq(stockAuditDetails.stockAuditDetailId, id))
          .limit(1)
      )[0] ?? null
    );
  }

  /* ── stock_reservation ──────────────────────────────────────────────── */

  async createStockReservation(body: CreateStockReservation, principal: AuthPrincipal) {
    // Over-reserve guard (audit #5, RP-FAC2: made concurrency-safe — same check-then-insert race
    // that RP-FG-001's FG reservation had: the old code SELECTed on-hand + active reservations on
    // the base connection with no lock, then INSERTed; two concurrent requests against the same
    // batch could both read the same "available" figure and both pass, over-reserving the batch.
    // Now the whole check-then-insert runs inside one transaction that takes SELECT ... FOR UPDATE
    // on the inventory_batch row first, so a second concurrent reservation blocks until the first
    // commits/rolls back and always re-reads the post-commit reserved total.
    if (body.inventoryBatchId && body.reservedQty != null) {
      const inventoryBatchId = body.inventoryBatchId;
      if (!(Number(body.reservedQty) > 0)) throw new ConflictException('Reserved quantity must be positive.');
      return this.db.transaction(async (tx) => {
        const locked = (await tx.execute(sql`
          select ib.quantity_on_hand::text as quantity_on_hand, ib.rm_batch_id,
                 (select uom_code from platform.uom_master u where u.uom_id = ib.uom_id) as uom_code
            from inventory.inventory_batch ib
           where ib.inventory_batch_id = ${inventoryBatchId}
           for update`)) as unknown as Array<{ quantity_on_hand: string | null; rm_batch_id: string | null; uom_code: string | null }>;
        const batch = locked[0];
        if (!batch) throw new NotFoundException(`inventory_batch not found: ${inventoryBatchId}`);

        // QC-GATE: the same allow-list as the inventory view. Only ACCEPT or PASS is eligible, so a
        // batch nobody inspected or one still PENDING is refused, with the reason. Stock with no RM
        // batch has no inspection to read and is unchanged.
        if (batch.rm_batch_id) {
          const qc = (await tx.execute(sql`
            select overall_result from quality.qc_inspections
             where rm_batch_id = ${batch.rm_batch_id}
             order by created_dt desc limit 1`)) as unknown as Array<{ overall_result: string | null }>;
          const result = String(qc[0]?.overall_result ?? '').toUpperCase();
          if (result !== 'ACCEPT' && result !== 'PASS') {
            throw new ConflictException(
              `Cannot reserve from batch ${inventoryBatchId}: it has not PASSED QC (${result || 'no inspection on record'}).`,
            );
          }
        }

        // STOCK2-3: the batch, what it already holds for others and this request can each name their
        // own unit. Compared exactly in the batch's; a reservation with no unit is in the batch's.
        const lotUom = batch.uom_code;
        const held = (await tx.execute(sql`
          select coalesce(u.uom_code, ${lotUom}) as uom, sum(r.reserved_qty)::text as qty
            from inventory.stock_reservation r left join platform.uom_master u on u.uom_id = r.uom_id
           where r.inventory_batch_id = ${inventoryBatchId} and r.released_dt is null
           group by 1`)) as unknown as Array<{ uom: string | null; qty: string }>;
        const asked = body.uomId
          ? ((await tx.execute(sql`select uom_code from platform.uom_master where uom_id = ${body.uomId}`)) as unknown as Array<{ uom_code: string | null }>)[0]?.uom_code ?? null
          : lotUom;
        const free = netQty([{ qty: batch.quantity_on_hand, uom: lotUom }], held, lotUom);
        const after = netQty([{ qty: batch.quantity_on_hand, uom: lotUom }], [...held, { qty: String(body.reservedQty), uom: asked }], lotUom);
        const refused = 'refused' in free ? free : 'refused' in after ? after : null;
        if (refused) throw new ConflictException(`Cannot reserve from this batch. ${notTotalled(refused as { refused: string; units: string[] })}`);
        if (signOf((after as { qty: string }).qty) < 0) {
          throw new ConflictException(`Cannot reserve ${body.reservedQty}${asked ? ` ${asked}` : ''}: only ${(free as { qty: string }).qty}${lotUom ? ` ${lotUom}` : ''} available on this batch (on-hand − active reservations).`);
        }

        return ensure(
          (
            await tx
              .insert(stockReservation)
              .values({
                inventoryBatchId: body.inventoryBatchId ?? null,
                reservedQty: body.reservedQty != null ? String(body.reservedQty) : null,
                uomId: body.uomId ?? null,
                reservedForDocumentId: body.reservedForDocumentId ?? null,
                reservedDt: body.reservedDt ? new Date(body.reservedDt) : new Date(),
                releasedDt: body.releasedDt ? new Date(body.releasedDt) : null,
                status: 'ACTIVE',
                createdBy: principal.userId,
                updatedBy: principal.userId,
              })
              .returning()
          )[0],
        );
      });
    }
    return ensure(
      (
        await this.db
          .insert(stockReservation)
          .values({
            inventoryBatchId: body.inventoryBatchId ?? null,
            reservedQty: body.reservedQty != null ? String(body.reservedQty) : null,
            uomId: body.uomId ?? null,
            reservedForDocumentId: body.reservedForDocumentId ?? null,
            reservedDt: body.reservedDt ? new Date(body.reservedDt) : new Date(),
            releasedDt: body.releasedDt ? new Date(body.releasedDt) : null,
            status: 'ACTIVE',
            createdBy: principal.userId,
            updatedBy: principal.userId,
          })
          .returning()
      )[0],
    );
  }

  /**
   * POST /v1/stock-reservations/:id/release — RP-FAC2: the only way to release an RM reservation
   * used to be the generic EditService bypass, PATCHing `status`/`reserved_qty` directly with no
   * guard at all (could "release" an already-released row, or silently change the reserved qty in
   * place instead of freeing it). Now a real guarded transition: CAS ACTIVE→RELEASED under a row
   * lock, mirroring the FG reservation release.
   */
  async releaseStockReservation(id: string, principal: AuthPrincipal) {
    return this.db.transaction(async (tx) => {
      const locked = (await tx.execute(sql`
        select stock_reservation_id, status, released_dt from inventory.stock_reservation
         where stock_reservation_id = ${id}
         for update`)) as unknown as Array<{ stock_reservation_id: string; status: string | null; released_dt: Date | null }>;
      const row = locked[0];
      if (!row) throw new NotFoundException(`stock_reservation not found: ${id}`);
      if (row.released_dt || String(row.status ?? '').toUpperCase() === 'RELEASED') {
        throw new ConflictException(`Stock reservation ${id} is already released.`);
      }
      return ensure(
        (
          await tx
            .update(stockReservation)
            .set({ releasedDt: new Date(), status: 'RELEASED', updatedBy: principal.userId })
            .where(and(eq(stockReservation.stockReservationId, id), isNull(stockReservation.releasedDt)))
            .returning()
        )[0],
      );
    });
  }

  async listStockReservations(
    query: ListQuery,
  ): Promise<Page<typeof stockReservation.$inferSelect>> {
    const rows = await this.db
      .select()
      .from(stockReservation)
      .where(
        query.cursor ? lt(stockReservation.stockReservationId, query.cursor) : undefined,
      )
      .orderBy(desc(stockReservation.stockReservationId))
      .limit(query.limit + 1);
    return paginate(rows, query.limit, (r) => r.stockReservationId);
  }

  async getStockReservation(id: string) {
    return (
      (
        await this.db
          .select()
          .from(stockReservation)
          .where(eq(stockReservation.stockReservationId, id))
          .limit(1)
      )[0] ?? null
    );
  }

  /* ── stock_transfer ─────────────────────────────────────────────────── */

  async createStockTransfer(body: CreateStockTransfer, principal: AuthPrincipal) {
    // Apply the move (audit H-C1): a transfer used to only record a row; the batch never moved.
    // Now the batch physically relocates to the destination in the same transaction. (Single-
    // location batch model: the whole batch moves — a partial-quantity split into two batches is
    // not modelled, so a partial transfer still relocates the batch record.)
    return this.db.transaction(async (tx) => {
      const row = ensure(
        (
          await tx
            .insert(stockTransfer)
            .values({
              inventoryBatchId: body.inventoryBatchId ?? null,
              fromLocationId: body.fromLocationId ?? null,
              toLocationId: body.toLocationId ?? null,
              transferQty: body.transferQty != null ? String(body.transferQty) : null,
              uomId: body.uomId ?? null,
              transferDt: body.transferDt ? new Date(body.transferDt) : new Date(),
              requestedBy: body.requestedBy ?? principal.userId,
              status: 'ACTIVE',
              createdBy: principal.userId,
              updatedBy: principal.userId,
            })
            .returning()
        )[0],
      );
      if (body.inventoryBatchId && body.toLocationId) {
        await tx
          .update(inventoryBatch)
          .set({ storageLocationId: body.toLocationId, updatedBy: principal.userId })
          .where(eq(inventoryBatch.inventoryBatchId, body.inventoryBatchId));
      }
      return row;
    });
  }

  async listStockTransfers(
    query: ListQuery,
  ): Promise<Page<typeof stockTransfer.$inferSelect>> {
    const rows = await this.db
      .select()
      .from(stockTransfer)
      .where(query.cursor ? lt(stockTransfer.stockTransferId, query.cursor) : undefined)
      .orderBy(desc(stockTransfer.stockTransferId))
      .limit(query.limit + 1);
    return paginate(rows, query.limit, (r) => r.stockTransferId);
  }

  async getStockTransfer(id: string) {
    return (
      (
        await this.db
          .select()
          .from(stockTransfer)
          .where(eq(stockTransfer.stockTransferId, id))
          .limit(1)
      )[0] ?? null
    );
  }

  /* ── expiry_tracker ─────────────────────────────────────────────────── */

  async createExpiryTracker(body: CreateExpiryTracker, principal: AuthPrincipal) {
    return ensure(
      (
        await this.db
          .insert(expiryTracker)
          .values({
            batchType: body.batchType,
            rmBatchId: body.rmBatchId ?? null,
            oilBatchId: body.oilBatchId ?? null,
            finishedGoodBatchId: body.finishedGoodBatchId ?? null,
            materialId: body.materialId ?? null,
            manufacturingDate: body.manufacturingDate ?? null,
            expiryDate: body.expiryDate ?? null,
            remainingDays: body.remainingDays ?? null,
            alertThresholdDays: body.alertThresholdDays ?? null,
            alertSentDt: body.alertSentDt ? new Date(body.alertSentDt) : null,
            alertSentTo: body.alertSentTo ?? null,
            status: 'ACTIVE',
            createdBy: principal.userId,
            updatedBy: principal.userId,
          })
          .returning()
      )[0],
    );
  }

  async listExpiryTrackers(
    query: ListQuery,
  ): Promise<Page<typeof expiryTracker.$inferSelect>> {
    const rows = await this.db
      .select()
      .from(expiryTracker)
      .where(query.cursor ? lt(expiryTracker.expiryTrackerId, query.cursor) : undefined)
      .orderBy(desc(expiryTracker.expiryTrackerId))
      .limit(query.limit + 1);
    return paginate(rows, query.limit, (r) => r.expiryTrackerId);
  }

  async getExpiryTracker(id: string) {
    return (
      (
        await this.db
          .select()
          .from(expiryTracker)
          .where(eq(expiryTracker.expiryTrackerId, id))
          .limit(1)
      )[0] ?? null
    );
  }
}
