/**
 * Test_Cases E232 ("which supplier is underperforming? compare delivery and quality records") and
 * E075 ("supplier selection: evaluate approved suppliers, lead time, price and quality").
 *
 * Both read the same two records RawProd already keeps per supplier, and nothing else:
 *   delivery  every GRN against a PO, judged on time when the goods came on or before the date the
 *             vendor accepted on its latest acknowledgement (else the PR's expected date); a receipt
 *             with neither date on file is counted as `noDueDate`, never as on time. Open POs past
 *             their due date with nothing received are `openLate`. Receipt lines that came short,
 *             over or damaged are `linesWithVariance`.
 *   quality   the incoming-QC verdict on each raw lot that supplier delivered (its latest inspection):
 *             PASS/ACCEPT passed, FAIL/REJECT failed, HOLD held.
 * Counts, dates and rates only: no material identity, no quantity of any ingredient, no formula
 * field. A supplier with no record has null rates, never 100 % and never 0 %.
 *
 * The thresholds that make a supplier a concern are named constants here, stated in every answer
 * (`thresholds`), so the reader can see why a supplier is on the list.
 */
import type { Sql, TransactionSql } from 'postgres';
import { indiaDay } from '@core/backend-kernel';

/** A supplier is a concern at or above these shares (basis points of its own records). */
export const LATE_CONCERN_BPS = 2000; // 20 % of receipts late
export const FAIL_CONCERN_BPS = 1000; // 10 % of inspected lots failed
export const VARIANCE_CONCERN_BPS = 2000; // 20 % of receipt lines short/over/damaged

export interface SupplierPerformance {
  vendorId: string;
  vendorCode: string | null;
  vendorName: string | null;
  vendorStatus: string | null;
  delivery: { receipts: number; onTime: number; late: number; noDueDate: number; openLate: number; lastReceiptDate: string | null; linesReceived: number; linesWithVariance: number };
  quality: { lotsInspected: number; passed: number; failed: number; held: number; lastInspectionDate: string | null };
  onTimeBps: number | null;
  failBps: number | null;
  varianceBps: number | null;
  concerns: Array<'late_deliveries' | 'open_late_orders' | 'qc_failures' | 'receipt_variances'>;
}

const bps = (part: number, whole: number) => (whole > 0 ? Math.round((part * 10000) / whole) : null);

export async function supplierPerformance(
  q: Sql | TransactionSql,
  opts: { vendorId?: string | null; vendorCode?: string | null } = {},
): Promise<SupplierPerformance[]> {
  const byId = opts.vendorId ?? null, byCode = opts.vendorCode ?? null;
  const vendors = await q<{ vendorId: string; vendorCode: string | null; vendorName: string | null; vendorStatus: string | null }[]>`
    select v.vendor_id::text as "vendorId", v.vendor_code as "vendorCode", v.vendor_name as "vendorName", v.status as "vendorStatus"
      from procurement.vendor_details v
     where (${byId}::uuid is null or v.vendor_id = ${byId}::uuid)
       and (${byCode}::text is null or v.vendor_code = ${byCode})
     order by v.vendor_name nulls last, v.vendor_id`;
  if (vendors.length === 0) return [];
  const ids = vendors.map((v) => v.vendorId);

  const receipts = await q<{ vendorId: string; receipts: number; onTime: number; late: number; noDueDate: number; lastReceiptDate: string | null }[]>`
    select coalesce(g.vendor_id, po.vendor_id)::text as "vendorId",
           count(*)::int as receipts,
           count(*) filter (where due.d is not null and coalesce(g.grn_date, (g.created_dt at time zone 'Asia/Kolkata')::date) <= due.d)::int as "onTime",
           count(*) filter (where due.d is not null and coalesce(g.grn_date, (g.created_dt at time zone 'Asia/Kolkata')::date) > due.d)::int as late,
           count(*) filter (where due.d is null)::int as "noDueDate",
           max(coalesce(g.grn_date, (g.created_dt at time zone 'Asia/Kolkata')::date))::text as "lastReceiptDate"
      from inventory.grn_master g
      join procurement.purchase_order po on po.purchase_order_id = g.purchase_order_id
      left join procurement.purchase_request pr on pr.purchase_request_id = po.purchase_request_id
      left join lateral (
        select coalesce(
          (select a.accepted_delivery_date from procurement.vendor_po_ack a
            where a.purchase_order_id = po.purchase_order_id and a.accepted_delivery_date is not null
            order by a.acknowledged_dt desc nulls last, a.created_dt desc limit 1),
          pr.expected_delivery_date) as d) due on true
     where coalesce(g.vendor_id, po.vendor_id) = any(${ids}::uuid[])
       and upper(coalesce(g.status, '')) not in ('CANCELLED', 'REJECTED')
     group by 1`;

  const lines = await q<{ vendorId: string; linesReceived: number; linesWithVariance: number }[]>`
    select coalesce(g.vendor_id, po.vendor_id)::text as "vendorId",
           count(*)::int as "linesReceived",
           count(*) filter (where upper(coalesce(gi.variance_type, 'MATCHED')) <> 'MATCHED')::int as "linesWithVariance"
      from inventory.grn_items gi
      join inventory.grn_master g on g.grn_id = gi.grn_id
      left join procurement.purchase_order po on po.purchase_order_id = g.purchase_order_id
     where coalesce(g.vendor_id, po.vendor_id) = any(${ids}::uuid[])
       and upper(coalesce(g.status, '')) not in ('CANCELLED', 'REJECTED')
     group by 1`;

  const openLate = await q<{ vendorId: string; openLate: number }[]>`
    select po.vendor_id::text as "vendorId", count(*)::int as "openLate"
      from procurement.purchase_order po
      left join procurement.purchase_request pr on pr.purchase_request_id = po.purchase_request_id
      left join lateral (
        select a.accepted_delivery_date from procurement.vendor_po_ack a
         where a.purchase_order_id = po.purchase_order_id and a.accepted_delivery_date is not null
         order by a.acknowledged_dt desc nulls last, a.created_dt desc limit 1) ack on true
     where po.vendor_id = any(${ids}::uuid[])
       and upper(coalesce(po.status, '')) in ('APPROVED', 'ISSUED', 'ACKNOWLEDGED', 'PARTIALLY_RECEIVED')
       and coalesce(ack.accepted_delivery_date, pr.expected_delivery_date) < ${indiaDay()}::date
       and not exists (select 1 from inventory.grn_master g where g.purchase_order_id = po.purchase_order_id
                        and upper(coalesce(g.status, '')) not in ('CANCELLED', 'REJECTED'))
     group by 1`;

  const quality = await q<{ vendorId: string; lotsInspected: number; passed: number; failed: number; held: number; lastInspectionDate: string | null }[]>`
    select v.vendor_id as "vendorId",
           count(*)::int as "lotsInspected",
           count(*) filter (where v.r in ('PASS', 'PASSED', 'ACCEPT', 'ACCEPTED'))::int as passed,
           count(*) filter (where v.r in ('FAIL', 'FAILED', 'REJECT', 'REJECTED'))::int as failed,
           count(*) filter (where v.r = 'HOLD')::int as held,
           (max(v.at) at time zone 'Asia/Kolkata')::date::text as "lastInspectionDate"
      from (
        select distinct on (rb.rm_batch_id)
               coalesce(g.vendor_id, po.vendor_id)::text as vendor_id,
               upper(coalesce(qi.overall_result, '')) as r,
               coalesce(qi.inspection_dt, qi.updated_dt) as at
          from quality.qc_inspections qi
          join inventory.rm_batch_master rb on rb.rm_batch_id = qi.rm_batch_id
          join inventory.grn_items gi on gi.grn_item_id = rb.grn_item_id
          join inventory.grn_master g on g.grn_id = gi.grn_id
          left join procurement.purchase_order po on po.purchase_order_id = g.purchase_order_id
         where coalesce(g.vendor_id, po.vendor_id) = any(${ids}::uuid[])
           and qi.overall_result is not null
         order by rb.rm_batch_id, coalesce(qi.inspection_dt, qi.updated_dt) desc nulls last, qi.created_dt desc
      ) v
     group by 1`;

  const out = vendors.map((v): SupplierPerformance => {
    const r = receipts.find((x) => x.vendorId === v.vendorId);
    const l = lines.find((x) => x.vendorId === v.vendorId);
    const o = openLate.find((x) => x.vendorId === v.vendorId);
    const qq = quality.find((x) => x.vendorId === v.vendorId);
    const delivery = {
      receipts: r?.receipts ?? 0, onTime: r?.onTime ?? 0, late: r?.late ?? 0, noDueDate: r?.noDueDate ?? 0,
      openLate: o?.openLate ?? 0, lastReceiptDate: r?.lastReceiptDate ?? null,
      linesReceived: l?.linesReceived ?? 0, linesWithVariance: l?.linesWithVariance ?? 0,
    };
    const qual = { lotsInspected: qq?.lotsInspected ?? 0, passed: qq?.passed ?? 0, failed: qq?.failed ?? 0, held: qq?.held ?? 0, lastInspectionDate: qq?.lastInspectionDate ?? null };
    const judged = delivery.onTime + delivery.late;
    const onTimeBps = bps(delivery.onTime, judged);
    const failBps = bps(qual.failed, qual.passed + qual.failed);
    const varianceBps = bps(delivery.linesWithVariance, delivery.linesReceived);
    const concerns: SupplierPerformance['concerns'] = [];
    const lateBps = bps(delivery.late, judged);
    if (lateBps !== null && lateBps >= LATE_CONCERN_BPS) concerns.push('late_deliveries');
    if (delivery.openLate > 0) concerns.push('open_late_orders');
    if (failBps !== null && failBps >= FAIL_CONCERN_BPS) concerns.push('qc_failures');
    if (varianceBps !== null && varianceBps >= VARIANCE_CONCERN_BPS) concerns.push('receipt_variances');
    return { ...v, delivery, quality: qual, onTimeBps, failBps, varianceBps, concerns };
  });
  // Worst first: most concerns, then the highest failure share, then the lowest on-time share.
  out.sort((a, b) => b.concerns.length - a.concerns.length
    || (b.failBps ?? -1) - (a.failBps ?? -1)
    || (a.onTimeBps ?? 10001) - (b.onTimeBps ?? 10001));
  return out;
}

/** The E232 fact: every supplier (or one, by `vendorCode`), worst first, with the thresholds used. */
export async function supplierPerformanceFact(q: Sql | TransactionSql, params: { vendorCode?: string | null }): Promise<Record<string, unknown> | null> {
  const suppliers = await supplierPerformance(q, { vendorCode: params.vendorCode ?? null });
  if (params.vendorCode && suppliers.length === 0) return null;
  return {
    scope: params.vendorCode ? 'supplier' : 'all',
    thresholds: { lateConcernBps: LATE_CONCERN_BPS, failConcernBps: FAIL_CONCERN_BPS, varianceConcernBps: VARIANCE_CONCERN_BPS },
    underperforming: suppliers.filter((s) => s.concerns.length > 0).map((s) => s.vendorId),
    suppliers,
  };
}

export interface SupplierOption {
  vendorId: string;
  vendorName: string | null;
  approved: boolean;
  excludedBecause: string | null;
  leadTimeDays: number | null;
  minOrderQty: string | null;
  price: { rate: string | null; source: 'quotation' | 'last_po' | null; quotedOn: string | null };
  performance: Pick<SupplierPerformance, 'onTimeBps' | 'failBps' | 'concerns'>;
  rank: number | null;
}

/**
 * E075: the suppliers that can supply one material, evaluated. Approved means the vendor and its
 * mapping to the material are both ACTIVE; anyone else is listed with the reason and never ranked.
 * The approved ones rank by: fewest concerns (delivery and quality records), then price (latest
 * valid quotation, else the last PO rate), then lead time. A missing price or lead time sorts last,
 * never as zero. The choice stays a person's: this prepares it.
 */
export async function evaluateSuppliers(q: Sql | TransactionSql, materialId: string): Promise<SupplierOption[]> {
  const rows = await q<{ vendorId: string; vendorName: string | null; vendorStatus: string | null; mappingStatus: string | null; leadTimeDays: number | null; minOrderQty: string | null;
    quotedRate: string | null; quotedOn: string | null; poRate: string | null }[]>`
    select v.vendor_id::text as "vendorId", v.vendor_name as "vendorName", v.status as "vendorStatus", vm.status as "mappingStatus",
           vm.lead_time_days as "leadTimeDays", vm.min_order_qty::text as "minOrderQty",
           qt.rate as "quotedRate", qt.quoted_on as "quotedOn", lp.rate as "poRate"
      from procurement.vendor_rm_mapping vm
      join procurement.vendor_details v on v.vendor_id = vm.vendor_id
      left join lateral (
        select qi.quoted_rate::text as rate, qo.quotation_date::text as quoted_on
          from procurement.quotation_items qi join procurement.quotations qo on qo.quotation_id = qi.quotation_id
         where qo.vendor_id = v.vendor_id and qi.material_id = vm.material_id and qi.quoted_rate is not null
           and (qo.valid_until_date is null or qo.valid_until_date >= ${indiaDay()}::date)
           and upper(coalesce(qo.status, '')) not in ('REJECTED', 'CANCELLED', 'EXPIRED')
         order by qo.quotation_date desc nulls last, qo.created_dt desc limit 1) qt on true
      left join lateral (
        select poi.rate::text as rate from procurement.purchase_order_items poi
          join procurement.purchase_order po on po.purchase_order_id = poi.purchase_order_id
         where po.vendor_id = v.vendor_id and poi.material_id = vm.material_id and poi.rate is not null
           and upper(coalesce(po.status, '')) not in ('CANCELLED', 'AMENDED', 'DRAFT')
         order by po.created_dt desc limit 1) lp on true
     where vm.material_id = ${materialId}::uuid`;
  const perf = new Map((await supplierPerformance(q)).filter((p) => rows.some((r) => r.vendorId === p.vendorId)).map((p) => [p.vendorId, p]));
  const options: SupplierOption[] = rows.map((r) => {
    const vActive = String(r.vendorStatus ?? '').toUpperCase() === 'ACTIVE';
    const mActive = String(r.mappingStatus ?? 'ACTIVE').toUpperCase() === 'ACTIVE';
    const p = perf.get(r.vendorId);
    return {
      vendorId: r.vendorId, vendorName: r.vendorName,
      approved: vActive && mActive,
      excludedBecause: !vActive ? `The vendor is ${r.vendorStatus ?? 'without a status'}, not ACTIVE.` : !mActive ? `The vendor is not approved for this material (${r.mappingStatus}).` : null,
      leadTimeDays: r.leadTimeDays, minOrderQty: r.minOrderQty,
      price: r.quotedRate != null ? { rate: r.quotedRate, source: 'quotation', quotedOn: r.quotedOn } : r.poRate != null ? { rate: r.poRate, source: 'last_po', quotedOn: null } : { rate: null, source: null, quotedOn: null },
      performance: { onTimeBps: p?.onTimeBps ?? null, failBps: p?.failBps ?? null, concerns: p?.concerns ?? [] },
      rank: null,
    };
  });
  const num = (x: string | number | null) => (x == null ? Infinity : Number(x));
  const ranked = options.filter((o) => o.approved).sort((a, b) => a.performance.concerns.length - b.performance.concerns.length
    || num(a.price.rate) - num(b.price.rate) || num(a.leadTimeDays) - num(b.leadTimeDays));
  ranked.forEach((o, i) => { o.rank = i + 1; });
  return [...ranked, ...options.filter((o) => !o.approved)];
}
