/**
 * FA-4 -- a raw lot past (or near) its expiry is retested by QC and re-dated, by two people.
 *
 * Put-away refuses a lot past its expiry ("QC must retest and re-date it first") and nothing could
 * re-date one, so good stock was stranded. Now:
 *   propose   QC gives the new expiry (after today, a real date) and the evidence (the retest that
 *             supports it: report number, result). One open proposal per lot. Nothing changes yet.
 *   approve   a SECOND person (never the proposer; the table checks it too) approves: the lot's
 *             expiry_date becomes the new date, audited (platform.audit_events raw_lot.redated, old
 *             and new date, the evidence, both people). The raw-lot label is then reprinted (a
 *             reprint with a reason) and prints the new date.
 *   refuse    the second person turns it down with a reason; the lot keeps its date.
 * The date is always a person's, from evidence: the system never works one out (no shelf-life sum).
 */
import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { Sql } from 'postgres';
import { PG_CLIENT, type AuthPrincipal } from '@core/backend-kernel';
import { resolveRmLot } from './lot-trace.service.js';

type Row = Record<string, unknown>;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
/** Today in India (the plant's calendar), as YYYY-MM-DD. */
const todayIndia = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
function realDate(v: unknown): string | null {
  if (typeof v !== 'string' || !ISO_DATE.test(v)) return null;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v ? v : null;
}
const shape = (r: Row) => ({
  retestId: String(r.rm_lot_retest_id), rmBatchId: String(r.rm_batch_id), oldExpiry: (r.old_expiry as string | null) ?? null,
  newExpiry: String(r.new_expiry), evidence: String(r.evidence), status: String(r.status), proposedBy: String(r.proposed_by),
  proposedDt: r.proposed_dt, decidedBy: (r.decided_by as string | null) ?? null, decidedDt: r.decided_dt ?? null, refuseReason: (r.refuse_reason as string | null) ?? null,
});

@Injectable()
export class RawLotRetestService {
  constructor(@Inject(PG_CLIENT) private readonly sql: Sql) {}

  async propose(ref: string, body: Row, principal: AuthPrincipal) {
    const rmBatchId = await resolveRmLot(this.sql, ref);
    const evidence = typeof body.evidence === 'string' ? body.evidence.trim().slice(0, 1000) : '';
    if (!evidence) throw new BadRequestException('Give the evidence for the new date: the retest report and its result.');
    const newExpiry = realDate(body.newExpiry);
    if (!newExpiry) throw new BadRequestException('The new expiry is a date, like 2027-06-30.');
    if (newExpiry <= todayIndia()) throw new BadRequestException('The new expiry must be after today.');
    return this.sql.begin(async (tx) => {
      const [b] = await tx`select status, expiry_date::text as expiry from inventory.rm_batch_master where rm_batch_id = ${rmBatchId} for update`;
      if (!b) throw new NotFoundException('Raw lot not found.');
      if (String(b.status ?? '').toUpperCase() === 'REJECTED') throw new ConflictException('This lot was rejected; it is not re-dated.');
      if (b.expiry === newExpiry) throw new BadRequestException('That is the date the lot already has.');
      const [open] = await tx`select 1 from inventory.rm_lot_retest where rm_batch_id = ${rmBatchId} and status = 'PROPOSED'`;
      if (open) throw new ConflictException('A re-date for this lot is already waiting for a second person.');
      const [r] = await tx`insert into inventory.rm_lot_retest (rm_batch_id, old_expiry, new_expiry, evidence, proposed_by)
                           values (${rmBatchId}, ${(b.expiry as string | null) ?? null}, ${newExpiry}, ${evidence}, ${principal.userId}) returning *`;
      return shape(r!);
    });
  }

  private async lockOpen(tx: Sql, retestId: string) {
    const [r] = await tx`select * from inventory.rm_lot_retest where rm_lot_retest_id = ${retestId}::uuid for update`;
    if (!r) throw new NotFoundException('No such re-date.');
    if (r.status !== 'PROPOSED') throw new ConflictException('This re-date is not waiting for a decision.');
    return r;
  }

  async approve(retestId: string, principal: AuthPrincipal) {
    return this.sql.begin(async (tx) => {
      const r = await this.lockOpen(tx as unknown as Sql, retestId);
      if (r.proposed_by === principal.userId) throw new ForbiddenException('A second person approves a re-date: not the person who proposed it.');
      const [b] = await tx`select batch_number, expiry_date::text as expiry from inventory.rm_batch_master where rm_batch_id = ${r.rm_batch_id as string} for update`;
      await tx`update inventory.rm_batch_master set expiry_date = ${r.new_expiry as string}::date, updated_dt = now(), updated_by = ${principal.userId} where rm_batch_id = ${r.rm_batch_id as string}`;
      const [u] = await tx`update inventory.rm_lot_retest set status = 'APPROVED', decided_by = ${principal.userId}, decided_dt = now() where rm_lot_retest_id = ${retestId}::uuid returning *`;
      await tx`insert into platform.audit_events (actor_id, action, entity_type, entity_id, before, after)
               values (${principal.userId}::uuid, 'raw_lot.redated', 'rm_batch', ${r.rm_batch_id as string}::uuid,
                       ${JSON.stringify({ expiry: b?.expiry ?? null })}::jsonb,
                       ${JSON.stringify({ expiry: r.new_expiry, evidence: r.evidence, proposedBy: r.proposed_by, lotNumber: b?.batch_number ?? null, retestId })}::jsonb)`;
      return { ...shape(u!), lotNumber: (b?.batch_number as string | null) ?? null, relabel: 'Reprint the raw-lot label: it prints the new date.' };
    });
  }

  async refuse(retestId: string, body: Row, principal: AuthPrincipal) {
    const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 500) : '';
    if (!reason) throw new BadRequestException('Give the reason the re-date is refused.');
    return this.sql.begin(async (tx) => {
      const r = await this.lockOpen(tx as unknown as Sql, retestId);
      if (r.proposed_by === principal.userId) throw new ForbiddenException('A second person decides a re-date: not the person who proposed it.');
      const [u] = await tx`update inventory.rm_lot_retest set status = 'REFUSED', decided_by = ${principal.userId}, decided_dt = now(), refuse_reason = ${reason}
                            where rm_lot_retest_id = ${retestId}::uuid returning *`;
      return shape(u!);
    });
  }

  /** The open proposal for a lot (or null) and its last few decisions. */
  async forLot(ref: string) {
    const rmBatchId = await resolveRmLot(this.sql, ref);
    const rows = await this.sql`select * from inventory.rm_lot_retest where rm_batch_id = ${rmBatchId} order by proposed_dt desc limit 10`;
    const all = rows.map(shape);
    return { rmBatchId, pending: all.find((x) => x.status === 'PROPOSED') ?? null, history: all.filter((x) => x.status !== 'PROPOSED') };
  }
}
