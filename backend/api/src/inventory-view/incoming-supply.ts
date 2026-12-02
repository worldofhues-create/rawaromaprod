/**
 * Test_Cases E074 / P26: what is already on its way for a material, so a shortage is not ordered twice.
 *
 * The shortage rule and the reorder plan compared need against stock on hand only. A material with a
 * PO issued last week read as short exactly as if nothing had been ordered, and the next production
 * order drafted a second purchase request for the same kilos (E074, "account for incoming supply
 * without double ordering").
 *
 * Incoming supply is, per material:
 *   - the unreceived balance of every open PO line (ordered less what GRNs accepted against it), and
 *   - every purchase-request line that no live PO has been raised from yet,
 * EXCEPT supply earmarked for another production order (its PR's requirement names that order): that
 * supply is already spoken for, and counting it again for this order is the double count the other
 * way round. A refused unit sum is not a number: the line is left out and named, never guessed, and
 * leaving supply out can only make the system order more, not less.
 */
import { netQty, notTotalled, type QtyPart } from '@core/data-kernel';
import type { Sql, TransactionSql } from 'postgres';

/** PO statuses that are not supply: superseded, cancelled, refused or finished. */
const DEAD_PO = ['CANCELLED', 'AMENDED', 'REJECTED', 'CLOSED', 'COMPLETED', 'RECEIVED'];
/** PR statuses that are not supply. */
const DEAD_PR = ['CANCELLED', 'REJECTED', 'CLOSED'];

export interface IncomingSupply { parts: QtyPart[]; notCounted: string[] }

export async function incomingSupply(
  q: Sql | TransactionSql,
  materialIds: string[],
  opts: { forProductionOrderId?: string } = {},
): Promise<Map<string, IncomingSupply>> {
  const out = new Map<string, IncomingSupply>();
  if (materialIds.length === 0) return out;
  const mine = opts.forProductionOrderId ? 'PRODUCTION_ORDER:' + opts.forProductionOrderId : null;
  const at = (id: string) => { let s = out.get(id); if (!s) out.set(id, s = { parts: [], notCounted: [] }); return s; };

  const poLines = await q<{ material_id: string; line_id: string; ordered: string | null; uom: string | null }[]>`
    select poi.material_id::text, poi.purchase_order_item_id::text as line_id, poi.ordered_qty::text as ordered, u.uom_code as uom
      from procurement.purchase_order_items poi
      join procurement.purchase_order po on po.purchase_order_id = poi.purchase_order_id
      left join platform.uom_master u on u.uom_id = poi.uom_id
      left join procurement.purchase_request pr on pr.purchase_request_id = po.purchase_request_id
      left join procurement.stock_requirement sr on sr.stock_requirement_id = pr.stock_requirement_id
     where poi.material_id = any(${materialIds}::uuid[])
       and upper(coalesce(po.status, '')) <> all(${DEAD_PO})
       and upper(coalesce(poi.status, 'ACTIVE')) not in ('CANCELLED', 'INACTIVE')
       and (sr.requirement_source is null or sr.requirement_source not like 'PRODUCTION_ORDER:%'
            or sr.requirement_source = ${mine})`;
  const lineIds = poLines.map((l) => l.line_id);
  const accepted = lineIds.length === 0 ? [] : await q<{ line_id: string; qty: string; uom: string | null }[]>`
    select gi.purchase_order_item_id::text as line_id, sum(coalesce(gi.accepted_qty, 0))::text as qty, u.uom_code as uom
      from inventory.grn_items gi
      join inventory.grn_master g on g.grn_id = gi.grn_id
      left join platform.uom_master u on u.uom_id = gi.uom_id
     where gi.purchase_order_item_id = any(${lineIds}::uuid[])
       and upper(coalesce(g.status, '')) not in ('CANCELLED', 'REJECTED')
     group by 1, 3`;
  for (const l of poLines) {
    const got = accepted.filter((a) => a.line_id === l.line_id).map((a) => ({ qty: a.qty, uom: a.uom }));
    const left = netQty([{ qty: l.ordered, uom: l.uom }], got, l.uom);
    if ('refused' in left) { at(l.material_id).notCounted.push(`PO line ${l.line_id.slice(0, 8)} (${notTotalled(left)})`); continue; }
    if (!left.qty.startsWith('-') && /[1-9]/.test(left.qty)) at(l.material_id).parts.push({ qty: left.qty, uom: l.uom });
  }

  const prLines = await q<{ material_id: string; qty: string | null; uom: string | null }[]>`
    select i.material_id::text, i.required_qty::text as qty, u.uom_code as uom
      from procurement.purchase_request_items i
      join procurement.purchase_request pr on pr.purchase_request_id = i.purchase_request_id
      left join platform.uom_master u on u.uom_id = i.uom_id
      left join procurement.stock_requirement sr on sr.stock_requirement_id = pr.stock_requirement_id
     where i.material_id = any(${materialIds}::uuid[])
       and upper(coalesce(pr.status, '')) <> all(${DEAD_PR})
       and upper(coalesce(i.status, 'ACTIVE')) not in ('CANCELLED', 'INACTIVE')
       and not exists (select 1 from procurement.purchase_order po
                        where po.purchase_request_id = pr.purchase_request_id
                          and upper(coalesce(po.status, '')) not in ('CANCELLED', 'REJECTED'))
       and (sr.requirement_source is null or sr.requirement_source not like 'PRODUCTION_ORDER:%'
            or sr.requirement_source = ${mine})`;
  for (const l of prLines) at(l.material_id).parts.push({ qty: l.qty, uom: l.uom });
  return out;
}
