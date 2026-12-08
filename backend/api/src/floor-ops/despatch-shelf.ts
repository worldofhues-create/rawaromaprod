/**
 * C28 — the ready-for-despatch shelf. A packed shipment is scanned onto a shelf location (a rack or bin
 * on file) before Logistics picks it up; Logistics sees where it stands and refuses to check cartons of a
 * shipment that was not put on the shelf after it was last packed (a carton sent back to packing is
 * re-packed, so it goes back on the shelf too).
 *
 * Pure SQL over the caller's client or transaction.
 */
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import type { Sql, TransactionSql } from 'postgres';
import { uuidv7 } from '@core/data-kernel';
import { scanCode } from '../floor/scan-code.js';
import { handoffMethod, MIN_TYPED_REASON } from '../floor/handoff.js';

type Q = Sql | TransactionSql;

/** Statuses a shipment holds while it waits on the shelf. */
export const ON_SHELF_STATUSES = ['PACKED', 'DOCS_READY', 'AWB_ASSIGNED', 'HOLD'];

/** The shipment's shelf location since it was last packed, or null. */
export async function shelfOf(q: Q, shipmentId: string) {
  const [r] = await q<{ location_code: string; method: string; put_at: string; put_by: string }[]>`
    select p.location_code, p.method, p.put_at::text, p.put_by from sales.despatch_shelf_put p
      join sales.shipment s on s.shipment_id = p.shipment_id
     where p.shipment_id = ${shipmentId}::uuid and (s.packed_at is null or p.put_at >= s.packed_at)
     order by p.put_at desc, p.despatch_shelf_put_id desc limit 1`;
  return r ? { location: r.location_code, method: r.method, putAt: r.put_at, putBy: r.put_by } : null;
}

export async function assertOnShelf(q: Q, shipmentId: string, shipmentNo: string) {
  if (await shelfOf(q, shipmentId)) return;
  throw new ConflictException(`${shipmentNo} is not on the despatch shelf. Packing puts it there first: scan the shelf location at the packing station.`);
}

/** A rack or bin on file (not INACTIVE), by its code. */
export async function locationOnFile(q: Q, code: string): Promise<string | null> {
  const [w] = await q<{ code: string }[]>`
    select rack_code as code from location.rack_master where upper(rack_code) = upper(${code}) and coalesce(upper(status), 'ACTIVE') <> 'INACTIVE'
    union all
    select bin_code as code from location.bin_master where upper(bin_code) = upper(${code}) and coalesce(upper(status), 'ACTIVE') <> 'INACTIVE'
    limit 1`;
  return w?.code ?? null;
}

/** Puts a packed shipment on the despatch shelf (or moves it). A typed location carries a reason. */
export async function putOnShelf(tx: Q, shipmentId: string, body: { location?: unknown; source?: unknown; reason?: unknown }, by: string) {
  const loc = scanCode(body?.location);
  if (!loc) throw new BadRequestException('Scan the shelf location label.');
  const method = handoffMethod(body?.source);
  const reason = String(body?.reason ?? '').trim().slice(0, 300);
  if (method === 'TYPED' && reason.replace(/\s/g, '').length < MIN_TYPED_REASON) {
    throw new BadRequestException('A typed location needs a reason (at least 8 characters): why could the label not be scanned?');
  }
  const [s] = await tx<{ shipment_no: string; status: string }[]>`select shipment_no, status from sales.shipment where shipment_id = ${shipmentId}::uuid for update`;
  if (!s) throw new NotFoundException('That shipment was not found.');
  if (!ON_SHELF_STATUSES.includes(s.status)) throw new ConflictException(`${s.shipment_no} is ${s.status}. Only a packed shipment goes on the despatch shelf.`);
  const where = await locationOnFile(tx, loc);
  if (!where) throw new NotFoundException(`No rack or bin ${loc} on file. Scan a shelf location label.`);
  const before = await shelfOf(tx, shipmentId);
  const [row] = await tx<{ put_at: string }[]>`
    insert into sales.despatch_shelf_put (despatch_shelf_put_id, shipment_id, location_code, method, reason, put_by)
    values (${uuidv7()}, ${shipmentId}::uuid, ${where}, ${method}, ${method === 'TYPED' ? reason : null}, ${by}) returning put_at::text`;
  return { shipmentId, shipmentNo: s.shipment_no, location: where, method, putAt: row!.put_at, movedFrom: before?.location ?? null };
}
