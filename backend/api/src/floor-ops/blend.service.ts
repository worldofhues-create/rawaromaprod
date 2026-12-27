/**
 * C25d — the blending station and the QC 1 rack.
 *
 *   BlendService   after Mix the batch goes to the blending machine. The station reads the MIXED label
 *                  (C31 (b): a typed code needs a reason), records the start (who, when, which station),
 *                  then the end, and the end prints the READY FOR QC label. QC 1 refuses a floor batch
 *                  until its blend has ended (floor/blend-gate.ts).
 *                  The machine: once the plant has a blending machine on file (Devices), the start also
 *                  reads the machine's label and keeps which one, the speed, the clean and the planned
 *                  minutes. With none on file the station works without one.
 *   QcRackService  after QC 1 approves, QC reads the batch's label and scans a rack location, like a
 *                  put-away. Each put is a row (a move is a new row) and prints the rack label. The
 *                  maceration row on the Floor board then says "Day 23 of 45 · rack R3".
 *
 * Labels go through PrintService: a printer paired at the station prints it; with none the station
 * prints the same template in the browser. Every step names the person and the time.
 */
import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { PG_CLIENT, blendMinutesFor, blendSlowdownFor, askedBlendMinutes, DEFAULT_BLEND_MINUTES, type AuthPrincipal } from '@core/backend-kernel';
import { uuidv7 } from '@core/data-kernel';
import type { Sql } from 'postgres';
import { PrintService } from './print.service.js';
import { handoffMethod, recordHandoff, MIN_TYPED_REASON } from '../floor/handoff.js';
import { currentRack, floorReadiness } from '../floor/blend-gate.js';
import { qtyToMg } from '../floor/floor-code.service.js';
import { scanCode } from '../floor/scan-code.js';

export const BLEND_STATION = 'Blending';
export const QC_RACK_STATION = 'QC';

const stationOf = (v: unknown, dflt: string) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 80) : dflt);
const reasonOk = (r: string) => r.replace(/\s/g, '').length >= MIN_TYPED_REASON;
const kgText = (mg: number) => `${Number((mg / 1_000_000).toFixed(3))} kg`;
/** A label's time is read on the floor, so it is India's: the database session's own text is UTC on the server. */
async function indiaText(sql: Sql, at: string): Promise<string> {
  const [r] = await sql<{ t: string }[]>`select to_char(${at}::timestamptz at time zone 'Asia/Kolkata', 'YYYY-MM-DD HH24:MI') as t`;
  return r!.t;
}

interface MixedBatch { floor_job_id: string; job_no: string; batch_no: string; oil_batch_id: string }
interface MachineRow { device_id: string; name: string; status: string; code: string; max_mg: number | null; out_of_use: boolean; minutes: number | null }
export interface MachineRef { code: string; name: string }
export interface BlendCheck {
  batchNo: string;
  machine: MachineRef;
  /** The batch the machine held last, when that was a different oil: the station asks "Cleaned since?". */
  cleanedSince: string | null;
  plannedMinutes: number | null;
  /** FLOOR-KIOSK: the time the screen offers already chosen: the machine's own, else the rule's, else 15. */
  defaultMinutes: number;
  /** false: the batch was never weighed, so nobody checked it against the machine's largest batch. */
  weightKnown: boolean;
}
export interface BlendStart {
  code?: unknown; source?: unknown; reason?: unknown; station?: unknown;
  machine?: unknown; machineSource?: unknown; machineReason?: unknown; rpm?: unknown; cleaned?: unknown;
  /** FLOOR-KIOSK: the minutes the worker chose at "How much time?". Kept as the blend's planned minutes. */
  minutes?: unknown;
}

@Injectable()
export class BlendService {
  constructor(@Inject(PG_CLIENT) private readonly sql: Sql, private readonly print: PrintService) {}

  /** Batches off the mixer that have not finished blending, oldest first. */
  async queue() {
    const rows = await this.sql<{ job_no: string; batch_no: string; oil_batch_id: string; mixed_dt: string | null; station: string | null; started_at: string | null; started_by: string | null;
      machine_code: string | null; machine_name: string | null; rpm: number | null; planned_minutes: number | null; due_at: string | null }[]>`
      select j.job_no, j.batch_no, j.oil_batch_id::text, j.mixed_dt::text, b.station, b.started_at::text, b.started_by,
             d.config->>'code' as machine_code, d.name as machine_name, b.rpm, b.planned_minutes,
             (b.started_at + make_interval(mins => b.planned_minutes))::text as due_at
        from production.floor_job j left join production.floor_blend b on b.oil_batch_id = j.oil_batch_id
        left join platform.device_master d on d.device_id = b.machine_id
       where j.stage = 'DONE' and j.oil_batch_id is not null and j.batch_no is not null and b.ended_at is null
       order by (b.started_at is null), j.mixed_dt nulls last, j.created_dt limit 200`;
    return rows.map((r) => ({ jobNo: r.job_no, batchNo: r.batch_no, oilBatchId: r.oil_batch_id, mixedAt: r.mixed_dt,
      blending: r.started_at ? { station: r.station, startedAt: r.started_at, startedBy: r.started_by,
        machine: r.machine_code ? { code: r.machine_code, name: r.machine_name ?? r.machine_code } as MachineRef : null,
        rpm: r.rpm, plannedMinutes: r.planned_minutes, dueAt: r.due_at } : null }));
  }

  /** What the Blend screen draws: the queue, the machines on file and what each one holds. */
  async station() {
    const machines = await this.sql<{ code: string; name: string; max_mg: string | null; out_of_use: boolean; holding: string | null; minutes: number | null }[]>`
      select d.config->>'code' as code, d.name, d.config->>'maxBatchMg' as max_mg, coalesce((d.config->>'outOfUse')::boolean, false) as out_of_use,
             (d.config->>'minutes')::int as minutes,
             (select coalesce(j.batch_no, 'a batch') from production.floor_blend b left join production.floor_job j on j.floor_job_id = b.floor_job_id
               where b.machine_id = d.device_id and b.ended_at is null) as holding
        from platform.device_master d where d.kind = 'blending_machine' and d.status <> 'revoked' order by 1`;
    // FLOOR-KIOSK: with no machine on file the time offered is the rule's when one is published, else 15.
    const rule = await blendMinutesFor(this.sql, { productCode: null, machine: '', batchKg: null });
    return { items: await this.queue(), now: new Date().toISOString(),
      defaultMinutes: rule.minutes ?? DEFAULT_BLEND_MINUTES, slowdown: await blendSlowdownFor(this.sql, { machine: null }),
      machines: machines.map((m) => ({ code: m.code, name: m.name, takesUpTo: m.max_mg ? kgText(Number(m.max_mg)) : null, outOfUse: m.out_of_use, holding: m.holding, minutes: m.minutes })) };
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

  private async assertNotBlended(q: Sql, j: MixedBatch) {
    const [b] = await q<{ ended_at: string | null }[]>`select ended_at::text from production.floor_blend where oil_batch_id = ${j.oil_batch_id}`;
    if (b?.ended_at) throw new ConflictException(`${j.batch_no} is already blended. It goes to QC 1.`);
    if (b) throw new ConflictException(`${j.batch_no} is already on the blending machine. End the blend when it is done.`);
  }

  /**
   * Whether this batch may go in this machine. Refuses an unknown machine, one out of use, one holding
   * another batch and a batch heavier than it takes; answers what the station still has to ask.
   */
  private async fit(q: Sql, j: MixedBatch, machineCode: string, lock: boolean): Promise<BlendCheck & { machineId: string; ruleVersion: number | null }> {
    const read = (l: ReturnType<Sql>) => q<MachineRow[]>`
      select device_id::text, name, status, config->>'code' as code, (config->>'maxBatchMg')::float8 as max_mg, coalesce((config->>'outOfUse')::boolean, false) as out_of_use, (config->>'minutes')::int as minutes
        from platform.device_master where kind = 'blending_machine' and status <> 'revoked' and upper(config->>'code') = upper(${machineCode}) ${l}`;
    const [m] = await read(lock ? q`for update` : q``);
    if (!m) throw new NotFoundException(`No blending machine answers to ${machineCode}. Scan the label on the machine.`);
    if (m.out_of_use) throw new ConflictException(`${m.name} (${m.code}) is out of use. Use another machine.`);
    const [held] = await q<{ batch_no: string | null }[]>`
      select j.batch_no from production.floor_blend b left join production.floor_job j on j.floor_job_id = b.floor_job_id where b.machine_id = ${m.device_id} and b.ended_at is null`;
    if (held) throw new ConflictException(`${m.name} ${m.code} is holding ${held.batch_no ?? 'another batch'}. End that blend first, or use another machine.`);

    // The batch's weight is what came off the mixer; a batch mixed before weights were kept has its produced quantity.
    const [batch] = await q<{ output_mg: string | null; qty: string | null; uom: string | null; formula: string | null; product_code: string | null }[]>`
      select j.output_mg::text, ob.produced_qty::text as qty, u.uom_code as uom, coalesce(pi.formula_id, po.formula_version_id)::text as formula,
             (select min(pm.product_code) from packaging.product_master pm where pm.formula_id = pi.formula_id having count(*) = 1) as product_code
        from production.floor_job j left join production.oil_batch_master ob on ob.oil_batch_id = j.oil_batch_id
        left join platform.uom_master u on u.uom_id = ob.uom_id
        left join production.production_order po on po.production_order_id = j.production_order_id
        left join production.production_plan_items pi on pi.production_plan_item_id = po.production_plan_item_id
       where j.floor_job_id = ${j.floor_job_id}`;
    const mg = batch?.output_mg ? Number(batch.output_mg) : qtyToMg(batch?.qty ?? null, batch?.uom ?? null);
    const max = Number(m.max_mg);
    if (mg !== null && max > 0 && mg > max) throw new ConflictException(`${j.batch_no} weighs ${kgText(mg)}, and ${m.name} ${m.code} takes up to ${kgText(max)}. Use a larger machine.`);

    // The oil before this one. Two batches whose formula nobody recorded are not assumed to be the same oil.
    const [last] = await q<{ batch_no: string | null; formula: string | null }[]>`
      select coalesce(j.batch_no, ob.batch_number) as batch_no, coalesce(pi.formula_id, po.formula_version_id)::text as formula
        from production.floor_blend b left join production.floor_job j on j.floor_job_id = b.floor_job_id
        left join production.oil_batch_master ob on ob.oil_batch_id = b.oil_batch_id
        left join production.production_order po on po.production_order_id = j.production_order_id
        left join production.production_plan_items pi on pi.production_plan_item_id = po.production_plan_item_id
       where b.machine_id = ${m.device_id} order by b.started_at desc limit 1`;
    const sameOil = !!last?.formula && last.formula === batch?.formula;
    const rule = await blendMinutesFor(q, { productCode: batch?.product_code ?? null, machine: m.code, batchKg: mg === null ? null : mg / 1_000_000 });
    return { batchNo: j.batch_no, machine: { code: m.code, name: m.name }, machineId: m.device_id, cleanedSince: last && !sameOil ? last.batch_no ?? 'the last batch' : null,
      plannedMinutes: rule.minutes, defaultMinutes: m.minutes ?? rule.minutes ?? DEFAULT_BLEND_MINUTES, ruleVersion: rule.minutes === null ? null : rule.version, weightKnown: mg !== null };
  }

  /** Asked by the screen when both labels are read, before Start: refusals, the cleaning question, the minutes. */
  async check(batchCode: unknown, machineCode: unknown): Promise<BlendCheck> {
    const code = scanCode(batchCode), machine = scanCode(machineCode);
    if (!code) throw new BadRequestException('Scan the MIXED label on the batch.');
    if (!machine) throw new BadRequestException('Scan the label on the blending machine.');
    const j = await this.mixedBatch(this.sql, code);
    await this.assertNotBlended(this.sql, j);
    const f = await this.fit(this.sql, j, machine, false);
    return { batchNo: f.batchNo, machine: f.machine, cleanedSince: f.cleanedSince, plannedMinutes: f.plannedMinutes, defaultMinutes: f.defaultMinutes, weightKnown: f.weightKnown };
  }

  /** Read the MIXED label, then the machine's label when machines are on file, and start the blend. */
  async start(body: BlendStart, principal: AuthPrincipal) {
    const code = scanCode(body.code);
    if (!code) throw new BadRequestException('Scan the MIXED label on the batch.');
    const station = stationOf(body.station, BLEND_STATION);
    const machineCode = scanCode(body.machine);
    const method = handoffMethod(body.machineSource);
    const machineReason = String(body.machineReason ?? '').trim().slice(0, 300);
    const rpm = body.rpm === undefined || body.rpm === null || body.rpm === '' ? null : Number(body.rpm);
    if (rpm !== null && (!Number.isInteger(rpm) || rpm < 1 || rpm > 20_000)) throw new BadRequestException('The speed is a whole number of turns a minute, for example 450. Leave it empty if you do not know it.');
    // FLOOR-KIOSK: the minutes the worker chose. Not sent (an older screen, a test): the rule's minutes, as before.
    const asked = body.minutes === undefined || body.minutes === null || body.minutes === '' ? null : askedBlendMinutes(body.minutes);
    if (body.minutes !== undefined && body.minutes !== null && body.minutes !== '' && asked === null) throw new BadRequestException('The blending time is a whole number of minutes, for example 15.');
    return this.sql.begin(async (tx) => {
      const q = tx as unknown as Sql;
      const j = await this.mixedBatch(q, code, true);
      await this.assertNotBlended(q, j);
      let fit: Awaited<ReturnType<BlendService['fit']>> | null = null;
      if (machineCode) {
        if (method === 'TYPED' && !reasonOk(machineReason)) throw new BadRequestException('A typed machine code needs a reason (at least 8 characters): why could the label not be scanned?');
        fit = await this.fit(q, j, machineCode, true);
        if (fit.cleanedSince && body.cleaned === false) throw new ConflictException(`Clean ${fit.machine.name} ${fit.machine.code} before you blend ${j.batch_no}: it last held ${fit.cleanedSince}.`);
        if (fit.cleanedSince && body.cleaned !== true) throw new ConflictException(`Cleaned since ${fit.cleanedSince}? Confirm that ${fit.machine.name} ${fit.machine.code} was cleaned before you start.`);
      } else {
        const [any] = await tx`select 1 from platform.device_master where kind = 'blending_machine' and status <> 'revoked' limit 1`;
        if (any) throw new BadRequestException('Scan the label on the blending machine. If this screen does not ask for it, reload the page.');
      }
      const read = await recordHandoff(tx, { subjectType: 'OIL_BATCH', subjectId: j.oil_batch_id, stage: 'BLEND', expected: [j.batch_no], code, source: body.source, reason: body.reason, by: principal.userId });
      const cleaned = fit?.cleanedSince ?? null;
      // The rule's version is kept only when the rule's own minutes are what the blend runs for.
      const planned = asked ?? fit?.plannedMinutes ?? null;
      const ruleVersion = fit && fit.plannedMinutes !== null && planned === fit.plannedMinutes ? fit.ruleVersion : null;
      const [row] = await tx<{ started_at: string; due_at: string | null }[]>`
        insert into production.floor_blend (floor_blend_id, oil_batch_id, floor_job_id, station, started_by, machine_id, machine_method, machine_reason, rpm,
                                            planned_minutes, planned_rule_version, cleaned_after_batch, cleaned_confirmed_by, cleaned_confirmed_at)
        values (${uuidv7()}, ${j.oil_batch_id}, ${j.floor_job_id}, ${station}, ${principal.userId}, ${fit?.machineId ?? null}, ${fit ? method : null},
                ${fit && method === 'TYPED' ? machineReason : null}, ${rpm}, ${planned}, ${ruleVersion},
                ${cleaned}, ${cleaned ? principal.userId : null}, ${cleaned ? tx`clock_timestamp()` : null})
        returning started_at::text, (started_at + make_interval(mins => planned_minutes))::text as due_at`;
      return { batchNo: j.batch_no, jobNo: j.job_no, oilBatchId: j.oil_batch_id, station, startedAt: row!.started_at, labelRead: read,
        machine: fit?.machine ?? null, rpm, plannedMinutes: planned, dueAt: row!.due_at };
    });
  }

  /** End the blend; prints READY FOR QC. Before the planned minutes are up it needs a reason. */
  async end(oilBatchId: string, body: { note?: unknown; reason?: unknown }, principal: AuthPrincipal) {
    const note = typeof body.note === 'string' ? body.note.trim().slice(0, 300) || null : null;
    const reason = String(body.reason ?? '').trim().slice(0, 300);
    const done = await this.sql.begin(async (tx) => {
      const [b] = await tx<{ station: string; ended_at: string | null; batch_no: string | null; job_no: string | null; planned: number | null; left_min: number | null }[]>`
        select b.station, b.ended_at::text, j.batch_no, j.job_no, b.planned_minutes as planned,
               ceil(extract(epoch from (b.started_at + make_interval(mins => b.planned_minutes) - clock_timestamp())) / 60)::int as left_min
          from production.floor_blend b left join production.floor_job j on j.floor_job_id = b.floor_job_id
         where b.oil_batch_id = ${oilBatchId} for update of b`;
      if (!b) throw new ConflictException('This batch was never started on the blending machine. Scan its MIXED label to start.');
      if (b.ended_at) throw new ConflictException(`${b.batch_no ?? 'This batch'} is already blended.`);
      const early = b.left_min !== null && b.left_min > 0;
      if (early && !reasonOk(reason)) {
        throw new BadRequestException(`${b.left_min} of ${b.planned} minutes are left. Ending now needs a reason (at least 8 characters).`);
      }
      const [row] = await tx<{ ended_at: string; started_at: string }[]>`
        update production.floor_blend set ended_at = clock_timestamp(), ended_by = ${principal.userId}, note = coalesce(${note}, note), early_reason = ${early ? reason : null}
         where oil_batch_id = ${oilBatchId} returning ended_at::text, started_at::text`;
      return { station: b.station, batchNo: b.batch_no ?? '', jobNo: b.job_no, startedAt: row!.started_at, endedAt: row!.ended_at, endedEarly: early };
    });
    const label = await this.readyForQcLabel(done, principal, null);
    return { oilBatchId, ...done, label };
  }

  private async readyForQcLabel(d: { station: string; batchNo: string; jobNo: string | null; endedAt: string }, principal: AuthPrincipal, reason: string | null) {
    const content = { brand: 'RESEARCH-LED AROMA WORKS', title: 'READY FOR QC', code: d.batchNo,
      lines: [['Batch', d.batchNo], ['Job', d.jobNo], ['Blended', await indiaText(this.sql, d.endedAt)], ['Next', 'QC 1']] as Array<[string, string | null]> };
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
        lines: [['Batch', put.batchNumber], ['Rack', put.location], ['Put', await indiaText(this.sql, put.putAt)], ['Next', 'Maceration, then QC 2']] },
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
