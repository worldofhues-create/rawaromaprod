/**
 * C25d — the blending station and the QC 1 rack.
 *
 *   BlendService   after Mix the batch goes to the blending machine. The station reads the MIXED label
 *                  (C31 (b): a typed code needs a reason), records the start (who, when, which station),
 *                  then the end, and the end prints the READY FOR QC label. QC 1 refuses a floor batch
 *                  until its blend has ended (floor/blend-gate.ts).
 *   QcRackService  after QC 1 approves, QC reads the batch's label and scans a rack location, like a
 *                  put-away. Each put is a row (a move is a new row) and prints the rack label. The
 *                  maceration row on the Floor board then says "Day 23 of 45 · rack R3".
 *
 * Labels go through PrintService: a printer paired at the station prints it; with none the station
 * prints the same template in the browser. Every step names the person and the time.
 */
import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { PG_CLIENT, type AuthPrincipal } from '@core/backend-kernel';
import { uuidv7 } from '@core/data-kernel';
import type { Sql } from 'postgres';
import { PrintService } from './print.service.js';
import { handoffMethod, recordHandoff, MIN_TYPED_REASON } from '../floor/handoff.js';
import { currentRack, floorReadiness } from '../floor/blend-gate.js';
import { scanCode } from '../floor/scan-code.js';

export const BLEND_STATION = 'Blending';
export const QC_RACK_STATION = 'QC';

const stationOf = (v: unknown, dflt: string) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 80) : dflt);

interface MixedBatch { floor_job_id: string; job_no: string; batch_no: string; oil_batch_id: string }

@Injectable()
export class BlendService {
  constructor(@Inject(PG_CLIENT) private readonly sql: Sql, private readonly print: PrintService) {}

  /** Batches off the mixer that have not finished blending, oldest first. */
  async queue() {
    const rows = await this.sql<{ job_no: string; batch_no: string; oil_batch_id: string; mixed_dt: string | null; station: string | null; started_at: string | null; started_by: string | null }[]>`
      select j.job_no, j.batch_no, j.oil_batch_id::text, j.mixed_dt::text, b.station, b.started_at::text, b.started_by
        from production.floor_job j left join production.floor_blend b on b.oil_batch_id = j.oil_batch_id
       where j.stage = 'DONE' and j.oil_batch_id is not null and j.batch_no is not null and b.ended_at is null
       order by j.mixed_dt nulls last, j.created_dt limit 200`;
    return rows.map((r) => ({ jobNo: r.job_no, batchNo: r.batch_no, oilBatchId: r.oil_batch_id, mixedAt: r.mixed_dt,
      blending: r.started_at ? { station: r.station, startedAt: r.started_at, startedBy: r.started_by } : null }));
  }

  private async mixedBatch(q: Sql, batchNo: string, lock = false): Promise<MixedBatch> {
    const [j] = lock
      ? await q<MixedBatch[]>`select floor_job_id::text, job_no, batch_no, oil_batch_id::text from production.floor_job
                               where upper(batch_no) = upper(${batchNo}) and oil_batch_id is not null for update`
      : await q<MixedBatch[]>`select floor_job_id::text, job_no, batch_no, oil_batch_id::text from production.floor_job
                               where upper(batch_no) = upper(${batchNo}) and oil_batch_id is not null`;
    if (!j) throw new NotFoundException(`No mixed batch answers to ${batchNo}.`);
    return j;
  }

  /** Read the MIXED label and start the blend. */
  async start(body: { code?: unknown; source?: unknown; reason?: unknown; station?: unknown }, principal: AuthPrincipal) {
    const code = scanCode(body.code);
    if (!code) throw new BadRequestException('Scan the MIXED label on the batch.');
    const station = stationOf(body.station, BLEND_STATION);
    return this.sql.begin(async (tx) => {
      const j = await this.mixedBatch(tx as unknown as Sql, code, true);
      const [b] = await tx<{ ended_at: string | null; started_by: string }[]>`select ended_at::text, started_by from production.floor_blend where oil_batch_id = ${j.oil_batch_id}`;
      if (b?.ended_at) throw new ConflictException(`${j.batch_no} is already blended. It goes to QC 1.`);
      if (b) throw new ConflictException(`${j.batch_no} is already on the blending machine. End the blend when it is done.`);
      const read = await recordHandoff(tx, { subjectType: 'OIL_BATCH', subjectId: j.oil_batch_id, stage: 'BLEND', expected: [j.batch_no], code, source: body.source, reason: body.reason, by: principal.userId });
      const [row] = await tx<{ started_at: string }[]>`
        insert into production.floor_blend (floor_blend_id, oil_batch_id, floor_job_id, station, started_by)
        values (${uuidv7()}, ${j.oil_batch_id}, ${j.floor_job_id}, ${station}, ${principal.userId}) returning started_at::text`;
      return { batchNo: j.batch_no, jobNo: j.job_no, oilBatchId: j.oil_batch_id, station, startedAt: row!.started_at, labelRead: read };
    });
  }

  /** End the blend; prints READY FOR QC. */
  async end(oilBatchId: string, body: { note?: unknown }, principal: AuthPrincipal) {
    const note = typeof body.note === 'string' ? body.note.trim().slice(0, 300) || null : null;
    const done = await this.sql.begin(async (tx) => {
      const [b] = await tx<{ station: string; ended_at: string | null; batch_no: string | null; job_no: string | null }[]>`
        select b.station, b.ended_at::text, j.batch_no, j.job_no from production.floor_blend b
          left join production.floor_job j on j.floor_job_id = b.floor_job_id
         where b.oil_batch_id = ${oilBatchId} for update of b`;
      if (!b) throw new ConflictException('This batch was never started on the blending machine. Scan its MIXED label to start.');
      if (b.ended_at) throw new ConflictException(`${b.batch_no ?? 'This batch'} is already blended.`);
      const [row] = await tx<{ ended_at: string; started_at: string }[]>`
        update production.floor_blend set ended_at = clock_timestamp(), ended_by = ${principal.userId}, note = coalesce(${note}, note)
         where oil_batch_id = ${oilBatchId} returning ended_at::text, started_at::text`;
      return { station: b.station, batchNo: b.batch_no ?? '', jobNo: b.job_no, startedAt: row!.started_at, endedAt: row!.ended_at };
    });
    const label = await this.readyForQcLabel(done, principal, null);
    return { oilBatchId, ...done, label };
  }

  private async readyForQcLabel(d: { station: string; batchNo: string; jobNo: string | null; endedAt: string }, principal: AuthPrincipal, reason: string | null) {
    const content = { brand: 'RESEARCH-LED AROMA WORKS', title: 'READY FOR QC', code: d.batchNo,
      lines: [['Batch', d.batchNo], ['Job', d.jobNo], ['Blended', d.endedAt.slice(0, 16).replace('T', ' ')], ['Next', 'QC 1']] as Array<[string, string | null]> };
    if (reason) {
      const [prior] = await this.sql<{ id: string }[]>`select print_job_id::text as id from platform.print_job where label_kind = 'ready_for_qc' and subject_ref = ${d.batchNo} order by created_at desc limit 1`;
      if (prior) return this.print.reprint(prior.id, reason, principal);
    }
    return this.print.enqueue({ station: d.station, labelKind: 'ready_for_qc', subjectRef: d.batchNo, content }, principal);
  }

  /** READY FOR QC again: a reprint needs a reason (a duplicate label is a recall risk). */
  async reprintReadyForQc(oilBatchId: string, reason: unknown, principal: AuthPrincipal) {
    const why = typeof reason === 'string' ? reason.trim() : '';
    if (!why) throw new BadRequestException('A reprint needs a reason (it is logged with your name).');
    const [b] = await this.sql<{ station: string; ended_at: string | null; batch_no: string | null; job_no: string | null }[]>`
      select b.station, b.ended_at::text, j.batch_no, j.job_no from production.floor_blend b left join production.floor_job j on j.floor_job_id = b.floor_job_id
       where b.oil_batch_id = ${oilBatchId}`;
    if (!b?.ended_at) throw new ConflictException('This batch has not finished blending, so it has no READY FOR QC label.');
    return this.readyForQcLabel({ station: b.station, batchNo: b.batch_no ?? '', jobNo: b.job_no, endedAt: b.ended_at }, principal, why);
  }
}

@Injectable()
export class QcRackService {
  constructor(@Inject(PG_CLIENT) private readonly sql: Sql, private readonly print: PrintService) {}

  private async batchByCode(q: Sql, code: string) {
    const [b] = await q<{ oil_batch_id: string; batch_number: string }[]>`
      select oil_batch_id::text, batch_number from production.oil_batch_master where upper(batch_number) = upper(${code})`;
    if (!b) throw new NotFoundException(`No batch answers to ${code}.`);
    return b;
  }

  /** QC reads the READY FOR QC label before QC 1 (C31 (b)). */
  async readyForQcCheck(body: { code?: unknown; source?: unknown; reason?: unknown }, principal: AuthPrincipal) {
    const code = scanCode(body.code);
    if (!code) throw new BadRequestException('Scan the READY FOR QC label on the batch.');
    return this.sql.begin(async (tx) => {
      const b = await this.batchByCode(tx as unknown as Sql, code);
      const ready = await floorReadiness(tx, b.oil_batch_id);
      if (ready.floorMade && !ready.blendEnded) throw new ConflictException(`${b.batch_number} has not finished blending, so it has no READY FOR QC label yet.`);
      const read = await recordHandoff(tx, { subjectType: 'OIL_BATCH', subjectId: b.oil_batch_id, stage: 'QC1', expected: [b.batch_number], code, source: body.source, reason: body.reason, by: principal.userId });
      return { oilBatchId: b.oil_batch_id, batchNumber: b.batch_number, labelRead: read };
    });
  }

  /**
   * Put a QC 1-approved batch on a rack location: scan the batch label, then the location (a rack or bin
   * code on file). A typed location needs a reason. A second put is a move; the latest put is where it is.
   */
  async put(body: { batch?: unknown; location?: unknown; source?: unknown; reason?: unknown; station?: unknown }, principal: AuthPrincipal) {
    const batchCode = scanCode(body.batch), loc = scanCode(body.location);
    if (!batchCode) throw new BadRequestException('Scan the batch label first.');
    if (!loc) throw new BadRequestException('Scan the rack location.');
    const method = handoffMethod(body.source);
    const reason = String(body.reason ?? '').trim().slice(0, 300);
    if (method === 'TYPED' && reason.replace(/\s/g, '').length < MIN_TYPED_REASON) throw new BadRequestException('A typed rack location needs a reason (at least 8 characters): why could it not be scanned?');
    const put = await this.sql.begin(async (tx) => {
      const b = await this.batchByCode(tx as unknown as Sql, batchCode);
      await tx`select 1 from production.oil_batch_master where oil_batch_id = ${b.oil_batch_id} for update`;
      const [last] = await tx<{ stage: string | null; decision: string }[]>`
        select stage, decision from quality.batch_qc_round where oil_batch_id = ${b.oil_batch_id} order by round_no desc limit 1`;
      if (!last || last.decision !== 'APPROVE' || String(last.stage ?? 'QC1') !== 'QC1') {
        throw new ConflictException(`${b.batch_number} is not approved at QC 1${last ? ` (last QC: ${last.stage ?? 'QC1'} ${last.decision})` : ''}. Only a QC 1-approved batch goes on the QC 1 rack.`);
      }
      const [where] = await tx<{ code: string }[]>`
        select rack_code as code from location.rack_master where upper(rack_code) = upper(${loc}) and coalesce(upper(status), 'ACTIVE') <> 'INACTIVE'
        union all
        select bin_code as code from location.bin_master where upper(bin_code) = upper(${loc}) and coalesce(upper(status), 'ACTIVE') <> 'INACTIVE'
        limit 1`;
      if (!where) throw new NotFoundException(`No rack or bin ${loc} on file. Scan a rack location label.`);
      const before = await currentRack(tx, b.oil_batch_id);
      const [row] = await tx<{ put_at: string }[]>`
        insert into production.batch_rack_put (batch_rack_put_id, oil_batch_id, stage, location_code, method, reason, put_by)
        values (${uuidv7()}, ${b.oil_batch_id}, 'QC1', ${where.code}, ${method}, ${method === 'TYPED' ? reason : null}, ${principal.userId}) returning put_at::text`;
      return { oilBatchId: b.oil_batch_id, batchNumber: b.batch_number, location: where.code, method, putAt: row!.put_at, movedFrom: before?.location ?? null };
    });
    const station = stationOf(body.station, QC_RACK_STATION);
    const label = await this.print.enqueue({
      station, labelKind: 'qc1_rack', subjectRef: put.batchNumber,
      content: { brand: 'RESEARCH-LED AROMA WORKS', title: 'QC 1 PASSED', code: put.batchNumber,
        lines: [['Batch', put.batchNumber], ['Rack', put.location], ['Put', put.putAt.slice(0, 16).replace('T', ' ')], ['Next', 'Maceration, then QC 2']] },
    }, principal);
    return { ...put, label };
  }

  /** The QC 1 rack: batches whose latest put is a QC 1 put, with their location. */
  async rack() {
    const rows = await this.sql<{ batch_number: string | null; oil_batch_id: string; location_code: string; put_at: string }[]>`
      select distinct on (p.oil_batch_id) ob.batch_number, p.oil_batch_id::text, p.location_code, p.put_at::text
        from production.batch_rack_put p left join production.oil_batch_master ob on ob.oil_batch_id = p.oil_batch_id
       order by p.oil_batch_id, p.put_at desc, p.batch_rack_put_id desc`;
    return rows.map((r) => ({ batchNumber: r.batch_number, oilBatchId: r.oil_batch_id, location: r.location_code, putAt: r.put_at }));
  }
}
