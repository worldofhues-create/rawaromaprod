/**
 * PickingService — material picking + issue: MATERIAL_PICK_LIST, MATERIAL_PICK_LIST_ITEMS,
 * MATERIAL_ISSUE, MATERIAL_ISSUE_ITEM. CRUD reads for all four, plus two flows:
 *
 *   generatePickList → reads the order's production_order_ingredients and, in one tx, inserts
 *                      a material_pick_list + one material_pick_list_items per ingredient
 *                      (picked_qty = the ingredient.required_qty).
 *   issueMaterials   → in one tx inserts a material_issue + one material_issue_item per item
 *                      (issued_qty = true boolean), flips production_order_ingredients.issued_qty
 *                      to true for each issued material, and emits production.materials.issued.
 *
 * issued_qty is BOOLEAN per the locked dictionary. Pre-generated ids use uuidv7();
 * created_by/updated_by = principal.userId; numerics via num(); ISO timestamps → Date.
 * material/inventory/uom/order/pick-list refs are id-only soft refs (plain uuid, no FK here).
 */
import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, desc, eq, getTableColumns, lt, sql } from 'drizzle-orm';
import { recordOutbox, type AuthPrincipal } from '@core/backend-kernel';
import { convertQty, netQty, signOf, uuidv7, type QtyPart } from '@core/data-kernel';
import { VAULT_PORT, type CodedInstruction, type VaultPort } from '@ra/cluster-formula';
import { PRODUCTION_DB, productionSchema, type ProductionDb } from '../production.tokens.js';
import { productionEvents } from '../production.events.js';
import { drizzleTag, settleIssued } from './issued-amount.js';
import { paginate, type Page } from '../_helpers.js';
import { reserveOrderTx, type Shortfall } from '../planning/reserve.js';
import type { CreateIssue, GeneratePickList, ListQuery } from '../production.dtos.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const {
  productionOrder,
  productionOrderIngredients,
  materialPickList,
  materialPickListItems,
  materialIssue,
  materialIssueItem,
  outbox,
} = productionSchema;

/** Order statuses that may resolve a manufacturing instruction (security review item 4) — a
 * still-PLANNING order (never released to the floor for picking) has no business exposing
 * resolved batch quantities yet. Kept as an ALLOW-list (not "anything but PLANNING") so an
 * unanticipated future status (e.g. CANCELLED, ON_HOLD) fails closed by default rather than
 * silently being treated as active. */
const ACTIVE_ORDER_STATUSES = new Set(['INPROGRESS']);

@Injectable()
export class PickingService {
  constructor(
    @Inject(PRODUCTION_DB) private readonly db: ProductionDb,
    @Inject(VAULT_PORT) private readonly formula: VaultPort,
  ) {}

  /**
   * STOCK-FIX-RP (STK-9): reserve whatever lines of an order are still short (stock may have arrived
   * since it was planned). The floor calls this before it opens a job and refuses while any is short.
   */
  async topUpReservations(orderId: string, userId: string): Promise<{ reserved: number; short: Shortfall[] }> {
    return this.db.transaction((tx) => reserveOrderTx(tx, orderId, userId));
  }

  /* ── material pick list (CRUD reads) ─────────────────────────────── */

  async listPickLists(query: ListQuery): Promise<Page<typeof materialPickList.$inferSelect & { orderNumber: string | null }>> {
    const rows = await this.db
      .select({ ...getTableColumns(materialPickList), orderNumber: productionOrder.orderNumber })
      .from(materialPickList)
      .leftJoin(productionOrder, eq(productionOrder.productionOrderId, materialPickList.productionOrderId))
      .where(query.cursor ? lt(materialPickList.materialPickListId, query.cursor) : undefined)
      .orderBy(desc(materialPickList.materialPickListId))
      .limit(query.limit + 1);
    return paginate(rows, query.limit, (r) => r.materialPickListId);
  }

  async getPickList(id: string) {
    return (
      await this.db
        .select()
        .from(materialPickList)
        .where(eq(materialPickList.materialPickListId, id))
        .limit(1)
    )[0] ?? null;
  }

  async listPickListItems(
    query: ListQuery,
  ): Promise<Page<typeof materialPickListItems.$inferSelect>> {
    const rows = await this.db
      .select()
      .from(materialPickListItems)
      .where(
        query.cursor
          ? lt(materialPickListItems.materialPickListItemId, query.cursor)
          : undefined,
      )
      .orderBy(desc(materialPickListItems.materialPickListItemId))
      .limit(query.limit + 1);
    return paginate(rows, query.limit, (r) => r.materialPickListItemId);
  }

  async getPickListItem(id: string) {
    return (
      await this.db
        .select()
        .from(materialPickListItems)
        .where(eq(materialPickListItems.materialPickListItemId, id))
        .limit(1)
    )[0] ?? null;
  }

  /* ── flow: generate pick list ────────────────────────────────────── */

  /**
   * POST /v1/production-orders/:id/pick-list — expand the order's ingredients into a pick list.
   * One material_pick_list header + one material_pick_list_items per ingredient
   * (picked_qty = ingredient.required_qty).
   */
  async generatePickList(orderId: string, body: GeneratePickList, principal: AuthPrincipal) {
    const ingredients = await this.db
      .select()
      .from(productionOrderIngredients)
      .where(eq(productionOrderIngredients.productionOrderId, orderId));
    if (ingredients.length === 0) {
      throw new NotFoundException(`no ingredients for production_order: ${orderId}`);
    }

    return this.db.transaction(async (tx) => {
      const pickList = (
        await tx
          .insert(materialPickList)
          .values({
            materialPickListId: uuidv7(),
            productionOrderId: orderId,
            pickListDate: body.pickListDate ?? null,
            // generated_by is a uuid column (a person's id). AUTO-PRODUCE: the system's actor is a name
            // (automation:auto-produce), kept in created_by; generated_by stays empty rather than refused.
            generatedBy: UUID_RE.test(principal.userId) ? principal.userId : null,
            status: 'ACTIVE',
            createdBy: principal.userId,
            updatedBy: principal.userId,
          })
          .returning()
      )[0];
      if (!pickList) throw new Error('insert failed: material_pick_list');

      const materialPickListId = pickList.materialPickListId;

      for (const ing of ingredients) {
        await tx.insert(materialPickListItems).values({
          materialPickListItemId: uuidv7(),
          materialPickListId,
          materialId: ing.materialId,
          pickedQty: ing.requiredQty,
          uomId: ing.uomId ?? null,
          status: 'ACTIVE',
          createdBy: principal.userId,
          updatedBy: principal.userId,
        });
      }

      // Advance the order so it moves past PLANNING (audit H-C5): a pick list has been drawn, the
      // order is now in progress. Only advances from PLANNING (not from a later state).
      await tx
        .update(productionOrder)
        .set({ status: 'INPROGRESS', updatedBy: principal.userId })
        .where(and(eq(productionOrder.productionOrderId, orderId), eq(productionOrder.status, 'PLANNING')));

      return { pickList, itemCount: ingredients.length };
    });
  }

  /**
   * GET /v1/production-orders/:id/manufacturing-instruction — §109.7
   * `VaultPort.resolveManufacturingInstruction(production_order, approved_formula_version,
   * permitted_batch_quantity)`. `permitted_batch_quantity` is the order's own `order_qty`
   * (the batch this order is authorized to produce) — never a caller-supplied number, so a
   * caller can't inflate the resolved quantities beyond what the order actually permits.
   * Returns null (→ empty body, not an error) if the order has no formula version linked
   * yet; throws (403, also audited) if that version exists but isn't approved/locked yet.
   *
   * Security review item 4: additionally refuses an order that isn't yet ACTIVE (released to
   * the floor — see ACTIVE_ORDER_STATUSES; a still-PLANNING order has no pick list and no
   * business exposing resolved quantities yet), and threads `orderId` into the mandatory
   * vault-decrypt audit row via `requestId` — the underlying `VaultService.decryptVersion`
   * audit only ever recorded the formula_version_id, not WHICH production order the
   * resolution was for; "who, order, time" all land on one row this way.
   */
  async resolveManufacturingInstruction(
    orderId: string,
    principal: AuthPrincipal,
  ): Promise<CodedInstruction[] | null> {
    const order = (
      await this.db
        .select({
          formulaVersionId: productionOrder.formulaVersionId,
          orderQty: productionOrder.orderQty,
          status: productionOrder.status,
        })
        .from(productionOrder)
        .where(eq(productionOrder.productionOrderId, orderId))
        .limit(1)
    )[0];
    if (!order) throw new NotFoundException(`production_order not found: ${orderId}`);
    if (!order.formulaVersionId) return null;
    if (!ACTIVE_ORDER_STATUSES.has(String(order.status ?? ''))) {
      throw new ForbiddenException(
        `production_order ${orderId} is not in an active/released state (status: ${order.status ?? 'unknown'}) — the manufacturing instruction is only resolvable once the order has been released to the floor`,
      );
    }

    const permittedBatchQuantity = Number(order.orderQty ?? 0);
    const lines = await this.formula.resolveManufacturingInstruction(order.formulaVersionId, permittedBatchQuantity, {
      actorId: principal.userId,
      requestId: `production_order:${orderId}`,
    });
    /* Golden journey lane/j2: a line whose material has no floor code (RM alias) came back
     * as `{ code: null, quantity, uom }` — an instruction the operator cannot act on (charge
     * WHAT?) that still read as a successful 200. Refuse it with the fix instead, naming only
     * sequence numbers (never the material: the production role must not learn it here). */
    const uncoded = (lines ?? []).filter((l) => l.code === null || l.code === undefined || l.code === '');
    if (uncoded.length > 0) {
      throw new ConflictException(
        `${uncoded.length} instruction line(s) (sequence ${uncoded.map((l) => l.sequenceNo ?? '?').join(', ')}) `
          + 'have no floor code: master data must give each material an RM alias before this order can be '
          + 'compounded. The coded instruction is withheld rather than issued with blank lines.',
      );
    }
    return lines;
  }

  /* ── material issue (CRUD reads) ─────────────────────────────────── */

  async listIssues(query: ListQuery): Promise<Page<typeof materialIssue.$inferSelect & { orderNumber: string | null }>> {
    const rows = await this.db
      .select({ ...getTableColumns(materialIssue), orderNumber: productionOrder.orderNumber })
      .from(materialIssue)
      .leftJoin(productionOrder, eq(productionOrder.productionOrderId, materialIssue.productionOrderId))
      .where(query.cursor ? lt(materialIssue.materialIssueId, query.cursor) : undefined)
      .orderBy(desc(materialIssue.materialIssueId))
      .limit(query.limit + 1);
    return paginate(rows, query.limit, (r) => r.materialIssueId);
  }

  async getIssue(id: string) {
    return (
      await this.db
        .select()
        .from(materialIssue)
        .where(eq(materialIssue.materialIssueId, id))
        .limit(1)
    )[0] ?? null;
  }

  async listIssueItems(query: ListQuery): Promise<Page<typeof materialIssueItem.$inferSelect>> {
    const rows = await this.db
      .select()
      .from(materialIssueItem)
      .where(query.cursor ? lt(materialIssueItem.materialIssueItemId, query.cursor) : undefined)
      .orderBy(desc(materialIssueItem.materialIssueItemId))
      .limit(query.limit + 1);
    return paginate(rows, query.limit, (r) => r.materialIssueItemId);
  }

  async getIssueItem(id: string) {
    return (
      await this.db
        .select()
        .from(materialIssueItem)
        .where(eq(materialIssueItem.materialIssueItemId, id))
        .limit(1)
    )[0] ?? null;
  }

  /* ── flow: issue materials ───────────────────────────────────────── */

  /**
   * POST /v1/material-issues — issue picked materials against the order. Inserts a
   * material_issue + one material_issue_item per item (issued_qty = true), settles each issued
   * material's production_order_ingredients quantity (issued-amount.ts), and emits
   * production.materials.issued. All in one transaction.
   */
  /** The lots a pick list line can be issued from: its own material's stock on hand. By line, because the
   *  floor is masked and never holds a material id; the answer carries lot numbers only. */
  async lotsForLine(materialPickListItemId: string): Promise<Array<{ inventoryBatchId: string; batchNumber: string | null; available: string }>> {
    const rows = (await this.db.execute(sql`
      select ib.inventory_batch_id::text as id, b.batch_number, ib.quantity_on_hand::text as on_hand
        from production.material_pick_list_items l
        join inventory.inventory_batch ib on ib.material_id = l.material_id
        left join inventory.rm_batch_master b on b.rm_batch_id = ib.rm_batch_id
       where l.material_pick_list_item_id = ${materialPickListItemId}::uuid and ib.quantity_on_hand > 0
       order by b.batch_number`)) as unknown as Array<{ id: string; batch_number: string | null; on_hand: string }>;
    return rows.map((r) => ({ inventoryBatchId: r.id, batchNumber: r.batch_number, available: r.on_hand }));
  }

  async issueMaterials(body: CreateIssue, principal: AuthPrincipal) {
    // RP-PROD-004: refuse an issue with no pick list. Production cannot debit
    // inventory.inventory_batch itself (cluster boundary) — ConsumptionService (backend/api/src/
    // consumption) is the only thing that ever decrements on-hand, and it can only do that from
    // a material_pick_list_items.picked_qty line. No pick list means no quantity anywhere for it
    // to apply, so the issue would be recorded but never actually debited — and MixingService.
    // abortSession would still have something (issued_qty=true) to "reverse", crediting stock
    // that was never removed. Requiring the pick list up front closes that gap at the source
    // instead of leaving it to the async consumer / abort path to paper over.
    if (!body.materialPickListId) {
      throw new BadRequestException(
        'material issue requires materialPickListId: production cannot debit inventory ' +
          'synchronously, so the async consumer needs a pick-list line to know the quantity ' +
          'to take. Generate a pick list for this order first.',
      );
    }
    return this.db.transaction(async (tx) => {
      const issue = (
        await tx
          .insert(materialIssue)
          .values({
            materialIssueId: uuidv7(),
            productionOrderId: body.productionOrderId,
            materialPickListId: body.materialPickListId ?? null,
            issuedDt: body.issuedDt ? new Date(body.issuedDt) : new Date(),
            issuedBy: principal.userId,
            status: 'ACTIVE',
            createdBy: principal.userId,
            updatedBy: principal.userId,
          })
          .returning()
      )[0];
      if (!issue) throw new Error('insert failed: material_issue');

      const materialIssueId = issue.materialIssueId;

      // STOCK2-2: every issue line names the pick line it draws on. The debit used to find its
      // quantity by material, so one material on two lines joined twice and debited both lines for
      // each. Naming only the material still works while one line carries it, and is refused when
      // two do: picking one for the caller would be a guess about which quantity left the shelf.
      const taken = new Set<string>();
      const lotTakes = new Map<string, QtyPart[]>();
      const issuedMaterials = new Set<string>();
      for (const item of body.items) {
        let materialId = item.materialId ?? null;
        let pickLineId = item.materialPickListItemId ?? null;
        if (pickLineId) {
          const line = (await tx.select({ materialId: materialPickListItems.materialId }).from(materialPickListItems)
            .where(and(eq(materialPickListItems.materialPickListItemId, pickLineId),
              eq(materialPickListItems.materialPickListId, body.materialPickListId))).limit(1))[0];
          if (!line?.materialId) throw new BadRequestException('That line is not on this pick list.');
          materialId = line.materialId;
        } else {
          const lines = await tx.select({ id: materialPickListItems.materialPickListItemId }).from(materialPickListItems)
            .where(and(eq(materialPickListItems.materialPickListId, body.materialPickListId), eq(materialPickListItems.materialId, materialId!)));
          if (lines.length > 1) throw new ConflictException(`This material is on ${lines.length} lines of the pick list. Name the line, so each one is debited for its own quantity.`);
          pickLineId = lines[0]?.id ?? null;
        }
        if (pickLineId) {
          if (taken.has(pickLineId)) throw new ConflictException('That pick line is on this issue twice. Each line is issued once, from one lot.');
          taken.add(pickLineId);
        }
        // The debit and the recall both follow this lot, so it must be a lot of this line's material.
        if (item.inventoryBatchId) {
          const lot = ((await tx.execute(sql`select material_id::text as material_id from inventory.inventory_batch
            where inventory_batch_id = ${item.inventoryBatchId}::uuid`)) as unknown as Array<{ material_id: string | null }>)[0];
          if (!lot || lot.material_id !== materialId) {
            throw new BadRequestException('That lot is not a lot of this material. Choose a lot of the material on the line.');
          }
          // PROD-B-7: a frozen raw lot (inventory.lot_hold) was still issuable, so a recall hold stopped nothing.
          const held = (await tx.execute(sql`select 1 from inventory.inventory_batch ib join inventory.lot_hold h
            on h.subject_type = 'RM_LOT' and h.subject_id = ib.rm_batch_id and h.released_dt is null
            where ib.inventory_batch_id = ${item.inventoryBatchId}::uuid`)) as unknown as unknown[];
          if (held.length) throw new ConflictException('That lot is on hold and cannot be issued. Choose another lot.');
          // FLOOR-QC-IN-1: issuing is consuming. Only a lot QC has released goes into a batch: the latest
          // incoming inspection ACCEPT/PASS and the raw lot not QUARANTINE/REJECTED/HOLD. A stock row with
          // no raw lot has no QC result, so it is refused too (fail closed). LEGACY_RELEASE (FLOOR-QC-IN-1-LEGACY) is
          // a release QC made before the sample rule; inventory.rm_lot_qc_result decides which word is latest. Same rule as
          // cluster-inventory batch/lot-qc.ts, which this cluster does not import.
          const qc = ((await tx.execute(sql`select rb.batch_number, upper(coalesce(rb.status, '')) as status,
              inventory.rm_lot_qc_result(rb.rm_batch_id) as result
            from inventory.inventory_batch ib left join inventory.rm_batch_master rb on rb.rm_batch_id = ib.rm_batch_id
            where ib.inventory_batch_id = ${item.inventoryBatchId}::uuid`)) as unknown as Array<{ batch_number: string | null; status: string | null; result: string | null }>)[0];
          if (!qc?.status && !qc?.batch_number) throw new ConflictException('That lot has no raw-lot record, so it is not released by QC. Choose another lot.');
          if (['QUARANTINE', 'REJECTED', 'HOLD'].includes(String(qc.status)) || !['ACCEPT', 'PASS', 'LEGACY_RELEASE'].includes(String(qc.result ?? ''))) {
            const why = qc.status === 'QUARANTINE' ? 'is in quarantine' : qc.status === 'REJECTED' || qc.result === 'REJECT' ? 'was rejected by QC' : 'is not released by QC';
            throw new ConflictException(`Lot ${qc.batch_number ?? ''} ${why} and cannot be issued: it is not released by QC. Choose another lot.`);
          }
          // STOCK-UNITS: the debit converts this line to the lot's unit. If it cannot, say so here,
          // to the person issuing, rather than leave an issue the consumer will only refuse later.
          const units = (await tx.execute(sql`select i.picked_qty::text as qty, pu.uom_code as pick_uom, lu.uom_code as lot_uom,
              ib.quantity_on_hand::text as on_hand, rb.batch_number
            from production.material_pick_list_items i
            join inventory.inventory_batch ib on ib.inventory_batch_id = ${item.inventoryBatchId}::uuid
            left join platform.uom_master pu on pu.uom_id = i.uom_id
            left join platform.uom_master lu on lu.uom_id = ib.uom_id
            left join inventory.rm_batch_master rb on rb.rm_batch_id = ib.rm_batch_id
            where i.material_pick_list_item_id = ${pickLineId}::uuid and i.picked_qty > 0`)) as unknown as Array<{ qty: string; pick_uom: string | null; lot_uom: string | null; on_hand: string | null; batch_number: string | null }>;
          for (const u of units) {
            const moved = convertQty(u.qty, u.pick_uom, u.lot_uom);
            if ('refused' in moved) throw new ConflictException(`That lot cannot be issued for this line. ${moved.refused}`);
            // STOCK3-1: on what the issue takes from this lot in all, said here while the person can
            // still choose another lot. The debit holds the same line, for stock that goes after this.
            const parts = [...(lotTakes.get(item.inventoryBatchId) ?? []), { qty: moved.qty, uom: u.lot_uom }];
            lotTakes.set(item.inventoryBatchId, parts);
            const left = netQty([{ qty: u.on_hand ?? '0', uom: u.lot_uom }], parts, u.lot_uom);
            if (!('refused' in left) && signOf(left.qty) < 0) {
              const all = netQty(parts, [], u.lot_uom) as { qty: string };
              throw new ConflictException(`Lot ${u.batch_number ?? 'on this line'} holds ${u.on_hand ?? '0'} ${u.lot_uom}, and this issue takes ${all.qty} ${u.lot_uom}. Nothing was issued. Choose another lot, or count this one.`);
            }
          }
        }
        await tx.insert(materialIssueItem).values({
          materialIssueItemId: uuidv7(),
          materialIssueId,
          materialPickListItemId: pickLineId,
          materialId: materialId!,
          inventoryBatchId: item.inventoryBatchId ?? null,
          issuedQty: true,
          uomId: item.uomId ?? null,
          status: 'ACTIVE',
          createdBy: principal.userId,
          updatedBy: principal.userId,
        });

        issuedMaterials.add(materialId!);
      }

      // STOCK3-2: flipped by material, a partial issue read as the whole line issued.
      for (const m of issuedMaterials) await settleIssued(drizzleTag(tx), body.productionOrderId, m, principal.userId);

      await recordOutbox(
        tx,
        outbox,
        productionEvents.materialsIssued,
        { productionOrderId: body.productionOrderId, materialIssueId },
        materialIssueId,
      );

      return { issue, itemCount: body.items.length };
    });
  }
}
