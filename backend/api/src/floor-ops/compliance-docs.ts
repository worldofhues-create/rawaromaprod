/**
 * COMPLIANCE-DOCS-IN: the compliance documents RAC OS holds for what is in one shipment, read from the facts
 * the bridge delivered (sales.compliance_document_fact, event compliance.documents.available).
 *
 * A document belongs to the shipment when it names one of the shipment's lots (a COA, a GC-MS report, or any
 * kind issued for a batch), or carries no batch and names one of its SKUs (an IFRA conformity certificate, an
 * allergen statement, an SDS), or names its order. The newest version of each document number wins, and a
 * withdrawn newest version is not held.
 *
 * Rule 1 (never assert a regulatory fact we do not hold): this says only which documents EXIST. It never
 * says a document is not needed, and the only gap it names is one it can know: a lot with no COA on file.
 */
import type { Sql } from 'postgres';

/** RAC OS's own names for its kinds (packages/domain/src/compliance/documents.ts DOCUMENT_KIND_LABEL). */
export const COMPLIANCE_KIND_LABEL: Readonly<Record<string, string>> = {
  coa: 'Certificate of Analysis',
  ifra: 'IFRA conformity certificate', // IFRA certifies nothing; a house declares conformity.
  allergen: 'Allergen Analysis',
  msds: 'Material Safety Data Sheet',
  gcms: 'GC-MS Analysis Report',
};

export interface HeldComplianceDoc {
  documentNumber: string;
  kind: string;
  label: string;
  version: number;
  issuedAt: string;
  batchNumber: string | null;
  sku: string | null;
  orderRef: string | null;
  sha256: string;
  url: string | null;
}

export interface ShipmentCompliance {
  documents: HeldComplianceDoc[];
  /** Numbers whose newest version RAC OS withdrew: not to be packed. */
  withdrawn: string[];
  /** The shipment's lots that have no COA on file. */
  lotsWithoutCoa: string[];
}

export async function complianceForShipment(sql: Sql, shipmentId: string): Promise<ShipmentCompliance> {
  const [subj] = await sql`
    select coalesce(array_agg(distinct u.batch_number) filter (where u.batch_number is not null), '{}') as lots,
           coalesce(array_agg(distinct sk.sku_code) filter (where sk.sku_code is not null), '{}') as skus,
           (select array_remove(array[so.so_number::text, so.alembic_ref::text], null)
              from sales.shipment s join sales.sales_order so on so.sales_order_id = s.sales_order_id
             where s.shipment_id = ${shipmentId}::uuid) as orders
      from sales.shipment_unit u
      left join packaging.finished_good_batch_master f on f.finished_good_batch_id = u.finished_good_batch_id
      left join packaging.product_sku sk on sk.product_sku_id = f.product_sku_id
     where u.shipment_id = ${shipmentId}::uuid`;
  const lots = (subj?.lots as string[] | null) ?? [];
  const skus = (subj?.skus as string[] | null) ?? [];
  const orders = (subj?.orders as string[] | null) ?? [];
  const rows = await sql`
    select distinct on (document_number) document_number, kind, version, status, issued_at, batch_number, sku, order_ref, sha256, url
      from sales.compliance_document_fact
     where batch_number = any(${lots}::text[])
        or (batch_number is null and sku = any(${skus}::text[]))
        or order_ref = any(${orders}::text[])
     order by document_number, version desc, received_at desc`;
  const documents: HeldComplianceDoc[] = [];
  const withdrawn: string[] = [];
  for (const r of rows) {
    if (r.status === 'WITHDRAWN') { withdrawn.push(String(r.document_number)); continue; }
    documents.push({
      documentNumber: String(r.document_number), kind: String(r.kind), label: COMPLIANCE_KIND_LABEL[String(r.kind)] ?? String(r.kind),
      version: Number(r.version), issuedAt: new Date(r.issued_at as string).toISOString(),
      batchNumber: (r.batch_number as string | null) ?? null, sku: (r.sku as string | null) ?? null, orderRef: (r.order_ref as string | null) ?? null,
      sha256: String(r.sha256).trim(), url: (r.url as string | null) ?? null,
    });
  }
  documents.sort((a, b) => a.kind.localeCompare(b.kind) || a.documentNumber.localeCompare(b.documentNumber));
  const lotsWithoutCoa = lots.filter((l) => !documents.some((d) => d.kind === 'coa' && d.batchNumber === l)).sort();
  return { documents, withdrawn: withdrawn.sort(), lotsWithoutCoa };
}

/** One line per document for the printed dispatch pack. */
export function complianceLines(c: ShipmentCompliance): Array<[string, string]> {
  const lines: Array<[string, string]> = c.documents.map((d) => [
    d.label, `${d.documentNumber} v${d.version}${d.batchNumber ? ` · lot ${d.batchNumber}` : d.sku ? ` · ${d.sku}` : ''}`,
  ]);
  for (const l of c.lotsWithoutCoa) lines.push(['Certificate of Analysis', `not on file for lot ${l}`]);
  for (const n of c.withdrawn) lines.push(['Withdrawn', `${n}: do not pack`]);
  return lines;
}
