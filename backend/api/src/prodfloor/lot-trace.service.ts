/**
 * PROD-B-7 — lot hold, the recall review, and the raw-lot label at putaway (plan 4, 7).
 *
 *   hold      inventory.lot_hold: one active hold per subject. A held raw lot cannot be issued
 *             (PickingService refuses it) and gets no putaway label.
 *   recall    from a raw lot: every oil batch that used it (material issue -> production order, and
 *             the genealogy rows, reworks included), every finished-good batch made from those, and
 *             every SHIPPED order (dispatch) that carried one. Batch and order numbers only: no
 *             material identity leaves here.
 *   label     the putaway label: opaque lot id (the RM batch number), floor code, quantity, expiry,
 *             bin. The hazard line prints only from sourced data; raw materials hold none here, so
 *             it says "Classification pending: handle as hazardous". The first print is logged, every
 *             later one is marked REPRINT.
 */
import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException, Optional } from '@nestjs/common';
import type { Sql, TransactionSql } from 'postgres';
import { PG_CLIENT, emitLotHeld, emitLotHoldReleased, indiaDay, type AuthPrincipal, type LotHoldSubject } from '@core/backend-kernel';
import { drizzleExec } from '../floor-ops/floor-util.js';
import { receiptReasonsOf } from './receipt-reasons.js';
import { scanCode } from '../floor/scan-code.js';
import { codeText, FloorCodeService, LOT_BARCODE_RE } from '../floor/floor-code.service.js';
import { NO_CODE_YET } from '../floor/code-list.js';
import { PrintService } from '../floor-ops/print.service.js';

type Row = Record<string, unknown>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const HAZARD_PENDING = 'Classification pending: handle as hazardous';

/**
 * Puts a subject on hold (one active hold per subject). FA-2: a hold on an oil batch or a finished-goods
 * lot is sent to RAC OS in the same transaction (`fg.lot.held`, batch numbers only), so it stops selling
 * the lot; downstream steps here refuse it (backend-kernel lot-hold-gate.ts). Returns the new hold's id,
 * or null when the subject was already held.
 */
export async function holdSubject(tx: TransactionSql | Sql, type: LotHoldSubject, id: string, reason: string, source: string, by: string,
  opts: { recallRef?: string | null } = {}): Promise<string | null> {
  const [h] = await tx`insert into inventory.lot_hold (subject_type, subject_id, reason, source, held_by) values (${type}, ${id}, ${reason}, ${source}, ${by})
           on conflict (subject_type, subject_id) where released_dt is null do nothing
           returning lot_hold_id::text as id, held_dt as held`;
  if (!h) return null;
  await emitLotHeld(drizzleExec(tx as unknown as Sql), { lotHoldId: String(h.id), type, subjectId: id, source, heldAt: new Date(h.held as string).toISOString(), recallRef: opts.recallRef ?? null });
  return String(h.id);
}

/**
 * BR-2: what a recall reaches forward from a raw lot or an oil batch: the oil batches made with it
 * (issued, or by genealogy) and the finished-goods lots filled from them. The same walk the recall
 * screen shows (LotTraceService.recall), so what is held and what RAC OS is told agree with what QA sees.
 */
export async function recallReach(tx: TransactionSql | Sql, type: 'RM_LOT' | 'OIL_BATCH', id: string):
  Promise<{ oil: { id: string; number: string }[]; fg: { id: string; number: string }[] }> {
  const oil = type === 'OIL_BATCH'
    ? await tx<{ id: string; number: string }[]>`select oil_batch_id::text as id, batch_number as number from production.oil_batch_master where oil_batch_id = ${id}::uuid`
    : await tx<{ id: string; number: string }[]>`
        with used as (
          select distinct ob.oil_batch_id from inventory.inventory_batch ib
            join production.material_issue_item mii on mii.inventory_batch_id = ib.inventory_batch_id
            join production.material_issue mi on mi.material_issue_id = mii.material_issue_id
            join production.oil_batch_master ob on ob.production_order_id = mi.production_order_id
           where ib.rm_batch_id = ${id}::uuid
          union
          select distinct g.oil_batch_id from inventory.batch_genealogy_history g where g.rm_batch_id = ${id}::uuid and g.oil_batch_id is not null)
        select ob.oil_batch_id::text as id, ob.batch_number as number from used u join production.oil_batch_master ob on ob.oil_batch_id = u.oil_batch_id
         order by ob.batch_number`;
  const oilIds = oil.map((o) => o.id);
  const fg = oilIds.length || type === 'RM_LOT' ? await tx<{ id: string; number: string }[]>`
      select fg.finished_good_batch_id::text as id, fg.batch_number as number
        from packaging.finished_good_batch_master fg join packaging.package_order po on po.package_order_id = fg.package_order_id
       where po.oil_batch_id = any(${oilIds}::uuid[])
      union
      select fg.finished_good_batch_id::text, fg.batch_number
        from inventory.batch_genealogy_history g join packaging.finished_good_batch_master fg on fg.finished_good_batch_id = g.finished_good_batch_id
       where g.oil_batch_id = any(${oilIds}::uuid[]) or (${type === 'RM_LOT'}::boolean and g.rm_batch_id = ${id}::uuid)
       order by 2` : [];
  return { oil: [...oil], fg: [...fg].filter((f) => f.number) };
}

/** FA-2: a finished-goods lot by its id or its lot number (any case). */
export async function resolveFgLot(sql: Sql, ref: unknown): Promise<string> {
  const v = scanCode(ref);
  if (!v) throw new BadRequestException('Scan or type the finished-goods lot number.');
  const rows = UUID.test(v)
    ? await sql`select finished_good_batch_id::text as id from packaging.finished_good_batch_master where finished_good_batch_id = ${v}::uuid`
    : await sql`select finished_good_batch_id::text as id from packaging.finished_good_batch_master where upper(batch_number) = upper(${v}) limit 2`;
  if (!rows.length) throw new NotFoundException(`No finished-goods lot ${v} on file.`);
  if (rows.length > 1) throw new ConflictException(`More than one finished-goods lot is numbered ${v}; open it from Stock instead.`);
  return String(rows[0]!.id);
}

/** True when this inventory lot's raw lot is on hold (used by PickingService). */
export async function isLotHeld(run: (q: string, p: unknown[]) => Promise<Row[]>, inventoryBatchId: string): Promise<boolean> {
  return (await run(`select 1 from inventory.inventory_batch ib join inventory.lot_hold h on h.subject_type = 'RM_LOT' and h.subject_id = ib.rm_batch_id and h.released_dt is null
                      where ib.inventory_batch_id = $1`, [inventoryBatchId])).length > 0;
}

/** A raw lot by its id or by its lot number (any case): WALK2-RP-11. Batch QC uses it too (RP-13). */
export async function resolveRmLot(sql: Sql, ref: unknown): Promise<string> {
  const v = scanCode(ref); // SCAN-3
  if (!v) throw new BadRequestException('Scan or type the raw lot number.');
  // SCAN-5: the raw-lot label's code is the opaque L- id; it names the RM lot through its stock row.
  const rows = LOT_BARCODE_RE.test(v.toUpperCase())
    ? await sql`select ib.rm_batch_id::text as id from inventory.lot_barcode lb join inventory.inventory_batch ib on ib.inventory_batch_id = lb.inventory_batch_id
                 where lb.barcode = ${v.toUpperCase()} and ib.rm_batch_id is not null`
    : UUID.test(v)
    ? await sql`select rm_batch_id::text as id from inventory.rm_batch_master where rm_batch_id = ${v}::uuid`
    : await sql`select rm_batch_id::text as id from inventory.rm_batch_master where upper(batch_number) = upper(${v}) limit 2`;
  if (!rows.length) throw new NotFoundException(`No raw lot ${v} on file.`);
  if (rows.length > 1) throw new ConflictException(`More than one raw lot is numbered ${v}; open it from Stock instead.`);
  return String(rows[0]!.id);
}

@Injectable()
export class LotTraceService {
  constructor(
    @Inject(PG_CLIENT) private readonly sql: Sql,
    @Optional() private readonly codes?: FloorCodeService,
    @Optional() private readonly print?: PrintService,
  ) {}

  /** WALK2-RP-11: Lot hold & recall asked for a typed rm_batch_id uuid, and anything else (the lot number
   *  on the label in someone's hand) reached Postgres as a uuid and failed as a server error. A raw lot is
   *  found by its id or by its lot number; the bin by its id or its code. */
  private rmLotId(ref: string): Promise<string> { return resolveRmLot(this.sql, ref); }
  private async binRef(ref: unknown): Promise<{ id: string; code: string | null; floor: boolean } | null> {
    const v = typeof ref === 'string' ? scanCode(ref) : ''; // SCAN-3
    if (!v) return null;
    // The bins the floor works by (Rack layout, the picker's "Go to bin") first. Only the older location list
    // was read, so a bin made on Rack layout was "not on file" to the person putting a lot away.
    const [f] = await this.sql`select bin_id::text as id, bin_code as code from location.bin_master
                                where (bin_id::text = lower(${v}) or upper(bin_code) = upper(${v})) and upper(coalesce(status, 'ACTIVE')) = 'ACTIVE' limit 1`;
    if (f) return { id: String(f.id), code: (f.code as string) ?? null, floor: true };
    const [r] = UUID.test(v)
      ? await this.sql`select storage_location_id::text as id, storage_location_code as code from location.storage_location_master where storage_location_id = ${v}::uuid`
      : await this.sql`select storage_location_id::text as id, storage_location_code as code from location.storage_location_master where upper(storage_location_code) = upper(${v}) limit 1`;
    if (!r) throw new NotFoundException(`No bin ${v} on file.`);
    return { id: String(r.id), code: (r.code as string) ?? null, floor: false };
  }

  async holds() {
    const rows = await this.sql`select h.lot_hold_id::text as "lotHoldId", h.subject_type as "subjectType", h.subject_id::text as "subjectId", h.reason, h.source,
        h.held_by as "heldBy", h.held_dt as "heldDt", coalesce(rb.batch_number, ob.batch_number, fg.batch_number) as "number"
        from inventory.lot_hold h
        left join inventory.rm_batch_master rb on h.subject_type = 'RM_LOT' and rb.rm_batch_id = h.subject_id
        left join production.oil_batch_master ob on h.subject_type = 'OIL_BATCH' and ob.oil_batch_id = h.subject_id
        left join packaging.finished_good_batch_master fg on h.subject_type = 'FG_BATCH' and fg.finished_good_batch_id = h.subject_id
       where h.released_dt is null order by h.held_dt desc limit 500`;
    return { items: rows, nextCursor: null };
  }

  async hold(body: Row, principal: AuthPrincipal) {
    const type: LotHoldSubject | null = body.subjectType === 'OIL_BATCH' ? 'OIL_BATCH' : body.subjectType === 'RM_LOT' ? 'RM_LOT' : body.subjectType === 'FG_BATCH' ? 'FG_BATCH' : null;
    const reason = String(body.reason ?? '').trim();
    if (!type || !body.subjectId) throw new BadRequestException('Name the raw lot or batch to hold.');
    if (!reason) throw new BadRequestException('Say why it is held.');
    const id = type === 'RM_LOT' ? await this.rmLotId(String(body.subjectId)) : type === 'FG_BATCH' ? await resolveFgLot(this.sql, body.subjectId) : String(body.subjectId);
    const exists = type === 'RM_LOT'
      ? await this.sql`select 1 from inventory.rm_batch_master where rm_batch_id = ${id}`
      : type === 'FG_BATCH' ? [{}]
      : await this.sql`select 1 from production.oil_batch_master where oil_batch_id = ${id}`;
    if (!exists.length) throw new NotFoundException('Not found.');
    // FA-2: the hold and the fact that tells RAC OS commit together.
    await this.sql.begin((tx) => holdSubject(tx, type, id, reason, 'MANUAL', principal.userId));
    return (await this.sql`select lot_hold_id::text as "lotHoldId", reason from inventory.lot_hold where subject_type = ${type} and subject_id = ${id} and released_dt is null`)[0];
  }

  async release(lotHoldId: string, body: Row, principal: AuthPrincipal) {
    const reason = String(body.reason ?? '').trim();
    if (!reason) throw new BadRequestException('Say why the hold is lifted, with the evidence.');
    // FA-2: the release and the fact that tells RAC OS commit together.
    return this.sql.begin(async (tx) => {
      const r = await tx`update inventory.lot_hold set released_by = ${principal.userId}, released_dt = now(), release_reason = ${reason}
                          where lot_hold_id = ${lotHoldId} and released_dt is null
                          returning lot_hold_id::text as "lotHoldId", subject_type as "type", subject_id::text as "subjectId", released_dt as "releasedDt"`;
      if (!r[0]) throw new ConflictException('That hold is not active.');
      await emitLotHoldReleased(drizzleExec(tx as unknown as Sql), { lotHoldId: String(r[0].lotHoldId), type: r[0].type as LotHoldSubject,
        subjectId: String(r[0].subjectId), releasedAt: new Date(r[0].releasedDt as string).toISOString() });
      return { lotHoldId: r[0].lotHoldId };
    });
  }

  async recall(ref: string) {
    const rmBatchId = await this.rmLotId(ref);
    // FA-1b / NEW-RP-3: a recall goes back to the supplier's batch, so the trace names the supplier lot and
    // the CoA reference as captured at receipt, or the words the receiver gave for why there was none.
    // Null with no words means nothing was recorded (an old or imported lot); never filled in.
    const lot = (await this.sql`
      select rb.rm_batch_id::text as "rmBatchId", rb.batch_number as "lotNumber", rb.status, rb.expiry_date::text as "expiryDate",
             gm.grn_number as "grnNumber", rb.supplier_lot_ref as "supplierLotRef", rr.supplier_lot_ref_absent_reason as "supplierLotRefAbsentReason",
             rb.certificate_ref as "certificateRef", rr.certificate_ref_absent_reason as "certificateRefAbsentReason"
        from inventory.rm_batch_master rb
        left join inventory.grn_items gi on gi.grn_item_id = rb.grn_item_id
        left join inventory.grn_master gm on gm.grn_id = gi.grn_id
        left join lateral (${receiptReasonsOf(this.sql)}) rr on true
       where rb.rm_batch_id = ${rmBatchId}`)[0];
    if (!lot) throw new NotFoundException('Raw lot not found.');
    const hold = (await this.sql`select lot_hold_id::text as "lotHoldId", reason, held_dt as "heldDt" from inventory.lot_hold where subject_type = 'RM_LOT' and subject_id = ${rmBatchId} and released_dt is null`)[0] ?? null;
    const batches = await this.sql`
      with used as (
        select distinct ob.oil_batch_id, 'ISSUED' as via from inventory.inventory_batch ib
          join production.material_issue_item mii on mii.inventory_batch_id = ib.inventory_batch_id
          join production.material_issue mi on mi.material_issue_id = mii.material_issue_id
          join production.oil_batch_master ob on ob.production_order_id = mi.production_order_id
         where ib.rm_batch_id = ${rmBatchId}
        union
        select distinct g.oil_batch_id, coalesce(g.relationship_type, 'GENEALOGY') from inventory.batch_genealogy_history g
         where g.rm_batch_id = ${rmBatchId} and g.oil_batch_id is not null)
      select ob.oil_batch_id::text as "oilBatchId", ob.batch_number as "batchNumber", ob.status, string_agg(distinct u.via, ', ') as via,
             exists (select 1 from inventory.lot_hold h where h.subject_type = 'OIL_BATCH' and h.subject_id = ob.oil_batch_id and h.released_dt is null) as held
        from used u join production.oil_batch_master ob on ob.oil_batch_id = u.oil_batch_id
       group by ob.oil_batch_id, ob.batch_number, ob.status order by ob.batch_number`;
    const oilIds = batches.map((b) => String(b.oilBatchId));
    const fg = oilIds.length ? await this.sql`
      select distinct fg.finished_good_batch_id::text as "finishedGoodBatchId", fg.batch_number as "batchNumber", fg.status, po.oil_batch_id::text as "oilBatchId"
        from packaging.finished_good_batch_master fg join packaging.package_order po on po.package_order_id = fg.package_order_id
       where po.oil_batch_id = any(${oilIds}::uuid[])
      union
      select distinct fg.finished_good_batch_id::text, fg.batch_number, fg.status, g.oil_batch_id::text
        from inventory.batch_genealogy_history g join packaging.finished_good_batch_master fg on fg.finished_good_batch_id = g.finished_good_batch_id
       where g.oil_batch_id = any(${oilIds}::uuid[]) or g.rm_batch_id = ${rmBatchId}` : [];
    const fgIds = fg.map((f) => String(f.finishedGoodBatchId));
    const shipped = fgIds.length ? await this.sql`
      select dm.dispatch_id::text as "dispatchId", dm.dispatch_date::text as "dispatchDate", dm.status, so.so_number as "salesOrderNumber", so.sales_order_id::text as "salesOrderId",
             so.customer_id::text as "customerId", di.finished_good_batch_id::text as "finishedGoodBatchId", di.dispatched_qty::text as "dispatchedQty"
        from sales.dispatch_items di join sales.dispatch_master dm on dm.dispatch_id = di.dispatch_id
        left join sales.sales_order so on so.sales_order_id = dm.sales_order_id
       where di.finished_good_batch_id = any(${fgIds}::uuid[]) order by dm.dispatch_date desc nulls last` : [];
    return { lot, hold, batches, finishedGoods: fg, shippedOrders: shipped };
  }

  /**
   * FA-3: a drum came without its CoA and the receiver said why (FA-1). When the vendor sends it, QC or
   * purchase records its reference here: once (a CoA already on file is never overwritten; a wrong one is
   * a correction for a person with the database, not a second click), audited, and the lot is no longer
   * "CoA owed" on the Test queue or in Ruh. The reference is what the paper says; nothing is derived.
   */
  async recordCoa(ref: string, body: Row, principal: AuthPrincipal) {
    const rmBatchId = await this.rmLotId(ref);
    const certificateRef = typeof body.certificateRef === 'string' ? body.certificateRef.trim().slice(0, 100) : '';
    if (!certificateRef) throw new BadRequestException('Type the CoA reference as printed on the certificate.');
    return this.sql.begin(async (tx) => {
      const [b] = await tx`select batch_number, certificate_ref from inventory.rm_batch_master where rm_batch_id = ${rmBatchId} for update`;
      if (!b) throw new NotFoundException('Raw lot not found.');
      if (b.certificate_ref) throw new ConflictException(`This lot already has a CoA on file (${String(b.certificate_ref)}).`);
      await tx`update inventory.rm_batch_master set certificate_ref = ${certificateRef}, updated_dt = now(), updated_by = ${principal.userId} where rm_batch_id = ${rmBatchId}`;
      await tx`insert into platform.audit_events (actor_id, action, entity_type, entity_id, before, after)
               values (${principal.userId}::uuid, 'raw_lot.coa_recorded', 'rm_batch', ${rmBatchId}::uuid, ${JSON.stringify({ certificateRef: null })}::jsonb,
                       ${JSON.stringify({ certificateRef, lotNumber: b.batch_number ?? null })}::jsonb)`;
      return { rmBatchId, lotNumber: (b.batch_number as string | null) ?? null, certificateRef };
    });
  }

  async putawayLabel(ref: string, body: Row, principal: AuthPrincipal) {
    const rmBatchId = await this.rmLotId(ref);
    const bin = await this.binRef(body.storageLocationId);
    const label = await this.sql.begin(async (tx) => {
      const b = (await tx`select rb.rm_batch_id::text as id, rb.batch_number, rb.status, rb.expiry_date::text as expiry, rb.received_qty::text as qty, u.uom_code,
                                 rb.storage_location_id::text as loc, fc.number as floor_number, ff.colour_name, ff.colour_hex, ff.initial, (rb.created_dt at time zone 'Asia/Kolkata')::date::text as received,
                                 nullif(btrim(rb.supplier_lot_ref), '') as supplier_lot
                            from inventory.rm_batch_master rb
                            left join platform.uom_master u on u.uom_id = rb.uom_id
                            left join masterdata.floor_code fc on fc.material_id = rb.material_id
                            left join masterdata.floor_family_colour ff on ff.family_code = fc.family_code
                           where rb.rm_batch_id = ${rmBatchId} for update of rb`)[0];
      if (!b) throw new NotFoundException('Raw lot not found.');
      const st = String(b.status ?? '').toUpperCase();
      if (st === 'QUARANTINE' || st === 'REJECTED') throw new ConflictException(st === 'QUARANTINE' ? 'This lot is still in quarantine: it is put away after incoming QC passes.' : 'This lot was rejected; it is not put away.');
      if ((await tx`select 1 from inventory.lot_hold where subject_type = 'RM_LOT' and subject_id = ${rmBatchId} and released_dt is null`).length) throw new ConflictException('This lot is on hold.');
      // FLOOR-QC-IN-1: not quarantined is not the same as released. A lot recorded ACTIVE with no
      // inspection at all printed a putaway label; the label goes on only after QC accepts the lot.
      // FLOOR-QC-IN-1-LEGACY: a pre-sample-rule LEGACY_RELEASE is a release too (inventory.rm_lot_qc_result).
      const [qc] = await tx`select r from (select inventory.rm_lot_qc_result(${rmBatchId}::uuid) as r) x where r is not null`;
      if (!qc || !['ACCEPT', 'PASS', 'LEGACY_RELEASE'].includes(String(qc.r))) throw new ConflictException(`This lot is not released by QC (${qc ? `latest result ${qc.r || 'none'}` : 'no QC result on file'}): it is put away after incoming QC accepts it.`);
      if (b.expiry && String(b.expiry) < indiaDay()) throw new ConflictException('This lot is past its expiry: QC must retest and re-date it first.');
      const lastLoc = (await tx`select storage_location_id::text as loc from inventory.raw_lot_label where rm_batch_id = ${rmBatchId} order by printed_dt desc limit 1`)[0]?.loc as string | undefined;
      const loc = bin?.id ?? (b.loc as string) ?? lastLoc ?? null;
      if (!loc) throw new BadRequestException('Scan the bin first: the label carries where the lot sits.');
      const binCode = bin?.code ?? ((await tx`select storage_location_code as code from location.storage_location_master where storage_location_id = ${loc}::uuid
                                        union all select bin_code from location.bin_master where bin_id = ${loc}::uuid limit 1`)[0]?.code as string | undefined) ?? null;
      const prev = Number((await tx`select count(*)::int as n from inventory.raw_lot_label where rm_batch_id = ${rmBatchId}`)[0]!.n);
      // SCAN-10: a second label is a REPRINT; it needs a reason, kept with the label row.
      const reprintReason = typeof body.reprintReason === 'string' ? body.reprintReason.trim().slice(0, 300) : '';
      if (prev > 0 && !reprintReason) throw new BadRequestException('This lot already has a label: a reprint needs a reason (it is logged with your name).');
      // SCAN-5: the label's scan code is the lot's opaque L- id (what pick and scan-resolve read), minted
      // once per stock row. A lot with no stock row yet keeps its RM batch number as the code.
      const [ib] = await tx`select inventory_batch_id::text as id from inventory.inventory_batch where rm_batch_id = ${rmBatchId} order by created_dt nulls last limit 1`;
      // The lot is where it was put: the label said the bin and the stock row did not, so the picker was never
      // sent to it. A split-off part has its own label and its own bin; this moves only the lot being labelled.
      if (ib && bin?.floor) await tx`update inventory.inventory_batch set storage_location_id = ${bin.id}, updated_dt = now(), updated_by = ${principal.userId}
                                      where inventory_batch_id = ${ib.id as string} and storage_location_id is distinct from ${bin.id}::uuid`;
      const barcode = ib && this.codes ? await this.codes.lotBarcode(String(ib.id), principal) : null;
      const payload = {
        lotId: String(b.batch_number), barcode, floorCode: b.colour_name ? codeText(String(b.colour_name), Number(b.floor_number)) : null,
        // FLOOR-FAULTS: this read the shop's alias (rm_alias), which no kiosk shows, so the drum said "Code —"
        // while the picker was sent to a colour. Null when the material has no floor code; both prints say so.
        colourName: (b.colour_name as string | null) ?? null, colourHex: (b.colour_hex as string | null) ?? null, initial: (b.initial as string | null) ?? null,
        qty: b.qty, uom: b.uom_code ?? null, expiry: b.expiry ?? null,
        // RP-LBL-SUP: the supplier's own lot number, as captured at receipt (FA-1), so a supplier recall
        // that names it finds the drum on the rack. Null when none is on file: the label then prints no
        // supplier-lot line at all, never a placeholder and never our batch number standing in for it.
        supplierLot: (b.supplier_lot as string | null) ?? null,
        received: b.received, storageLocationId: loc, binCode, hazard: HAZARD_PENDING, reprint: prev > 0, ...(prev > 0 ? { reprintReason } : {}),
      };
      await tx`insert into inventory.raw_lot_label (rm_batch_id, storage_location_id, payload, reprint, printed_by) values (${rmBatchId}, ${loc}, ${JSON.stringify(payload)}::jsonb, ${prev > 0}, ${principal.userId})`;
      return payload;
    });
    // FLOOR-FIX-2: the label is QUEUED to the print agent (plan §4, "Scan the bin -> raw-lot label
    // printed"). It used to be logged and never reach a printer. One `code` drives both the QR and the
    // Code 128 (label-render.js), so the two can never disagree; it is the opaque L- id the picker scans.
    // Queued after the label row commits: a print failure parks the job and raises an alert, it never
    // undoes the putaway record.
    if (!this.print) return { ...label, printJobId: null as string | null, printStatus: null as string | null };
    const station = typeof body.station === 'string' && body.station.trim() ? body.station.trim().slice(0, 60) : 'Warehouse';
    const code = label.barcode ?? label.lotId;
    const job = await this.print.enqueue({
      station, labelKind: 'raw_lot', subjectRef: code,
      content: {
        brand: 'RESEARCH-LED AROMA WORKS',
        title: label.floorCode ?? NO_CODE_YET,
        lines: [
          ['Colour', label.colourName ? `${label.colourName} (${label.initial})` : null],
          ['Lot', label.lotId], ['Supplier lot', label.supplierLot], ['Qty', label.qty == null ? null : `${label.qty}${label.uom ? ' ' + label.uom : ''}`],
          ['Expiry', label.expiry], ['Bin', label.binCode], ['Received', label.received as string | null], ['Hazard', label.hazard],
        ],
        code,
        reprint: label.reprint,
      },
    }, principal);
    return { ...label, printJobId: job.printJobId as string | null, printStatus: job.status as string | null };
  }
}
