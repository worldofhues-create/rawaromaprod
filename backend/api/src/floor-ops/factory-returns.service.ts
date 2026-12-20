/**
 * C25f — a customer return at the factory: the owner's flow in reverse.
 *
 *   RAC OS authorises the return -> bridge `customer.return.authorised` (bridge/importer.service.ts writes
 *   sales.factory_return + lines) -> the parcel arrives: RECEIVED by scanning the return number or its
 *   waybill -> each line is inspected: the lot label on the container is read, and the line goes to
 *   RESTOCK, QUARANTINE or SCRAP. Every step is one append-only row in sales.factory_return_event and one
 *   platform.audit_events row, and prints its label (paired printer, else the browser).
 *
 * The stock ledger: RESTOCK writes a contra row to packaging.finished_goods_batch_consumption
 * (consumed_qty negative, status RETURN_RESTOCK), so every reader of FG availability sees it back. It is
 * refused, fail closed, when the lot is not identified, is not one we made, did not pass packaging QC,
 * has no unit on file the quantity converts into, or would come back more than ever left it.
 * QUARANTINE and SCRAP need a reason and leave availability as it is.
 */
import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { PG_CLIENT, type AuthPrincipal } from '@core/backend-kernel';
import { uuidv7 } from '@core/data-kernel';
import type { Sql, TransactionSql } from 'postgres';
import { PrintService } from './print.service.js';
import { scanCode } from '../floor/scan-code.js';
import { handoffMethod, MIN_TYPED_REASON } from '../floor/handoff.js';
import { convertQty } from '../bridge/quantity.js';

export const RETURNS_STATION = 'Returns';
export const RETURN_OUTCOMES = ['RESTOCK', 'QUARANTINE', 'SCRAP'] as const;
export type ReturnOutcome = (typeof RETURN_OUTCOMES)[number];
const enough = (r: string) => r.replace(/\s/g, '').length >= MIN_TYPED_REASON;

@Injectable()
export class FactoryReturnsService {
  constructor(@Inject(PG_CLIENT) private readonly sql: Sql, private readonly print: PrintService) {}

  /** Returns with their lines and steps; state AWAITING (not received), RECEIVED, or DONE (every line decided). */
  async list() {
    const rets = await this.sql<{ return_id: string; return_number: string; order_ref: string | null; awb: string | null; carrier: string | null; authorised_at: string | null; created_at: string }[]>`
      select return_id::text, return_number, order_ref, awb, carrier, authorised_at::text, created_at::text from sales.factory_return order by created_at desc limit 200`;
    const out = [];
    for (const r of rets) out.push(await this.shape(this.sql, r));
    return out;
  }

  async get(returnId: string) {
    const [r] = await this.sql<{ return_id: string; return_number: string; order_ref: string | null; awb: string | null; carrier: string | null; authorised_at: string | null; created_at: string }[]>`
      select return_id::text, return_number, order_ref, awb, carrier, authorised_at::text, created_at::text from sales.factory_return where return_id = ${returnId}::uuid`;
    if (!r) throw new NotFoundException('That return was not found.');
    return this.shape(this.sql, r);
  }

  private async shape(q: Sql | TransactionSql, r: { return_id: string; return_number: string; order_ref: string | null; awb: string | null; carrier: string | null; authorised_at: string | null; created_at: string }) {
    const lines = await q<{ return_line_id: string; seq: number; line_ref: string; sku: string | null; lot_ref: string | null; qty: string; uom: string }[]>`
      select return_line_id::text, seq, line_ref, sku, lot_ref, qty::text, uom from sales.factory_return_line where return_id = ${r.return_id}::uuid order by seq`;
    const ev = await q<{ return_line_id: string | null; kind: string; code: string; method: string; reason: string | null; qty: string | null; at_by: string; at: string }[]>`
      select return_line_id::text, kind, code, method, reason, qty::text, at_by, at::text from sales.factory_return_event where return_id = ${r.return_id}::uuid order by at`;
    const received = ev.find((e) => e.kind === 'RECEIVED') ?? null;
    const shapedLines = lines.map((l) => {
      const o = ev.find((e) => e.return_line_id === l.return_line_id && e.kind !== 'RECEIVED') ?? null;
      return {
        returnLineId: l.return_line_id, seq: l.seq, code: `${r.return_number}-L${l.seq}`, lineRef: l.line_ref, sku: l.sku,
        lotRef: l.lot_ref, qty: l.qty, uom: l.uom,
        outcome: o ? { kind: o.kind, lot: o.code, method: o.method, reason: o.reason, qty: o.qty, by: o.at_by, at: o.at } : null,
      };
    });
    return {
      returnId: r.return_id, returnNumber: r.return_number, orderRef: r.order_ref, awb: r.awb, carrier: r.carrier,
      authorisedAt: r.authorised_at, createdAt: r.created_at,
      state: !received ? 'AWAITING' : shapedLines.every((l) => l.outcome) ? 'DONE' : 'RECEIVED',
      received: received ? { code: received.code, method: received.method, reason: received.reason, by: received.at_by, at: received.at } : null,
      lines: shapedLines,
    };
  }

  /** The parcel is at the factory: scan its return number or its waybill. A typed code carries a reason. */
  async receive(body: { code?: unknown; source?: unknown; reason?: unknown; station?: unknown }, p: AuthPrincipal) {
    const code = scanCode(body?.code);
    if (!code) throw new BadRequestException('Scan the return number or the return waybill on the parcel.');
    const method = handoffMethod(body?.source);
    const reason = String(body?.reason ?? '').trim().slice(0, 300);
    if (method === 'TYPED' && !enough(reason)) throw new BadRequestException('A typed code needs a reason (at least 8 characters): why could the label not be scanned?');
    const station = typeof body?.station === 'string' && body.station.trim() ? body.station.trim().slice(0, 80) : RETURNS_STATION;
    const r = await this.sql.begin(async (tx) => {
      const [ret] = await tx<{ return_id: string; return_number: string; order_ref: string | null; awb: string | null }[]>`
        select return_id::text, return_number, order_ref, awb from sales.factory_return
         where upper(return_number) = upper(${code}) or upper(coalesce(awb, '')) = upper(${code}) for update`;
      if (!ret) throw new NotFoundException(`No authorised return ${code}. A parcel with no authorised return is not received here: set it aside and ask the office.`);
      const [done] = await tx`select 1 from sales.factory_return_event where return_id = ${ret.return_id}::uuid and kind = 'RECEIVED'`;
      if (done) throw new ConflictException(`${ret.return_number} is already received.`);
      await tx`insert into sales.factory_return_event (factory_return_event_id, return_id, kind, code, method, reason, at_by)
               values (${uuidv7()}, ${ret.return_id}::uuid, 'RECEIVED', ${code}, ${method}, ${method === 'TYPED' ? reason : null}, ${p.userId})`;
      await this.audit(tx, p, 'return.received', ret.return_id, { returnNumber: ret.return_number, code, method, reason: method === 'TYPED' ? reason : null });
      return ret;
    });
    const label = await this.print.enqueue({ station, labelKind: 'return_received', subjectRef: r.return_number, content: {
      brand: 'RESEARCH-LED AROMA WORKS', title: 'RETURN RECEIVED', code: r.return_number,
      lines: [['Return', r.return_number], ['Order', r.order_ref ?? '—'], ['Waybill', r.awb ?? '—'], ['Next', 'Inspect each line']],
    } }, p);
    return { ...(await this.get(r.return_id)), label };
  }

  /**
   * One line's outcome. The lot label on the container is read (`lot`); a typed lot needs a reason. RESTOCK
   * puts the goods back into the lot's availability; QUARANTINE and SCRAP need a reason.
   */
  async inspect(returnLineId: string, body: { outcome?: unknown; lot?: unknown; source?: unknown; reason?: unknown; station?: unknown }, p: AuthPrincipal) {
    const outcome = String(body?.outcome ?? '').toUpperCase() as ReturnOutcome;
    if (!(RETURN_OUTCOMES as readonly string[]).includes(outcome)) throw new BadRequestException('The outcome is RESTOCK, QUARANTINE or SCRAP.');
    const lot = body?.lot == null || body.lot === '' ? '' : scanCode(body.lot);
    const method = lot ? handoffMethod(body?.source) : 'SCAN';
    const reason = String(body?.reason ?? '').trim().slice(0, 500);
    if (lot && method === 'TYPED' && !enough(reason)) throw new BadRequestException('A typed lot code needs a reason (at least 8 characters): why could the label not be scanned?');
    if (outcome !== 'RESTOCK' && !enough(reason)) throw new BadRequestException(`${outcome === 'SCRAP' ? 'Scrap' : 'Quarantine'} needs a reason (at least 8 characters).`);
    if (outcome === 'RESTOCK' && !lot) throw new BadRequestException('Read the lot label on the container: goods go back into stock only into the lot they came from.');
    const station = typeof body?.station === 'string' && body.station.trim() ? body.station.trim().slice(0, 80) : RETURNS_STATION;

    const done = await this.sql.begin(async (tx) => {
      const [l] = await tx<{ return_id: string; return_number: string; seq: number; lot_ref: string | null; qty: string; uom: string; sku: string | null }[]>`
        select l.return_id::text, r.return_number, l.seq, l.lot_ref, l.qty::text, l.uom, l.sku
          from sales.factory_return_line l join sales.factory_return r on r.return_id = l.return_id
         where l.return_line_id = ${returnLineId}::uuid for update of l`;
      if (!l) throw new NotFoundException('That return line was not found.');
      const lineCode = `${l.return_number}-L${l.seq}`;
      const [rec] = await tx`select 1 from sales.factory_return_event where return_id = ${l.return_id}::uuid and kind = 'RECEIVED'`;
      if (!rec) throw new ConflictException(`${l.return_number} is not received yet. Scan the parcel in first.`);
      const [prior] = await tx<{ kind: string }[]>`select kind from sales.factory_return_event where return_line_id = ${returnLineId}::uuid`;
      if (prior) throw new ConflictException(`${lineCode} is already decided: ${prior.kind}.`);
      if (lot && l.lot_ref && lot.toUpperCase() !== l.lot_ref.toUpperCase()) {
        throw new ConflictException(`This container is lot ${lot}; the return says ${l.lot_ref}. Quarantine it and tell the office.`);
      }
      let fg: { id: string; batch_number: string; uom_code: string | null; qc: string | null } | null = null;
      if (lot) {
        const [f] = await tx<{ id: string; batch_number: string; uom_code: string | null; qc: string | null }[]>`
          select f.finished_good_batch_id::text as id, f.batch_number, u.uom_code,
                 (select upper(coalesce(q.overall_result, '')) from packaging.packaging_qc q where q.finished_good_batch_id = f.finished_good_batch_id order by q.created_dt desc limit 1) as qc
            from packaging.finished_good_batch_master f left join platform.uom_master u on u.uom_id = f.uom_id
           where upper(f.batch_number) = upper(${lot}) limit 1`;
        if (!f) throw new NotFoundException(`No finished lot ${lot} on file. It is not one we made: quarantine it with a reason.`);
        fg = f;
      }
      let qty: number | null = null;
      if (outcome === 'RESTOCK') {
        if (fg!.qc !== 'PASS') throw new ConflictException(`Lot ${fg!.batch_number} did not pass packaging QC, so it does not go back into stock. Quarantine it.`);
        if (!fg!.uom_code) throw new ConflictException(`Lot ${fg!.batch_number} has no unit on file, so the quantity cannot be put back. Quarantine it and ask the office.`);
        qty = convertQty(Number(l.qty), l.uom, fg!.uom_code);
        if (qty === null || !(qty > 0)) throw new ConflictException(`${l.qty} ${l.uom} cannot be expressed in the lot's unit (${fg!.uom_code}). Quarantine it and ask the office.`);
        const [left] = await tx<{ out: string }[]>`
          select (coalesce((select sum(dispatched_qty) from sales.dispatch_items where finished_good_batch_id = ${fg!.id}::uuid), 0)
                + coalesce((select sum(consumed_qty) from packaging.finished_goods_batch_consumption
                             where finished_good_batch_id = ${fg!.id}::uuid and coalesce(status, 'ACTIVE') <> 'CANCELLED'), 0))::text as out`;
        if (qty > Number(left!.out) + 1e-9) {
          throw new ConflictException(`Lot ${fg!.batch_number}: ${qty} ${fg!.uom_code} would come back, more than has left the lot (${Number(left!.out)}). Quarantine it and ask the office.`);
        }
        await tx`insert into packaging.finished_goods_batch_consumption
                   (finished_goods_batch_consumption_id, finished_good_batch_id, consumed_for_document_id, consumed_qty, consumed_dt, status, created_by, updated_by)
                 values (${uuidv7()}, ${fg!.id}::uuid, ${returnLineId}::uuid, ${-qty}, now(), 'RETURN_RESTOCK', ${p.userId}, ${p.userId})`;
      }
      const why = outcome !== 'RESTOCK' || method === 'TYPED' ? reason : null;
      await tx`insert into sales.factory_return_event (factory_return_event_id, return_id, return_line_id, kind, code, method, reason, finished_good_batch_id, qty, at_by)
               values (${uuidv7()}, ${l.return_id}::uuid, ${returnLineId}::uuid, ${outcome}, ${lot || lineCode}, ${method}, ${why},
                       ${fg?.id ?? null}::uuid, ${qty}, ${p.userId})`;
      await this.audit(tx, p, `return.line.${outcome.toLowerCase()}`, l.return_id, { returnNumber: l.return_number, line: l.seq, lot: lot || null, method, reason: why, qty, uom: fg?.uom_code ?? null });
      return { lineCode, returnId: l.return_id, returnNumber: l.return_number, lot: fg?.batch_number ?? null, qty, uom: fg?.uom_code ?? l.uom, lineQty: `${l.qty} ${l.uom}`, why };
    });
    const label = await this.print.enqueue({ station, labelKind: `return_${outcome.toLowerCase()}`, subjectRef: done.lineCode, content: {
      brand: 'RESEARCH-LED AROMA WORKS', title: `RETURN ${outcome}`, code: done.lineCode,
      lines: [['Return', done.returnNumber], ['Lot', done.lot ?? 'Not identified'], ['Qty', done.lineQty]].concat(done.why ? [['Reason', done.why.slice(0, 60)]] : []) as [string, string][],
    } }, p);
    return { outcome, line: done.lineCode, lot: done.lot, restockedQty: done.qty, uom: done.uom, label, return: await this.get(done.returnId) };
  }

  private async audit(tx: TransactionSql, p: AuthPrincipal, action: string, returnId: string, after: Record<string, unknown>) {
    await tx`insert into platform.audit_events (actor_id, action, entity_type, entity_id, after)
             values (${p.userId}::uuid, ${action}, 'factory_return', ${returnId}::uuid, ${JSON.stringify(after)}::jsonb)`;
  }
}
