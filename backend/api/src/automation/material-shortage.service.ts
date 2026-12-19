/**
 * MaterialShortageService — G3 rule: "production order APPROVED/RELEASED + material short (per
 * BOM vs available/unreserved stock) → stock requirement → DRAFT purchase request (grouped per
 * material/vendor mapping) → optional RFQ draft; never auto-issue a PO" (directive §18
 * "Material shortage": `approved production order + resolved material needs + available RM
 * short → Stock Requirement → draft PR`; §18 "Procurement": `PR approved → RFQ may be
 * generated`; award/PO approval still follows policy/SoD — this rule never touches
 * `procurement.purchase_order`).
 *
 * Consumes `production.order.created` (PlanningService.createOrder — backend/cluster-
 * production/src/planning/planning.service.ts) from `production.outbox`. The BOM is already
 * resolved into `production.production_order_ingredients` at that point (the order can only be
 * planned against an APPROVED/LOCKED formula version — PlanningService reads the Vault's
 * `VAULT_PORT.resolvePickList`, which 403s otherwise), so "approved production order + resolved
 * material needs" is exactly the state this event signals. Dedupe key = productionOrderId — the
 * shortage check runs once, deterministically, at order-creation time.
 *
 * Shortfall = required_qty − (unreserved on-hand): `sum(inventory_batch.quantity_on_hand)` for
 * the material, minus `sum(stock_reservation.reserved_qty)` for that material's batches still
 * ACTIVE (released_dt IS NULL). Batches still in QUARANTINE never reach `inventory_batch` (see
 * QuarantineIntakeService / IncomingQcOutcomeService), so they are correctly excluded from
 * "available" without any extra filter. Test_Cases E074: supply already on order is counted too
 * (inventory-view/incoming-supply.ts), so a material with a PO on its way is not ordered twice.
 *
 * Grouping: each short material's DRAFT purchase request is grouped by its preferred vendor
 * (`procurement.vendor_rm_mapping.is_preferred`, falling back to any mapped vendor); materials
 * with no vendor mapping at all land in one shared "unmapped" DRAFT PR so they still surface in
 * the procurement queue for manual vendor assignment, per the actionable-queue principle in
 * §18 "RawProd requirement intake" (`else → reject mapping + actionable queue`) applied here to
 * an unmapped material rather than a rejected SKU. One optional RFQ draft is created per PR
 * (`AUTOMATION_AUTO_RFQ`, default on).
 *
 * Write set: `procurement.stock_requirement`, `procurement.purchase_request` (+ items, status
 * DRAFT), `procurement.rfq_master` (+ items, + vendor mapping when a vendor is known). Never
 * `procurement.purchase_order` — award/PO approval remains a human/policy decision (§19).
 */
import { netQty, notTotalled } from '@core/data-kernel';
import { stockPosition } from '../inventory-view/stock-position.js';
import { incomingSupply } from '../inventory-view/incoming-supply.js';
import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { PG_CLIENT, indiaDay } from '@core/backend-kernel';
import { uuidv7 } from '@core/data-kernel';
import type { Sql, TransactionSql } from 'postgres';
import { AUTO_RFQ_ENABLED, AUTOMATION_POLL_MS, RULE, SYSTEM_ACTOR, autoNumberSuffix } from './automation.constants.js';
import { runIdempotent, type RuleOutcome } from './ledger.js';

const EVENT_TYPE = 'production.order.created';

export interface IngredientRow {
  material_id: string;
  required_qty: string;
  uom_code: string | null;
  uom_id: string | null;
}
interface PreferredVendorRow {
  material_id: string;
  vendor_id: string;
}

@Injectable()
export class MaterialShortageService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MaterialShortageService.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(@Inject(PG_CLIENT) private readonly sql: Sql) {}

  onModuleInit(): void {
    this.timer = setInterval(() => void this.drain(), AUTOMATION_POLL_MS);
    if (this.timer.unref) this.timer.unref();
    this.logger.log(`G3 material-shortage: polling ${EVENT_TYPE} every ${AUTOMATION_POLL_MS}ms`);
  }
  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private async drain(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const rows = (await this.sql`
        select o.aggregate_id::text as production_order_id
          from production.outbox o
         where o.type = ${EVENT_TYPE}
           and o.aggregate_id is not null
           and not exists (
             select 1 from automation.applied a
              where a.rule_code = ${RULE.MATERIAL_SHORTAGE} and a.dedupe_key = o.aggregate_id::text
                and a.status = 'DONE'
           )
         order by o.occurred_at asc
         limit 50
      `) as unknown as Array<{ production_order_id: string }>;
      for (const r of rows) await this.applyOne(r.production_order_id);
    } catch (err) {
      this.logger.warn(`material-shortage drain failed: ${(err as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  private async applyOne(productionOrderId: string): Promise<void> {
    await runIdempotent({
      sql: this.sql,
      ruleCode: RULE.MATERIAL_SHORTAGE,
      dedupeKey: productionOrderId,
      eventType: EVENT_TYPE,
      aggregateId: productionOrderId,
      inputs: { productionOrderId },
      work: (tx) => this.evaluate(tx, productionOrderId),
    });
  }

  private async evaluate(tx: TransactionSql, productionOrderId: string) {
    const ingredients = (await tx`
      select i.material_id, i.required_qty, i.uom_id, u.uom_code
        from production.production_order_ingredients i left join platform.uom_master u on u.uom_id = i.uom_id
       where i.production_order_id = ${productionOrderId} and i.material_id is not null
    `) as unknown as IngredientRow[];

    if (ingredients.length === 0) {
      return { decision: 'NOOP' as const, reason: 'production order has no resolved material ingredients' };
    }
    return raiseShortageTx(tx, ingredients, { source: 'PRODUCTION_ORDER:' + productionOrderId, documentId: productionOrderId });
  }
}

/**
 * The shortage half of the rule, shared (AUTO-PRODUCE): given a run's bill-of-materials lines, net each
 * against unreserved stock on hand plus supply already on order, in the line's own unit, and for what is
 * still short raise a stock requirement and a DRAFT purchase request (grouped by preferred vendor) with an
 * optional RFQ draft. Never a purchase order. `documentId` is the production order these lines belong to,
 * when one exists: its own holds are its stock and supply earmarked for it counts; the planning.auto_produce
 * sweep calls this with no order (it refused to make a short run), sourcing the rows to the requirement.
 */
export async function raiseShortageTx(
  tx: TransactionSql,
  ingredients: IngredientRow[],
  opts: { source: string; documentId?: string; actor?: string },
): Promise<RuleOutcome> {
  const actor = opts.actor ?? SYSTEM_ACTOR;
  // STOCK2-3: a line in g against lots in kg was compared as raw numbers, so 500 g read as short of
  // 2 kg and a purchase request went out for stock on the shelf. Netted exactly in the line's unit.
  // A line that cannot be compared raises no figure: it is named in the decision instead.
  const materialIds = [...new Set(ingredients.map((i) => i.material_id))];
  const positions = await stockPosition(tx, materialIds, { exceptDocumentId: opts.documentId });
  // Test_Cases E074: supply already on order (open PO balance, PR not yet ordered) is counted, so the
  // same kilos are never requested twice; supply earmarked for another production order is not.
  const incoming = await incomingSupply(tx, materialIds, { forProductionOrderId: opts.documentId });
  const notCompared: string[] = [];
  for (const [m, s] of incoming) for (const n of s.notCounted) notCompared.push(`${m.slice(0, 8)} on order: ${n}`);
  // A part on order that does not convert into the line's unit is left out (and named), never allowed
  // to blank the whole comparison: leaving supply out can only order more, not less.
  const onOrderIn = (m: string, uom: string | null) => (incoming.get(m)?.parts ?? []).filter((part) => {
    const ok = !('refused' in netQty([part], [], uom));
    if (!ok) notCompared.push(`${m.slice(0, 8)} on order in ${String(part.uom ?? 'no unit')} not counted`);
    return ok;
  });
  const short = ingredients.flatMap((i) => {
    const p = positions.get(i.material_id);
    const gap = netQty([{ qty: String(i.required_qty ?? 0), uom: i.uom_code }, ...(p?.reserved ?? [])], [...(p?.onHand ?? []), ...onOrderIn(i.material_id, i.uom_code)], i.uom_code);
    if ('refused' in gap) { notCompared.push(`${i.material_id.slice(0, 8)} (${notTotalled(gap)})`); return []; }
    const shortQty = Number(gap.qty);
    return shortQty > 0.0001 ? [{ materialId: i.material_id, uomId: i.uom_id, requiredQty: Number(i.required_qty ?? 0), shortQty }] : [];
  });
  const unsure = notCompared.length ? `; ${notCompared.length} line(s) could not be compared: ${notCompared.join(', ')}` : '';

  if (short.length === 0) {
    return { decision: 'NOOP' as const, reason: `sufficient unreserved stock for every resolved material${unsure}` };
  }

  // One stock_requirement per short material.
  const stockRequirementIdByMaterial = new Map<string, string>();
  for (const s of short) {
    const stockRequirementId = uuidv7();
    await tx`
      insert into procurement.stock_requirement
        (stock_requirement_id, material_id, required_qty, uom_id, requirement_source, priority, status, created_by, updated_by)
      values (${stockRequirementId}, ${s.materialId}, ${s.shortQty}, ${s.uomId}, ${opts.source}, 'NORMAL', 'OPEN', ${actor}, ${actor})
    `;
    stockRequirementIdByMaterial.set(s.materialId, stockRequirementId);
  }

  // Group by preferred vendor (fallback: any mapped vendor); unmapped materials share one bucket.
  const preferred = (await tx`
    select distinct on (material_id) material_id, vendor_id
      from procurement.vendor_rm_mapping
     where material_id = any(${short.map((s) => s.materialId)}::uuid[])
     order by material_id, is_preferred desc nulls last, created_dt asc
  `) as unknown as PreferredVendorRow[];
  const vendorByMaterial = new Map(preferred.map((p) => [p.material_id, p.vendor_id]));

  const groups = new Map<string, typeof short>();
  for (const s of short) {
    const key = vendorByMaterial.get(s.materialId) ?? 'UNMAPPED';
    const bucket = groups.get(key) ?? [];
    bucket.push(s);
    groups.set(key, bucket);
  }

  const prIds: string[] = [];
  const rfqIds: string[] = [];
  for (const [vendorKey, items] of groups) {
    const vendorId = vendorKey === 'UNMAPPED' ? null : vendorKey;
    const purchaseRequestId = uuidv7();
    const prNumber = `PR-AUTO-${autoNumberSuffix(purchaseRequestId)}`;
    const firstStockReq = stockRequirementIdByMaterial.get(items[0]!.materialId) ?? null;
    await tx`
      insert into procurement.purchase_request
        (purchase_request_id, pr_number, stock_requirement_id, priority, status, created_by, updated_by)
      values (${purchaseRequestId}, ${prNumber}, ${firstStockReq}, 'NORMAL', 'DRAFT', ${actor}, ${actor})
    `;
    prIds.push(purchaseRequestId);

    for (const item of items) {
      await tx`
        insert into procurement.purchase_request_items
          (purchase_request_item_id, purchase_request_id, material_id, required_qty, uom_id, status, created_by, updated_by)
        values (${uuidv7()}, ${purchaseRequestId}, ${item.materialId}, ${item.shortQty}, ${item.uomId}, 'ACTIVE', ${actor}, ${actor})
      `;
    }

    if (AUTO_RFQ_ENABLED) {
      const rfqId = uuidv7();
      await tx`
        insert into procurement.rfq_master (rfq_id, rfq_number, purchase_request_id, rfq_date, status, created_by, updated_by)
        values (${rfqId}, ${'RFQ-AUTO-' + autoNumberSuffix(rfqId)}, ${purchaseRequestId}, ${indiaDay()}::date, 'DRAFT', ${actor}, ${actor})
      `;
      for (const item of items) {
        await tx`
          insert into procurement.rfq_items (rfq_item_id, rfq_id, material_id, required_qty, uom_id, status, created_by, updated_by)
          values (${uuidv7()}, ${rfqId}, ${item.materialId}, ${item.shortQty}, ${item.uomId}, 'ACTIVE', ${actor}, ${actor})
        `;
      }
      if (vendorId) {
        await tx`
          insert into procurement.rfq_vendor_mappings (rfq_vendor_mapping_id, rfq_id, vendor_id, is_selected_vendor, status, created_by, updated_by)
          values (${uuidv7()}, ${rfqId}, ${vendorId}, false, 'ACTIVE', ${actor}, ${actor})
        `;
      }
      rfqIds.push(rfqId);
    }
  }

  return {
    decision: 'FIRED' as const,
    reason: `${short.length} material(s) short across ${groups.size} vendor group(s); drafted ${prIds.length} purchase request(s)${AUTO_RFQ_ENABLED ? ` + ${rfqIds.length} RFQ draft(s)` : ''}${unsure}`,
    outputs: { shortMaterialCount: short.length, purchaseRequestIds: prIds, rfqIds },
  };
}
