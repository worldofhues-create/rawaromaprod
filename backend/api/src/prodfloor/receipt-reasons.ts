/**
 * FA-1b -- the words the receiver gave at goods receipt for why a lot came with no supplier lot number or
 * no certificate of analysis. FA-1 stored them on `inventory.receiving_audit_line` and nothing read them
 * back, so a lot owed a CoA looked exactly like one nobody had asked about. Shared by the lot scan
 * (floor-code.service.ts) and the raw-lot recall trace (lot-trace.service.ts); its own module because
 * lot-trace already imports floor-code.
 */
import type { Sql } from 'postgres';

/** FA-1b: the receiver's "not given" words for the lot whose GRN line is `gi` (a lateral subquery over
 *  `inventory.grn_items gi`). The receiving audit wrote them per PO line, beside the GRN it created. */
export function receiptReasonsOf(sql: Sql) {
  return sql`
    select l.supplier_lot_ref_absent_reason, l.certificate_ref_absent_reason
      from inventory.receiving_audit a
      join inventory.receiving_audit_line l on l.receiving_audit_id = a.receiving_audit_id
     where a.grn_id = gi.grn_id and l.purchase_order_item_id = gi.purchase_order_item_id
     limit 1`;
}

