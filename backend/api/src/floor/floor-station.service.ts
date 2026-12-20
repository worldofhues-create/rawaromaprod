/**
 * PROD-A-5 — the Picker -> Verifier -> Mixer checklists (production-floor plan §5, §6, §12.5).
 *
 * A floor job wraps one existing production order and its pick list. It is built ON the existing
 * flow, not beside it:
 *   - its lines are the pick list's lines (production.material_pick_list_items, whose picked_qty the
 *     Vault computed), held here as integer milligrams;
 *   - completing the pick raises the ordinary material issue (PickingService.issueMaterials), so the
 *     consumption poller debits exactly the lots that were scanned;
 *   - the verifier's readings are ordinary weighing records on an ordinary mixing session
 *     (MixingService.startSession), one ACCEPTED record per line, so MixingService.endSession's
 *     "every line weighed" check holds;
 *   - the mixer's steps are mixing_step_log rows, and completing the mix ends the session and
 *     produces the oil batch with one consumption row per raw lot used (the genealogy).
 *
 * Rules every station enforces, each a refusal with the reason shown:
 *   - the checklist cannot complete with an open line, and steps run in order;
 *   - the picker is told which lot to take (FEFO, then FIFO by receipt) and a scan of another lot
 *     is refused unless they give a reason; a lot of another material, a lot not released by QC,
 *     an expired lot, a lot too small for the line, or the wrong bin is refused outright;
 *   - the verifier's weight must be inside the line's tolerance on the EXACT stored mg (display
 *     rounding never decides); an out-of-tolerance reading is kept on file and the tick refused;
 *   - STOCK2-1: the stock ledger ends on that weight. Under the pick, the difference stays on the lot;
 *     over the pick, the reading is held until a supervisor records why, because more left the lot
 *     than the pick allowed. A supervisor cannot widen the tolerance: outside it stays refused. A
 *     reading the lot's unit cannot hold exactly is refused too, and is never rounded;
 *   - FLOOR-LOT-STOP-1: a wrong lot stops the line. A scan of an unknown label, a lot of another material,
 *     or a lot QC has not released (quarantined, rejected, held, expired) is refused AND opens a stop on
 *     the job (production.floor_line_stop). While it is open every station write on the job is refused,
 *     the right lot included. A supervisor who is not the person who scanned resumes it with a reason;
 *     the row keeps both. An off-FEFO lot of the right material is not a wrong lot: it needs a reason;
 *   - separation of duties: nobody verifies a pick they made, nobody mixes a job they verified;
 *   - two kiosks cannot work the same job at once (the job row is locked for each write).
 *
 * The picker never receives grams per formula; the verifier receives its line's target grams and
 * nothing else about the formula; nobody here receives a material name, CAS number or percentage.
 */
import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { Sql, TransactionSql } from 'postgres';
import { PG_CLIENT, type AuthPrincipal, indiaDay, WEIGHING_TOLERANCE, plantTolerancePct, resolveWeighingTolerance, type PolicyBody, type ToleranceCtx, type ToleranceResolved } from '@core/backend-kernel';
import { BatchService, MixingService, PickingService, settleIssued, type IssuedSql } from '@ra/cluster-production';
import { massFactorMg, mgToQty, qtyToMgExact, uuidv7 } from '@core/data-kernel';
import { FloorCodeService, qtyToMg, codeText } from './floor-code.service.js';
import { clearAlert, raiseAlert } from '../floor-ops/floor-alerts.js';
import { SCALE_PRECISION_MG, SCALE_READING_FRESH_MS } from '../floor-ops/scale.service.js';
import { scaleUnfitReason } from '../floor-ops/scale-calibration.js';
import { gramsText } from './lot-split.service.js';
import { scanCode } from './scan-code.js';
import { capability, isStage, placeJob, type Placement } from './station-queue.js';
import { assertHandoff, lastHandoff, recordHandoff, LABEL_READ } from './handoff.js';
import { awayTodaySql, INDIA_TODAY_SQL } from './mixer-attendance.js';

/** E090: what a station-queue placement says to the person who moved the job (no material, no weight). */
const placed = (p: Placement) => ({ result: p.result, station: p.station?.code ?? null, why: p.why });

/** E090: { STAGE: [capability, …] } from a request, or a refusal that says what to send. */
function stationNeedsOf(v: unknown): Record<string, string[]> {
  if (v == null) return {};
  if (typeof v !== 'object' || Array.isArray(v)) throw new BadRequestException('Station needs are per stage, e.g. { "MIX": ["heated"] }.');
  const out: Record<string, string[]> = {};
  for (const [k, list] of Object.entries(v as Record<string, unknown>)) {
    const stage = k.toUpperCase();
    if (!isStage(stage)) throw new BadRequestException(`${k} is not a floor stage: PICK, VERIFY or MIX.`);
    if (!Array.isArray(list)) throw new BadRequestException(`The needs at ${stage} are a list of capabilities.`);
    const caps = list.map(capability);
    if (caps.some((c) => !c)) throw new BadRequestException(`A capability at ${stage} is not valid: letters, digits, _ . -, at most 40.`);
    if (caps.length) out[stage] = [...new Set(caps as string[])].sort();
  }
  return out;
}

export type LabelKind = 'PICKED' | 'VERIFIED' | 'MIXED';

/** C25d (c): a weighed portion's opaque code, the job number and its line: J-2412-0007-L3. */
export function portionCode(jobNo: string, seq: number): string {
  return `${jobNo}-L${seq}`;
}

/** Plant weighing tolerance, the same setting WeighingService reads (default 1 %), in ppm. FA-7: this is
 *  now only the OTHERWISE of the weighing.tolerance rule; a line's own value comes from toleranceForMaterial. */
export function defaultTolerancePpm(): number {
  return Math.round(plantTolerancePct() * 10_000);
}

/** FA-7: the weighing.tolerance rule for one material, read with the floor's own client. */
export async function toleranceForMaterial(sql: Sql, ctx: ToleranceCtx): Promise<ToleranceResolved> {
  const [v] = await sql<{ version: number; body: string }[]>`
    select version, body::text as body from platform.policy_version
     where policy_key = ${WEIGHING_TOLERANCE} and created_dt <= now() order by version desc limit 1`;
  const [o] = await sql<{ value: string; reason: string }[]>`
    select value::text as value, reason from platform.policy_override
     where policy_key = ${WEIGHING_TOLERANCE} and record_type = 'material' and record_id = ${ctx.materialId}
       and created_dt <= now() and (revoked_dt is null or revoked_dt > now())
     order by created_dt desc limit 1`;
  return resolveWeighingTolerance(
    v ? { version: Number(v.version), body: JSON.parse(String(v.body)) as PolicyBody } : null,
    o ? { value: JSON.parse(String(o.value)), reason: o.reason } : null,
    ctx, plantTolerancePct(),
  );
}

/** Exact integer check: |actual − target| ≤ target × ppm / 1e6. */
export function withinToleranceMg(actualMg: number, targetMg: number, ppm: number): boolean {
  return BigInt(Math.abs(actualMg - targetMg)) * 1_000_000n <= BigInt(targetMg) * BigInt(ppm);
}

/** Tolerance window in mg, rounded down so the window shown is never wider than the check. */
export function toleranceMg(targetMg: number, ppm: number): number {
  return Number((BigInt(targetMg) * BigInt(ppm)) / 1_000_000n);
}

/**
 * FA-8: the lines (1-based) whose tolerance window is finer than a floor scale can read. A 2 g line at
 * 1 % has a 20 mg window and a floor scale reads to 100 mg: it can almost never verify there, and the
 * floor used to fall back to signed typed weights. Such a job needs a `lab-scale` station at VERIFY.
 * A window of exactly one floor step can verify (the reading lands on the target), so only a window
 * strictly under the floor resolution counts. Integer mg; toleranceMg rounds down, like the check.
 */
export const LAB_SCALE = 'lab-scale';
export function labScaleLines(lines: Array<{ targetMg: number; ppm: number }>): number[] {
  return lines.flatMap((l, i) => (toleranceMg(l.targetMg, l.ppm) < SCALE_PRECISION_MG.floor ? [i + 1] : []));
}

/** mg → a decimal string in grams with 3 places (exact: 1 mg = 0.001 g). */
export function mgToGramText(mg: number): string {
  const neg = mg < 0 ? '-' : '';
  const a = Math.abs(mg);
  return `${neg}${Math.floor(a / 1000)}.${String(a % 1000).padStart(3, '0')}`;
}

interface JobRow {
  floor_job_id: string;
  job_no: string;
  production_order_id: string;
  material_pick_list_id: string;
  stage: string;
  promise_dt: string | null;
  expedite: boolean;
  order_ref: string | null;
  tote: string | null;
  picked_by: string | null;
  picked_dt: string | null;
  verified_by: string | null;
  verified_dt: string | null;
  mixed_by: string | null;
  mixed_dt: string | null;
  batch_no: string | null;
  mixing_session_id: string | null;
  oil_batch_id: string | null;
  created_dt: string;
}

interface LineRow {
  floor_line_id: string;
  material_pick_list_item_id: string;
  material_id: string;
  seq: number;
  target_mg: string;
  tolerance_ppm: number;
  picked_batch_id: string | null;
  picked_by: string | null;
  pick_off_fefo_reason: string | null;
  actual_mg: string | null;
  weigh_source: string | null;
  verified_by: string | null;
  over_mg: string | null;
  over_source: string | null;
  over_read_by: string | null;
  over_by: string | null;
}

/** FLOOR-LOT-STOP-1: what stopped a line. */
export type StopKind = 'WRONG_MATERIAL' | 'UNKNOWN_LOT' | 'LOT_NOT_RELEASED' | 'LOT_ON_HOLD' | 'LOT_EXPIRED';
const STOP_TITLE: Record<StopKind, string> = {
  WRONG_MATERIAL: 'wrong material scanned', UNKNOWN_LOT: 'unknown lot label', LOT_NOT_RELEASED: 'lot not released by QC',
  LOT_ON_HOLD: 'lot on hold', LOT_EXPIRED: 'expired lot',
};
export interface LineStop {
  floorLineStopId: string; kind: StopKind; scanned: string; expected: string | null; detail: string;
  lineSeq: number | null; stoppedBy: string; stoppedDt: string;
}

/** A pickable lot of a material, FEFO then FIFO by receipt. Fail closed: a lot with no RM batch has
 *  no QC result and no lot number to recall by, so it is not pickable. */
const PICKABLE_LOTS = (sql: Sql | TransactionSql, materialId: string) => sql<{
  inventory_batch_id: string; qty: string; uom_code: string | null; batch_number: string | null; expiry_date: string | null; bin_code: string | null; bin_id: string | null;
}[]>`
  select ib.inventory_batch_id::text, ib.quantity_on_hand::text as qty, u.uom_code, rb.batch_number, rb.expiry_date::text,
         b.bin_code, ib.storage_location_id::text as bin_id
    from inventory.inventory_batch ib
    join inventory.rm_batch_master rb on rb.rm_batch_id = ib.rm_batch_id
    left join platform.uom_master u on u.uom_id = ib.uom_id
    left join location.bin_master b on b.bin_id = ib.storage_location_id
    join lateral (select inventory.rm_lot_qc_result(ib.rm_batch_id) as overall_result) qc on true
   where ib.material_id = ${materialId} and ib.quantity_on_hand > 0
     and upper(coalesce(qc.overall_result, '')) in ('ACCEPT', 'PASS', 'LEGACY_RELEASE')
     -- FLOOR-QC-IN-1: QC's latest word is not enough while the raw lot itself is quarantined, rejected or
     -- held. A temperature excursion (FLOOR-TEMP-1) or a recall holds the lot, and a held lot was still
     -- directed here: only the issue refused it, after the picker had walked to the bin.
     and upper(coalesce(rb.status, '')) not in ('QUARANTINE', 'REJECTED', 'HOLD')
     and not exists (select 1 from inventory.lot_hold h where h.subject_type = 'RM_LOT' and h.subject_id = ib.rm_batch_id and h.released_dt is null)
     and (rb.expiry_date is null or rb.expiry_date >= ${indiaDay()}::date)
   order by rb.expiry_date asc nulls last, rb.created_dt asc, rb.batch_number asc nulls last`;

@Injectable()
export class FloorStationService {
  constructor(
    @Inject(PG_CLIENT) private readonly sql: Sql,
    private readonly codes: FloorCodeService,
    private readonly picking: PickingService,
    private readonly mixing: MixingService,
    private readonly batches: BatchService,
  ) {}

  /* ── jobs ────────────────────────────────────────────────────────────────────────────── */

  /** WALK2-RP-12: the runs a job can be opened for, by order number (the Floor queue asked for a typed
   *  production-order uuid): an active pick list and not on the floor yet. createJob re-checks all of it. */
  async jobCandidates() {
    const rows = await this.sql<{ id: string; order_number: string | null; status: string | null }[]>`
      select po.production_order_id::text as id, po.order_number, po.status
        from production.production_order po
       where exists (select 1 from production.material_pick_list pl where pl.production_order_id = po.production_order_id and coalesce(pl.status, 'ACTIVE') = 'ACTIVE')
         and not exists (select 1 from production.floor_job fj where fj.production_order_id = po.production_order_id)
       order by po.created_dt`;
    return { items: rows.map((r) => ({ productionOrderId: r.id, orderNumber: r.order_number, status: r.status })) };
  }

  /** Open a floor job for a production order that has a pick list. Every line must have a floor
   *  code and a mass unit, or the job is refused (nothing reaches the floor uncoded or unweighable). */
  async createJob(
    productionOrderId: string,
    opts: { promiseDt?: string | null; expedite?: boolean; steps?: string[]; channel?: string | null; customerTier?: string | null; coverSuggestionId?: string | null; stationNeeds?: unknown },
    principal: AuthPrincipal,
  ) {
    const needs = stationNeedsOf(opts.stationNeeds); // E090: refused before anything is reserved
    const [order] = await this.sql<{ status: string | null; order_number: string | null }[]>`
      select status, order_number from production.production_order where production_order_id = ${productionOrderId}`;
    if (!order) throw new NotFoundException('No such production order.');
    const [have] = await this.sql<{ floor_job_id: string; job_no: string }[]>`select floor_job_id, job_no from production.floor_job where production_order_id = ${productionOrderId}`;
    if (have) throw new ConflictException(`This order is already on the floor as ${have.job_no}.`);
    const [pl] = await this.sql<{ material_pick_list_id: string }[]>`
      select material_pick_list_id from production.material_pick_list
       where production_order_id = ${productionOrderId} and coalesce(status, 'ACTIVE') = 'ACTIVE'
       order by created_dt desc limit 1`;
    if (!pl) throw new ConflictException('This order has no pick list yet. Generate the pick list first.');
    const items = await this.sql<{ id: string; material_id: string | null; qty: string | null; uom_code: string | null }[]>`
      select i.material_pick_list_item_id::text as id, i.material_id::text, i.picked_qty::text as qty, u.uom_code
        from production.material_pick_list_items i left join platform.uom_master u on u.uom_id = i.uom_id
       where i.material_pick_list_id = ${pl.material_pick_list_id} and coalesce(i.status, 'ACTIVE') = 'ACTIVE'
       order by i.created_dt, i.material_pick_list_item_id`;
    if (!items.length) throw new ConflictException('The pick list has no lines.');
    // STOCK-FIX-RP (STK-9): the order's lines are reserved at planning. Anything still short (stock may
    // have arrived since) is reserved now; a line no lot can hold keeps the job off the floor, so the
    // picker is never sent to an empty shelf. Coded: no material name, no share.
    const topUp = await this.picking.topUpReservations(productionOrderId, principal.userId);
    if (topUp.short.length) {
      const named = await Promise.all(topUp.short.map(async (s) => `${(await this.codes.codeFor(s.materialId))?.code ?? `line ${s.line}`} needs ${s.needMg.toLocaleString('en-US')} mg on one lot (best lot has ${s.bestLotFreeMg.toLocaleString('en-US')} mg free)`));
      throw new ConflictException(`This order is short of stock, so it cannot go to the floor: ${named.join('; ')}. Receive or release stock, then open the job.`);
    }
    const lines: Array<{ id: string; materialId: string; mg: number; code: string; ppm: number }> = [];
    for (const [i, it] of items.entries()) {
      if (!it.material_id) throw new ConflictException(`Line ${i + 1} names no material.`);
      const fc = await this.codes.codeFor(it.material_id);
      if (!fc) throw new ConflictException(`Line ${i + 1} has no floor code. File its material under a family first (Floor codes).`);
      const mg = qtyToMg(it.qty, it.uom_code);
      if (mg === null) throw new ConflictException(`Line ${i + 1} (${fc.code}) has no mass unit (kg, g or mg), so it cannot be weighed.`);
      if (!(mg > 0)) throw new ConflictException(`Line ${i + 1} (${fc.code}) has no quantity.`);
      // STOCK-UNITS: target_mg is an integer. Truncating 0.1235 g would weigh one figure and debit another.
      if (qtyToMgExact(it.qty, it.uom_code) === null) throw new ConflictException(`Line ${i + 1} (${fc.code}) is a part of a mg, which the floor cannot weigh. Correct the pick list.`);
      // FA-7: this material's tolerance from the weighing.tolerance rule (family, material, override),
      // the plant setting when no rule names it. Kept on the line, so a later rule change never moves a
      // job already on the floor.
      const tol = await toleranceForMaterial(this.sql, { materialId: it.material_id, materialFamily: fc.familyCode, materialCode: fc.code });
      lines.push({ id: it.id, materialId: it.material_id, mg, code: fc.code, ppm: tol.ppm });
    }
    // Promise date and order reference from the ALEMBIC requirement(s) this order serves.
    const [req] = await this.sql<{ needed_by: string | null; order_ref: string | null }[]>`
      select min(needed_by)::text as needed_by, min(order_ref) as order_ref from bridge.production_requirement
       where production_order_id = ${productionOrderId}`;
    const promise = opts.promiseDt ?? req?.needed_by ?? null;
    // FA-8: a line too fine for a floor scale sends the job to a lab-scale station at VERIFY, added to
    // whatever the request asked for there. No such station: the queue holds the job and says why.
    const fine = labScaleLines(lines.map((l) => ({ targetMg: l.mg, ppm: l.ppm })));
    if (fine.length) needs.VERIFY = [...new Set([...(needs.VERIFY ?? []), LAB_SCALE])].sort();
    const steps = [
      ...lines.map((l, i) => `Add line ${i + 1}: ${l.code}, the verified weight, in this order`),
      ...(opts.steps ?? []).map((s) => String(s).trim()).filter(Boolean),
    ];
    // E283: the same order opened twice at once. The first insert wins on the unique order; the second
    // waited on it and failed with a raw unique violation, which reached the person as a 500.
    const onFloor = (e: unknown): never => {
      const pg = e as { code?: string; constraint_name?: string; constraint?: string };
      if (pg?.code === '23505' && /production_order_id/.test(String(pg.constraint_name ?? pg.constraint ?? ''))) {
        throw new ConflictException('This order was put on the floor a moment ago by another request.');
      }
      throw e;
    };
    return this.sql.begin(async (tx) => {
      // PROD-D-4: a job made for an approved cover suggestion is SUGGESTED and ranks below every
      // customer order; the suggestion is linked so it is not counted as planned stock twice.
      let source = 'ORDER';
      if (opts.coverSuggestionId) {
        const [cs] = await tx<{ status: string; floor_job_id: string | null }[]>`
          select status, floor_job_id::text from production.cover_suggestion where cover_suggestion_id = ${opts.coverSuggestionId} for update`;
        if (!cs) throw new NotFoundException('No such cover suggestion.');
        if (cs.status !== 'APPROVED') throw new ConflictException('Only an approved suggestion goes to the floor.');
        if (cs.floor_job_id) throw new ConflictException('That suggestion is already on the floor.');
        source = 'SUGGESTED';
      }
      const [seqRow] = await tx<{ n: string }[]>`select nextval('production.floor_job_no_seq')::text as n`;
      const n = seqRow!.n;
      const jobNo = `J-${n.padStart(4, '0')}`;
      const jobId = uuidv7();
      await tx`insert into production.floor_job (floor_job_id, job_no, production_order_id, material_pick_list_id, promise_dt, expedite, order_ref, channel, customer_tier, created_by, source, cover_suggestion_id, station_needs)
        values (${jobId}, ${jobNo}, ${productionOrderId}, ${pl.material_pick_list_id}, ${promise}, ${!!opts.expedite}, ${req?.order_ref ?? order.order_number ?? null},
                ${opts.channel ?? null}, ${opts.customerTier ?? null}, ${principal.userId}, ${source}, ${opts.coverSuggestionId ?? null}, ${JSON.stringify(needs)}::text::jsonb)`;
      if (opts.coverSuggestionId) await tx`update production.cover_suggestion set floor_job_id = ${jobId} where cover_suggestion_id = ${opts.coverSuggestionId}`;
      for (const [i, l] of lines.entries()) {
        await tx`insert into production.floor_line (floor_line_id, floor_job_id, material_pick_list_item_id, material_id, seq, target_mg, tolerance_ppm)
          values (${uuidv7()}, ${jobId}, ${l.id}, ${l.materialId}, ${i + 1}, ${l.mg}, ${l.ppm})`;
      }
      for (const [i, s] of steps.entries()) {
        await tx`insert into production.floor_mix_step (floor_job_id, seq, instruction) values (${jobId}, ${i + 1}, ${s})`;
      }
      // E090: the system queues the job at a pick station (or holds it, saying why).
      const station = placed(await placeJob(tx, jobId, principal.userId));
      return { floorJobId: jobId, jobNo, lines: lines.length, steps: steps.length, promiseDt: promise, source, station, labScaleLines: fine };
    }).catch(onFloor);
  }

  private async lockJob(tx: TransactionSql, jobId: string): Promise<JobRow> {
    const [j] = await tx<JobRow[]>`
      select floor_job_id, job_no, production_order_id::text, material_pick_list_id::text, stage, promise_dt::text, expedite, order_ref, tote,
             picked_by, picked_dt::text, verified_by, verified_dt::text, mixed_by, mixed_dt::text, batch_no, mixing_session_id::text, oil_batch_id::text, created_dt::text
        from production.floor_job where floor_job_id = ${jobId} for update`;
    if (!j) throw new NotFoundException('No such floor job.');
    return j;
  }

  private async lines(sql: Sql | TransactionSql, jobId: string): Promise<LineRow[]> {
    return sql<LineRow[]>`
      select floor_line_id, material_pick_list_item_id::text, material_id::text, seq, target_mg::text, tolerance_ppm, picked_batch_id::text,
             picked_by, pick_off_fefo_reason, actual_mg::text, weigh_source, verified_by, over_mg::text, over_source, over_read_by, over_by
        from production.floor_line where floor_job_id = ${jobId} order by seq`;
  }

  private async job(jobId: string): Promise<JobRow> {
    const [j] = await this.sql<JobRow[]>`
      select floor_job_id, job_no, production_order_id::text, material_pick_list_id::text, stage, promise_dt::text, expedite, order_ref, tote,
             picked_by, picked_dt::text, verified_by, verified_dt::text, mixed_by, mixed_dt::text, batch_no, mixing_session_id::text, oil_batch_id::text, created_dt::text
        from production.floor_job where floor_job_id = ${jobId}`;
    if (!j) throw new NotFoundException('No such floor job.');
    return j;
  }

  /** Find a job by its tote (the verifier scans the tote), job number, or (SCAN-13) the batch number
   *  the MIXED label carries, so a MIXED label can be scanned to reprint it. */
  async findJob(ref: string) {
    const r = scanCode(ref); // SCAN-3
    if (!r) throw new BadRequestException('Scan or type a tote or job number.');
    const [j] = await this.sql<{ floor_job_id: string; job_no: string; stage: string }[]>`
      select floor_job_id, job_no, stage from production.floor_job where upper(tote) = upper(${r}) or upper(job_no) = upper(${r}) or upper(batch_no) = upper(${r})
       order by created_dt desc limit 1`;
    if (!j) throw new NotFoundException(`Nothing on the floor answers to ${r}.`);
    return { floorJobId: j.floor_job_id, jobNo: j.job_no, stage: j.stage };
  }

  private assertStage(j: JobRow, stage: string, what: string) {
    if (j.stage !== stage) {
      const where = j.stage === 'DONE' ? 'already finished' : `at ${j.stage.toLowerCase()}`;
      throw new ConflictException(`${j.job_no} is ${where}, not ready to ${what}.`);
    }
  }

  /* ── FLOOR-LOT-STOP-1: the line stop ─────────────────────────────────────────────────── */

  /** The job's open stop, if any: what was scanned, what the line needed, who scanned it and when. */
  async openStop(sql: Sql | TransactionSql, jobId: string): Promise<LineStop | null> {
    const [r] = await sql<{ id: string; kind: StopKind; scanned: string; expected: string | null; detail: string; stopped_by: string; stopped_dt: string; seq: number | null; who: string | null }[]>`
      select s.floor_line_stop_id::text as id, s.kind, s.scanned, s.expected, s.detail, s.stopped_by, s.stopped_dt::text, l.seq,
             coalesce(u.user_name, u.email) as who
        from production.floor_line_stop s
        left join production.floor_line l on l.floor_line_id = s.floor_line_id
        left join iam.user_master u on u.user_id::text = s.stopped_by
       where s.floor_job_id = ${jobId} and s.cleared_dt is null`;
    return r ? { floorLineStopId: r.id, kind: r.kind, scanned: r.scanned, expected: r.expected, detail: r.detail, lineSeq: r.seq, stoppedBy: r.who ?? r.stopped_by, stoppedDt: r.stopped_dt } : null;
  }

  /** Every station write on a job calls this first: an open stop refuses it, whatever it is. */
  private async assertRunning(tx: TransactionSql, j: JobRow): Promise<void> {
    const stop = await this.openStop(tx, j.floor_job_id);
    if (stop) throw new ConflictException(`${j.job_no}: the line is stopped (${stop.detail}). A supervisor must resume it, with a reason, before anything on this job moves.`);
  }

  /** Records the stop in its own transaction, so it stands although the scan that caused it is refused. */
  private async stopLine(j: JobRow, l: LineRow, kind: StopKind, scanned: string, expected: string | null, detail: string, principal: AuthPrincipal): Promise<never> {
    await this.sql.begin(async (tx) => {
      await tx`insert into production.floor_line_stop (floor_job_id, floor_line_id, station, kind, scanned, expected, detail, stopped_by)
        values (${j.floor_job_id}, ${l.floor_line_id}, 'PICK', ${kind}, ${scanned}, ${expected}, ${detail}, ${principal.userId})
        on conflict (floor_job_id) where cleared_dt is null do nothing`;
      await raiseAlert(tx as unknown as Sql, {
        kind: 'LINE_STOPPED', station: 'Floor', subjectType: 'FLOOR_JOB', subjectId: j.floor_job_id,
        title: `${j.job_no} stopped at pick: ${STOP_TITLE[kind]}`,
        body: `${detail} Line ${l.seq}, scanned ${scanned}. Next: a supervisor checks the lot and resumes the line with a reason.`,
        dedupeKey: `line_stop:${j.floor_job_id}`,
      }, new Date());
    });
    throw new ConflictException(`${detail} The line is stopped: a supervisor must resume it with a reason.`);
  }

  /** A supervisor resumes a stopped job: a reason, and never the person whose scan stopped it. */
  async clearStop(jobId: string, body: { reason?: unknown }, principal: AuthPrincipal) {
    const reason = String(body.reason ?? '').trim().slice(0, 500);
    if (!reason) throw new BadRequestException('Give the reason the line can resume: what was wrong and what was done.');
    return this.sql.begin(async (tx) => {
      const j = await this.lockJob(tx, jobId);
      const [s] = await tx<{ id: string; stopped_by: string }[]>`
        select floor_line_stop_id::text as id, stopped_by from production.floor_line_stop where floor_job_id = ${jobId} and cleared_dt is null for update`;
      if (!s) throw new ConflictException(`${j.job_no} is not stopped.`);
      if (s.stopped_by === principal.userId) throw new ForbiddenException('Your scan stopped this line, so someone else must resume it.');
      await tx`update production.floor_line_stop set cleared_by = ${principal.userId}, cleared_dt = clock_timestamp(), clear_reason = ${reason} where floor_line_stop_id = ${s.id}`;
      await clearAlert(tx as unknown as Sql, `line_stop:${jobId}`, new Date());
      return { floorJobId: jobId, jobNo: j.job_no, resumed: true, floorLineStopId: s.id };
    });
  }

  /* ── 1 Picker ────────────────────────────────────────────────────────────────────────── */

  /** The picker's checklist: coded lines, the lot to take (FEFO) and where it is. No grams. */
  async pickView(jobId: string) {
    const j = await this.job(jobId);
    const out = [];
    const ls = await this.lines(this.sql, jobId);
    for (const l of ls) {
      const fc = await this.codes.codeFor(l.material_id);
      const lot = l.picked_batch_id ? null : await this.directedLot(this.sql, l, ls, j.production_order_id);
      out.push({
        floorLineId: l.floor_line_id, seq: l.seq, floorCode: fc?.code ?? null, colourName: fc?.colourName ?? null, colourHex: fc?.colourHex ?? null, initial: fc?.initial ?? null,
        picked: !!l.picked_batch_id, offFefoReason: l.pick_off_fefo_reason,
        takeLot: lot ? { barcode: lot.barcode, lot: lot.batchNumber, bin: lot.bin, expiry: lot.expiry } : null,
        waiting: !l.picked_batch_id && !lot ? `No released lot of ${fc?.code ?? 'this code'} is large enough, or kept finely enough, for this line` : null,
      });
    }
    return { floorJobId: j.floor_job_id, jobNo: j.job_no, stage: j.stage, orderRef: j.order_ref, tote: j.tote, stop: await this.openStop(this.sql, jobId), lines: out };
  }

  /** STOCK2-2: what this job's other lines have already picked from a lot. On-hand does not show it
   *  yet: the issue is raised at the end of the pick, so two lines could each see the whole lot. */
  private takenOnJob(ls: LineRow[], l: LineRow, batchId: string): number {
    return ls.reduce((a, x) => (x.floor_line_id !== l.floor_line_id && x.picked_batch_id === batchId ? a + Number(x.target_mg) : a), 0);
  }

  /**
   * STOCK-FIX-RP (STK-9): what other orders (and any other document) hold on a lot, in mg. This order's
   * own reservation is not subtracted: it is the stock being picked. A hold that does not convert
   * exactly counts as the whole lot.
   */
  private async heldElsewhereMg(sql: Sql | TransactionSql, batchId: string, lotUom: string | null, orderId: string): Promise<number> {
    const held = await sql<{ qty: string | null; uom: string | null }[]>`
      select r.reserved_qty::text as qty, coalesce(ru.uom_code, ${lotUom}) as uom
        from inventory.stock_reservation r left join platform.uom_master ru on ru.uom_id = r.uom_id
       where r.inventory_batch_id = ${batchId} and r.released_dt is null and r.reserved_for_document_id is distinct from ${orderId}::uuid`;
    let mg = 0;
    for (const h of held) { const v = qtyToMgExact(h.qty, h.uom); if (v === null) return Number.MAX_SAFE_INTEGER; mg += v; }
    return mg;
  }

  /** The lot planning reserved for this line's material on this order, if any. */
  private async reservedLot(sql: Sql | TransactionSql, orderId: string, materialId: string): Promise<string | null> {
    const [r] = await sql<{ id: string | null }[]>`
      select reserved_batch_id::text as id from production.production_order_ingredients
       where production_order_id = ${orderId} and material_id = ${materialId} and coalesce(reserved_mg, 0) > 0 limit 1`;
    return r?.id ?? null;
  }

  /** The lot the picker must take: the lot planning reserved for the line (STK-9), else the first
   *  FEFO lot holding at least the line's target after what other orders hold on it. */
  private async directedLot(sql: Sql | TransactionSql, l: LineRow, ls: LineRow[], orderId?: string) {
    const need = Number(l.target_mg);
    const lots = await PICKABLE_LOTS(sql, l.material_id);
    const reserved = orderId ? await this.reservedLot(sql, orderId, l.material_id) : null;
    const ordered = reserved ? [...lots.filter((x) => x.inventory_batch_id === reserved), ...lots.filter((x) => x.inventory_batch_id !== reserved)] : lots;
    for (const lot of ordered) {
      const mg = qtyToMg(lot.qty, lot.uom_code);
      const elsewhere = orderId && mg !== null ? await this.heldElsewhereMg(sql, lot.inventory_batch_id, lot.uom_code, orderId) : 0;
      // STOCK-UNITS: a lot that cannot hold the line exactly in its own unit would be refused at the debit.
      if (mg !== null && mg - elsewhere - this.takenOnJob(ls, l, lot.inventory_batch_id) >= need && mgToQty(need, lot.uom_code) !== null) {
        return { inventoryBatchId: lot.inventory_batch_id, batchNumber: lot.batch_number, bin: lot.bin_code, binId: lot.bin_id, expiry: lot.expiry_date, barcode: await this.codes.lotBarcode(lot.inventory_batch_id, null) };
      }
    }
    return null;
  }

  async pickLine(jobId: string, lineId: string, body: { bin?: string; barcode?: string; reason?: string }, principal: AuthPrincipal) {
    const barcode = scanCode(body.barcode).toUpperCase(); // SCAN-3
    const bin = scanCode(body.bin);
    if (!barcode) throw new BadRequestException('Scan the lot label.');
    return this.sql.begin(async (tx) => {
      const j = await this.lockJob(tx, jobId);
      this.assertStage(j, 'PICK', 'pick');
      const ls = await this.lines(tx, jobId);
      const l = ls.find((x) => x.floor_line_id === lineId);
      if (!l) throw new NotFoundException('That line is not on this job.');
      if (l.picked_batch_id) throw new ConflictException(`Line ${l.seq} is already picked.`);
      await this.assertRunning(tx, j);
      const fc = await this.codes.codeFor(l.material_id);
      const [scan] = await tx<{ inventory_batch_id: string; material_id: string | null; rm_batch_id: string | null; expired: boolean; qty: string | null }[]>`
        select ib.inventory_batch_id::text, ib.material_id::text, ib.rm_batch_id::text, coalesce(rb.expiry_date < ${indiaDay()}::date, false) as expired, ib.quantity_on_hand::text as qty
          from inventory.lot_barcode lb
          join inventory.inventory_batch ib on ib.inventory_batch_id = lb.inventory_batch_id
          left join inventory.rm_batch_master rb on rb.rm_batch_id = ib.rm_batch_id
         where lb.barcode = ${barcode}`;
      const directedFirst = await this.directedLot(tx, l, ls, j.production_order_id);
      const expect = directedFirst ? `${fc?.code ?? 'this line'}: lot ${directedFirst.batchNumber ?? directedFirst.barcode}` : (fc?.code ?? null);
      // FLOOR-LOT-STOP-1: each of these is a wrong lot. Refused, and the line stops (stopLine commits the
      // stop on its own; this transaction is left by the throw and writes nothing).
      if (!scan) return this.stopLine(j, l, 'UNKNOWN_LOT', barcode, expect, 'That lot label is not known here.', principal);
      if (scan.material_id !== l.material_id) {
        const other = scan.material_id ? await this.codes.codeFor(scan.material_id) : null;
        return this.stopLine(j, l, 'WRONG_MATERIAL', barcode, expect, `Wrong material: that lot is ${other?.code ?? 'another code'}, this line needs ${fc?.code ?? 'its own code'}. Put it back.`, principal);
      }
      const lots = await PICKABLE_LOTS(tx, l.material_id);
      const scanned = lots.find((x) => x.inventory_batch_id === scan.inventory_batch_id);
      if (!scanned) {
        if (scan.expired) return this.stopLine(j, l, 'LOT_EXPIRED', barcode, expect, 'That lot is past its expiry date and cannot be picked.', principal);
        const [h] = scan.rm_batch_id ? await tx<{ reason: string }[]>`select reason from inventory.lot_hold where subject_type = 'RM_LOT' and subject_id = ${scan.rm_batch_id} and released_dt is null` : [];
        if (h) return this.stopLine(j, l, 'LOT_ON_HOLD', barcode, expect, `That lot is on hold and cannot be picked: ${h.reason}`, principal);
        if (Number(scan.qty ?? 0) > 0) return this.stopLine(j, l, 'LOT_NOT_RELEASED', barcode, expect, 'That lot is not released by QC: it is in quarantine, rejected, or has no QC result.', principal);
        throw new BadRequestException('That lot is empty. Take the lot the screen names.');
      }
      const mg = qtyToMg(scanned.qty, scanned.uom_code);
      // STK-9: what another order holds on the lot is not this line's to take.
      const elsewhere = mg === null ? 0 : await this.heldElsewhereMg(tx, scan.inventory_batch_id, scanned.uom_code, j.production_order_id);
      if (mg === null || mg - elsewhere - this.takenOnJob(ls, l, scan.inventory_batch_id) < Number(l.target_mg)) throw new BadRequestException('That lot does not hold enough for this line once other orders\' holds are counted. Take the lot the screen names.');
      if (mgToQty(Number(l.target_mg), scanned.uom_code) === null) throw new BadRequestException(`A lot kept in ${scanned.uom_code} cannot hold this line's weight exactly, so it cannot be debited. Take a lot kept in g, or ask the supervisor.`);
      if (scanned.bin_code && bin.toUpperCase() !== scanned.bin_code.toUpperCase()) {
        throw new BadRequestException(bin ? `Wrong bin: that lot is in ${scanned.bin_code}, you scanned ${bin}.` : `Scan the bin first: that lot is in ${scanned.bin_code}.`);
      }
      const directed = directedFirst;
      const reason = String(body.reason ?? '').trim();
      if (directed && directed.inventoryBatchId !== scan.inventory_batch_id && !reason) {
        throw new ConflictException(`Take lot ${directed.batchNumber ?? directed.barcode} first (it expires first${directed.expiry ? `, ${directed.expiry}` : ''}). To take this one instead, give a reason.`);
      }
      await tx`update production.floor_line set picked_batch_id = ${scan.inventory_batch_id}, picked_mg = target_mg,
        pick_off_fefo_reason = ${directed && directed.inventoryBatchId !== scan.inventory_batch_id ? reason : null},
        picked_by = ${principal.userId}, picked_dt = now() where floor_line_id = ${lineId}`;
      return { floorLineId: lineId, seq: l.seq, picked: true, offFefo: !!(directed && directed.inventoryBatchId !== scan.inventory_batch_id) };
    });
  }

  async completePick(jobId: string, body: { tote?: string }, principal: AuthPrincipal) {
    const tote = String(body.tote ?? '').trim().toUpperCase();
    if (!tote) throw new BadRequestException('Scan the tote the materials are in.');
    return this.sql.begin(async (tx) => {
      const j = await this.lockJob(tx, jobId);
      this.assertStage(j, 'PICK', 'finish picking');
      await this.assertRunning(tx, j);
      const ls = await this.lines(tx, jobId);
      const open = ls.filter((l) => !l.picked_batch_id);
      if (open.length) throw new ConflictException(`${open.length} line(s) still open: ${open.map((l) => l.seq).join(', ')}.`);
      const [busy] = await tx`select job_no from production.floor_job where upper(tote) = ${tote} and stage in ('VERIFY', 'MIX') and floor_job_id <> ${jobId}`;
      if (busy) throw new ConflictException(`Tote ${tote} is already carrying ${(busy as { job_no: string }).job_no}.`);
      await tx`update production.floor_job set stage = 'VERIFY', tote = ${tote}, picked_by = ${principal.userId}, picked_dt = now() where floor_job_id = ${jobId}`;
      const station = placed(await placeJob(tx, jobId, principal.userId)); // E090: queued at a verify station
      const label = await this.printTx(tx, jobId, 'PICKED', principal, null);
      // The ordinary material issue, from exactly the lots scanned: the consumption poller debits them.
      await this.picking.issueMaterials({
        productionOrderId: j.production_order_id,
        materialPickListId: j.material_pick_list_id,
        items: ls.map((l) => ({ materialPickListItemId: l.material_pick_list_item_id, inventoryBatchId: l.picked_batch_id! })),
      } as never, principal);
      return { stage: 'VERIFY', label, station };
    });
  }

  /* ── 2 Verifier ──────────────────────────────────────────────────────────────────────── */

  async verifyView(jobId: string) {
    const j = await this.job(jobId);
    const out = [];
    for (const l of await this.lines(this.sql, jobId)) {
      const fc = await this.codes.codeFor(l.material_id);
      const target = Number(l.target_mg);
      out.push({
        floorLineId: l.floor_line_id, seq: l.seq, floorCode: fc?.code ?? null, colourName: fc?.colourName ?? null, colourHex: fc?.colourHex ?? null, initial: fc?.initial ?? null,
        targetMg: target, toleranceMg: toleranceMg(target, l.tolerance_ppm),
        actualMg: l.actual_mg === null ? null : Number(l.actual_mg), source: l.weigh_source, verified: l.actual_mg !== null,
        heldOverMg: l.actual_mg === null && l.over_mg !== null ? Number(l.over_mg) : null,
        portionCode: portionCode(j.job_no, l.seq),
      });
    }
    return { floorJobId: j.floor_job_id, jobNo: j.job_no, stage: j.stage, orderRef: j.order_ref, tote: j.tote, stop: await this.openStop(this.sql, jobId), lines: out,
      handoff: await this.handoffState(j, 'VERIFY') };
  }

  private assertNotPicker(j: JobRow, ls: LineRow[], principal: AuthPrincipal) {
    if (j.picked_by === principal.userId || ls.some((l) => l.picked_by === principal.userId)) {
      throw new ForbiddenException('You picked this job, so someone else must verify it.');
    }
  }

  /**
   * STOCK-FIX-RP (STK-27): a typed verify weight is accepted only on a second person's signed check
   * (FLOOR-FIX-3's platform.typed_weight_check): the verifier asks (POST /v1/scales/typed-checks), a
   * verifier, supervisor or admin who did not type it signs, and the check is used once, for this
   * figure, by its typist. Locked so two lines cannot spend one sign-off.
   */
  private async useTypedCheck(tx: TransactionSql, checkId: unknown, mg: number, principal: AuthPrincipal, usedFor: string): Promise<void> {
    const id = typeof checkId === 'string' ? checkId : '';
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new ConflictException('A typed weight needs a second person: ask a verifier or supervisor to sign it (Floor devices, Typed weights), then send it with its sign-off.');
    const [c] = await tx<{ status: string; typed_by: string; mg: string }[]>`
      select status, typed_by::text, mg::text from platform.typed_weight_check where check_id = ${id}::uuid for update`;
    if (!c) throw new ConflictException('That typed-weight sign-off was not found.');
    if (c.status === 'PENDING') throw new ConflictException('This typed weight is not signed yet: a verifier or supervisor signs it first.');
    if (c.status === 'USED') throw new ConflictException('That sign-off was already used. Ask for a new one.');
    if (c.typed_by !== principal.userId) throw new ConflictException('That sign-off is for a weight someone else typed.');
    if (Number(c.mg) !== mg) throw new ConflictException('The weight does not match the signed figure.');
    await tx`update platform.typed_weight_check set status = 'USED', used_at = now(), used_for = ${usedFor} where check_id = ${id}::uuid and status = 'APPROVED'`;
  }

  private async assertScaleReading(ref: unknown, mg: number): Promise<void> {
    const id = typeof ref === 'string' ? ref : '';
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new BadRequestException('A weight from the scale names its reading (scaleRef).');
    const [r] = await this.sql`
      select sr.device_id, sr.mg, sr.read_at > now() - (${SCALE_READING_FRESH_MS} * interval '1 millisecond') as fresh
        from platform.scale_reading sr join platform.device_master dm on dm.device_id = sr.device_id
       where sr.scale_reading_id = ${id}::uuid and sr.stable and dm.status <> 'revoked'`;
    if (!r) throw new BadRequestException('That scale reading was not found.');
    if (!r.fresh) throw new ConflictException('That scale reading is too old. Put it on the scale again.');
    if (Number(r.mg) !== mg) throw new ConflictException('The weight does not match the scale reading.');
    // FA-9: a calibrated scale past due, or without a passing check-weight today, is not a scale source.
    const unfit = await scaleUnfitReason(this.sql, String(r.device_id), new Date());
    if (unfit) throw new ConflictException(unfit);
  }

  async verifyLine(jobId: string, lineId: string, body: { actualMg?: unknown; source?: string; scaleRef?: string; weightCheckId?: string }, principal: AuthPrincipal) {
    const actual = Number(body.actualMg);
    if (!Number.isSafeInteger(actual) || actual <= 0) throw new BadRequestException('Enter the weight on the scale.');
    // STOCK-FIX-RP (STK-27): the source is said, never assumed. A missing source used to read as typed,
    // and a typed weight needed nobody's signature (FACTORY.md: readings are never typed; the typed
    // check is a signed fallback). Checked inside the transaction, after the stage and station checks.
    const source = body.source === 'scale' ? 'scale' : body.source === 'typed' ? 'typed' : null;
    // JOURNEY-FIX: a weight filed as from the scale names a fresh, stable reading of exactly this
    // weight from a scale that is not revoked -- packing's resolveWeight rule. Before, any scaleRef
    // (or none) was taken on the client's word, so a typed weight could be filed as weighed.
    if (source === 'scale') await this.assertScaleReading(body.scaleRef, actual);
    return this.sql.begin(async (tx) => {
      const j = await this.lockJob(tx, jobId);
      this.assertStage(j, 'VERIFY', 'verify');
      await this.assertRunning(tx, j);
      await assertHandoff(tx, jobId, 'VERIFY', j.job_no); // C31 (b): the PICKED label was read here
      const ls = await this.lines(tx, jobId);
      this.assertNotPicker(j, ls, principal);
      const l = ls.find((x) => x.floor_line_id === lineId);
      if (!l) throw new NotFoundException('That line is not on this job.');
      if (l.actual_mg !== null) throw new ConflictException(`Line ${l.seq} is already verified.`);
      if (!source) throw new BadRequestException('Say where the weight came from: the scale (with its reading) or typed (with a second person\'s sign-off).');
      if (source === 'typed') await this.useTypedCheck(tx, body.weightCheckId, actual, principal, `${j.job_no} line ${l.seq}`);
      const target = Number(l.target_mg);
      const ok = withinToleranceMg(actual, target, l.tolerance_ppm);
      let sessionId = j.mixing_session_id;
      if (!sessionId) {
        const s = await this.mixing.startSession({ productionOrderId: j.production_order_id } as never, principal);
        sessionId = (s as { secureMixingSessionId: string }).secureMixingSessionId;
        await tx`update production.floor_job set mixing_session_id = ${sessionId} where floor_job_id = ${jobId}`;
      }
      const fc = await this.codes.codeFor(l.material_id);
      // STOCK2-1: the debit will book this reading, so a reading the lot cannot hold stops here.
      const [lot] = await tx<{ uom_code: string | null }[]>`
        select u.uom_code from inventory.inventory_batch ib left join platform.uom_master u on u.uom_id = ib.uom_id where ib.inventory_batch_id = ${l.picked_batch_id}`;
      const bookable = mgToQty(actual, lot?.uom_code) !== null;
      const over = ok && bookable && actual > target;
      const status = !ok ? 'OUT_OF_TOLERANCE' : !bookable ? 'NOT_BOOKABLE' : over ? 'OVER_PICK' : 'ACCEPTED';
      // An ordinary weighing record, in grams (exact to the mg): kept on file whatever the answer.
      await this.weighingRecord(tx, j, sessionId, l, fc?.code ?? codeText('UNCODED', 0), actual, ok, body.scaleRef ?? (source === 'typed' ? 'typed' : null), status, principal.userId);
      if (!ok) {
        return { floorLineId: lineId, seq: l.seq, verified: false, withinTolerance: false, targetMg: target, toleranceMg: toleranceMg(target, l.tolerance_ppm), actualMg: actual,
          message: 'Outside tolerance. Re-weigh, or call a supervisor.' };
      }
      if (!bookable) {
        const step = gramsText(massFactorMg(lot?.uom_code)! / 10000);
        return { floorLineId: lineId, seq: l.seq, verified: false, withinTolerance: true, notBookable: true, targetMg: target, actualMg: actual,
          message: `This lot is kept in ${lot?.uom_code}, which holds ${step} steps, so ${gramsText(actual)} cannot go on its ledger. Bring the weight to a multiple of ${step} and weigh again.` };
      }
      if (over) {
        await tx`update production.floor_line set over_mg = ${actual}, over_source = ${source}, over_read_by = ${principal.userId} where floor_line_id = ${lineId}`;
        await clearAlert(tx as unknown as Sql, `stock_over_pick:${lineId}`, new Date()); // a later reading replaces the figure a supervisor will read
        await raiseAlert(tx as unknown as Sql, {
          kind: 'STOCK_OVER_PICK', station: 'Floor', subjectType: 'FLOOR_LINE', subjectId: lineId,
          title: `${j.job_no} line ${l.seq} weighed over the pick`,
          body: `${gramsText(actual)} against ${gramsText(target)} picked. Next: re-weigh at or under the pick, or a supervisor records why from the Floor queue.`,
          dedupeKey: `stock_over_pick:${lineId}`,
        }, new Date());
        return { floorLineId: lineId, seq: l.seq, verified: false, withinTolerance: true, overPick: true, targetMg: target, actualMg: actual,
          message: `${gramsText(actual - target)} over the pick. The reading is held. Re-weigh, or call a supervisor to record why.` };
      }
      await this.acceptReading(tx, l, actual, source, principal.userId, null);
      const portionLabel = await this.portionLabelTx(tx, j, l, actual, principal, null); // C25d (c)
      return { floorLineId: lineId, seq: l.seq, verified: true, withinTolerance: true, targetMg: target, actualMg: actual, portionLabel };
    });
  }

  private weighingRecord(tx: TransactionSql, j: JobRow, sessionId: string, l: LineRow, code: string, actual: number, ok: boolean, scaleRef: string | null, status: string, by: string) {
    return tx`insert into production.weighing_record (weighing_record_id, production_order_id, secure_mixing_session_id, sequence_no, floor_code,
          target_qty, uom, gross_qty, tare_qty, net_qty, tolerance_pct, within_tolerance, scale_ref, weighed_by, weighed_dt, status, created_by, updated_by)
        values (${uuidv7()}, ${j.production_order_id}, ${sessionId}, ${l.seq}, ${code},
          ${mgToGramText(Number(l.target_mg))}, 'g', ${mgToGramText(actual)}, '0', ${mgToGramText(actual)}, ${(l.tolerance_ppm / 10_000).toFixed(3)}, ${ok},
          ${scaleRef}, ${by}, now(), ${status}, ${by}, ${by})`;
  }

  /** The reading stands: on the line, then on the ledger. `over` is the supervisor's record, if any. */
  private async acceptReading(tx: TransactionSql, l: LineRow, actual: number, source: string, verifiedBy: string, over: { reason: string; by: string } | null) {
    // Written before debited_mg is read: see the note on the ordering in consumption.service.ts.
    await tx`update production.floor_line set actual_mg = ${actual}, weigh_source = ${source}, verified_by = ${verifiedBy}, verified_dt = now(),
        over_mg = ${over ? actual : null}, over_source = ${over ? source : null}, over_read_by = ${over ? verifiedBy : null},
        over_reason = ${over?.reason ?? null}, over_by = ${over?.by ?? null}, over_dt = ${over ? new Date().toISOString() : null}::timestamptz
      where floor_line_id = ${l.floor_line_id}`;
    await clearAlert(tx as unknown as Sql, `stock_over_pick:${l.floor_line_id}`, new Date());
    // STOCK3-2: the order's issued quantity is this weight now, debited or not.
    const [ord] = await tx<{ production_order_id: string }[]>`select production_order_id::text from production.floor_job j join production.floor_line fl on fl.floor_job_id = j.floor_job_id where fl.floor_line_id = ${l.floor_line_id}`;
    if (ord) await settleIssued(tx as unknown as IssuedSql, ord.production_order_id, l.material_id, verifiedBy);
    const [d] = await tx<{ debited_mg: string | null; issue_id: string | null; uom_code: string | null }[]>`
      select fl.debited_mg::text, mii.material_issue_id::text as issue_id, u.uom_code
        from production.floor_line fl
        left join production.material_issue_item mii on mii.material_pick_list_item_id = fl.material_pick_list_item_id and coalesce(mii.status, 'ACTIVE') <> 'REVERSED'
        left join inventory.inventory_batch ib on ib.inventory_batch_id = fl.picked_batch_id
        left join platform.uom_master u on u.uom_id = ib.uom_id
       where fl.floor_line_id = ${l.floor_line_id}`;
    if (d?.debited_mg == null || !d.issue_id) return; // not debited yet: the debit itself takes actual_mg
    const delta = actual - Number(d.debited_mg); // above zero: more left the lot than was debited
    if (delta === 0) return;
    const qty = mgToQty(Math.abs(delta), d.uom_code);
    if (qty === null) throw new ConflictException(`A lot kept in ${d.uom_code} cannot hold this difference exactly.`);
    const signed = delta > 0 ? qty : `-${qty}`;
    const [after] = await tx<{ q: string }[]>`
      update inventory.inventory_batch set quantity_on_hand = coalesce(quantity_on_hand, 0) - ${signed}::numeric, updated_dt = now()
       where inventory_batch_id = ${l.picked_batch_id} returning quantity_on_hand::text as q`;
    if (Number(after?.q) < 0) throw new ConflictException(`The lot does not hold the extra ${gramsText(delta)}. Count the lot before this reading goes on the ledger.`);
    await tx`update production.floor_line set debited_mg = ${actual} where floor_line_id = ${l.floor_line_id}`;
    await tx`insert into inventory.inventory_event_history
        (inventory_batch_id, event_type, event_dt, reference_document_id, reference_document_type, event_qty, performed_by, remarks, status)
      values (${l.picked_batch_id}, 'PRODUCTION_ISSUE_ADJUST', now(), ${d.issue_id}, 'MATERIAL_ISSUE', ${signed}, ${verifiedBy},
        ${delta < 0 ? `verified ${gramsText(actual)}: ${gramsText(-delta)} under the pick stays on the lot` : `verified ${gramsText(actual)}: ${gramsText(delta)} over the pick, supervisor recorded why`}, 'ACTIVE')`;
  }

  /** STOCK2-1: a supervisor records why a held reading stands. Not the picker, and not whoever took it. */
  async approveOverPick(lineId: string, body: { reason?: unknown }, principal: AuthPrincipal) {
    const reason = String(body.reason ?? '').trim().slice(0, 300);
    if (!reason) throw new BadRequestException('Say why more than the pick was used.');
    const [own] = await this.sql<{ floor_job_id: string }[]>`select floor_job_id::text from production.floor_line where floor_line_id = ${lineId}`;
    if (!own) throw new NotFoundException('No such line.');
    return this.sql.begin(async (tx) => {
      const j = await this.lockJob(tx, own.floor_job_id);
      this.assertStage(j, 'VERIFY', 'verify');
      await this.assertRunning(tx, j);
      const ls = await this.lines(tx, j.floor_job_id);
      const l = ls.find((x) => x.floor_line_id === lineId)!;
      if (l.actual_mg !== null || l.over_mg === null) throw new ConflictException(`Line ${l.seq} has no reading held over the pick.`);
      if (j.picked_by === principal.userId || ls.some((x) => x.picked_by === principal.userId)) throw new ForbiddenException('You picked this job, so someone else must record why.');
      if (l.over_read_by === principal.userId) throw new ForbiddenException('You took this reading, so someone else must record why.');
      const actual = Number(l.over_mg), by = l.over_read_by!;
      const fc = await this.codes.codeFor(l.material_id);
      await this.weighingRecord(tx, j, j.mixing_session_id!, l, fc?.code ?? codeText('UNCODED', 0), actual, true, 'supervisor', 'ACCEPTED', by);
      await this.acceptReading(tx, l, actual, l.over_source ?? 'typed', by, { reason, by: principal.userId });
      const portionLabel = await this.portionLabelTx(tx, j, l, actual, principal, null); // C25d (c)
      return { floorLineId: lineId, seq: l.seq, verified: true, withinTolerance: true, actualMg: actual, jobNo: j.job_no, portionLabel };
    });
  }

  async completeVerify(jobId: string, principal: AuthPrincipal) {
    return this.sql.begin(async (tx) => {
      const j = await this.lockJob(tx, jobId);
      this.assertStage(j, 'VERIFY', 'finish verifying');
      await this.assertRunning(tx, j);
      await assertHandoff(tx, jobId, 'VERIFY', j.job_no); // C31 (b)
      const ls = await this.lines(tx, jobId);
      this.assertNotPicker(j, ls, principal);
      const open = ls.filter((l) => l.actual_mg === null);
      if (open.length) throw new ConflictException(`${open.length} line(s) not weighed yet: ${open.map((l) => l.seq).join(', ')}.`);
      await tx`update production.floor_job set stage = 'MIX', verified_by = ${principal.userId}, verified_dt = now() where floor_job_id = ${jobId}`;
      const station = placed(await placeJob(tx, jobId, principal.userId)); // E090: queued at a mixing station
      const label = await this.printTx(tx, jobId, 'VERIFIED', principal, null);
      return { stage: 'MIX', label, station };
    });
  }

  /* ── 3 Mixer ─────────────────────────────────────────────────────────────────────────── */

  async mixView(jobId: string) {
    const j = await this.job(jobId);
    const steps = await this.sql<{ seq: number; instruction: string; done_by: string | null; done_dt: string | null }[]>`
      select seq, instruction, done_by, done_dt::text from production.floor_mix_step where floor_job_id = ${jobId} order by seq`;
    const next = steps.find((s) => !s.done_dt);
    return {
      floorJobId: j.floor_job_id, jobNo: j.job_no, stage: j.stage, orderRef: j.order_ref, tote: j.tote, batchNo: j.batch_no,
      stop: await this.openStop(this.sql, jobId),
      handoff: await this.handoffState(j, 'MIX'),
      steps: steps.map((s) => ({ seq: s.seq, instruction: s.instruction, done: !!s.done_dt, doneDt: s.done_dt, next: next?.seq === s.seq })),
    };
  }

  private assertNotVerifier(j: JobRow, principal: AuthPrincipal) {
    if (j.verified_by === principal.userId) throw new ForbiddenException('You verified this job, so someone else must mix it.');
  }

  /* ── STOCK-FIX-RP (STK-15, D-1 / LD-35, WO-FLOOR-6): the mixer's scoped name reveal ─────────────
   * The mixer assigned to a batch, by name, may see the material NAME of the CURRENT step of the
   * ACTIVE batch: one name, beside its floor code, never a list, a share, a weight or a print, and
   * every view is logged (who, job, step, line, when; never the name). The moment the step is
   * confirmed it is no longer the current step, so its name is no longer served. Pickers and
   * verifiers hold no reveal permission, and an unassigned mixer is refused like anyone else. */

  /** The mixer a job is assigned to, if any (read under the caller's lock). */
  private async assignedMixer(sql: Sql | TransactionSql, jobId: string): Promise<string | null> {
    const [r] = await sql<{ m: string | null }[]>`select mixer_assigned_to as m from production.floor_job where floor_job_id = ${jobId}`;
    return r?.m ?? null;
  }

  /** Once a job has an assigned mixer, only that mixer moves its steps. */
  private async assertAssignedMixerIfAny(tx: TransactionSql, j: JobRow, principal: AuthPrincipal) {
    const m = await this.assignedMixer(tx, j.floor_job_id);
    if (m && m !== principal.userId) throw new ForbiddenException(`${j.job_no} is assigned to another mixer.`);
  }

  /** POST /v1/floor/jobs/:id/mix/assign — a supervisor assigns the batch to one mixer, by user. */
  async assignMixer(jobId: string, userId: string, principal: AuthPrincipal) {
    const who = String(userId ?? '').trim();
    if (!/^[0-9a-f-]{36}$/i.test(who)) throw new BadRequestException('Name the mixer by their user id.');
    return this.sql.begin(async (tx) => {
      const j = await this.lockJob(tx, jobId);
      if (j.stage === 'DONE') throw new ConflictException(`${j.job_no} is already finished.`);
      if (j.verified_by === who || j.picked_by === who) throw new ConflictException('The person who picked or verified this job cannot mix it.');
      const [m] = await tx<{ ok: boolean }[]>`
        select exists (select 1 from iam.user_master u join iam.user_role_mapping urm on urm.user_id = u.user_id
                         join iam.role_master r on r.role_id = urm.role_id
                        where u.user_id::text = ${who} and lower(r.role_code) = 'mixer' and coalesce(u.is_active, true)) as ok`;
      if (!m?.ok) throw new ConflictException('That person is not an active mixer.');
      const before = await this.assignedMixer(tx, jobId);
      if (before && before !== who) {
        const [mixing] = await tx<{ n: number }[]>`select count(*)::int as n from production.floor_mix_step where floor_job_id = ${jobId} and done_dt is not null`;
        // FIX-RP (Test_Cases E090): a batch stays with its mixer once mixing starts, UNLESS that
        // mixer is no longer available (account suspended, role removed): the batch is then handed
        // to an eligible mixer rather than left stranded with nobody allowed to finish it.
        if ((mixing?.n ?? 0) > 0 && (await this.mixerAvailable(tx, before))) throw new ConflictException(`${j.job_no} is already being mixed by its assigned mixer.`);
      }
      await tx`update production.floor_job set mixer_assigned_to = ${who}, mixer_assigned_by = ${principal.userId}, mixer_assigned_dt = now() where floor_job_id = ${jobId}`;
      return { floorJobId: jobId, jobNo: j.job_no, mixerAssignedTo: who };
    });
  }

  /** FIX-RP (E090): an active account that still holds the mixer role. FA-15: and that RAC OS has not marked
   *  away today (checked out, on leave, absent: floor/mixer-attendance.ts). No mark is not absence. */
  private async mixerAvailable(sql: Sql | TransactionSql, userId: string): Promise<boolean> {
    const [m] = await sql<{ ok: boolean }[]>`
      select exists (select 1 from iam.user_master u join iam.user_role_mapping urm on urm.user_id = u.user_id
                       join iam.role_master r on r.role_id = urm.role_id
                      where u.user_id::text = ${userId} and lower(r.role_code) = 'mixer' and coalesce(u.is_active, true)
                        and upper(coalesce(u.status, 'ACTIVE')) = 'ACTIVE' and coalesce(urm.status, 'ACTIVE') <> 'INACTIVE'
                        and not ${sql.unsafe(awayTodaySql('u.user_id'))}) as ok`;
    return !!m?.ok;
  }

  /** FA-15: RAC OS's latest attendance mark today for a user (checked_out, leave, absent, present), or null. */
  private async attendanceToday(sql: Sql | TransactionSql, userId: string): Promise<string | null> {
    const [a] = await sql<{ status: string | null }[]>`
      select sa.status from iam.user_master u join bridge.staff_attendance sa on sa.staff_id = u.alembic_subject
       where u.user_id::text = ${userId} and sa.day = ${sql.unsafe(INDIA_TODAY_SQL)}
       order by sa.at desc, sa.recorded_at desc limit 1`;
    return a?.status ?? null;
  }

  /** FIX-RP (Test_Cases P28, E090, E095): the mixer the system would give this batch: an available
   *  mixer who did not pick or verify it, with the fewest batches already assigned and not finished
   *  (ties: the one who has waited longest since their last assignment, then by id). People only. */
  async suggestMixer(sql: Sql | TransactionSql, jobId: string): Promise<{ userId: string; name: string | null; openBatches: number } | null> {
    const [j] = await sql<{ picked_by: string | null; verified_by: string | null }[]>`select picked_by, verified_by from production.floor_job where floor_job_id = ${jobId}`;
    const rows = await sql<{ id: string; name: string | null; open: number; last: string | null }[]>`
      select u.user_id::text as id, min(u.user_name) as name,
             (select count(*)::int from production.floor_job f where f.mixer_assigned_to = u.user_id::text and f.stage <> 'DONE' and f.floor_job_id <> ${jobId}) as open,
             (select max(f.mixer_assigned_dt)::text from production.floor_job f where f.mixer_assigned_to = u.user_id::text) as last
        from iam.user_master u join iam.user_role_mapping urm on urm.user_id = u.user_id
        join iam.role_master r on r.role_id = urm.role_id
       where lower(r.role_code) = 'mixer' and coalesce(u.is_active, true) and upper(coalesce(u.status, 'ACTIVE')) = 'ACTIVE'
         and coalesce(urm.status, 'ACTIVE') <> 'INACTIVE'
         and u.user_id::text <> all(${[j?.picked_by ?? '', j?.verified_by ?? '']}::text[])
         and not ${sql.unsafe(awayTodaySql('u.user_id'))}
       group by u.user_id
       order by 3 asc, 4 asc nulls first, 1 asc
       limit 1`;
    return rows[0] ? { userId: rows[0].id, name: rows[0].name, openBatches: rows[0].open } : null;
  }

  /** POST /v1/floor/jobs/:id/mix/auto-assign — FIX-RP (P28, E090, E095): the system assigns the batch
   *  to suggestMixer's choice, through assignMixer's own checks. Idempotent while the holder is
   *  available; a batch whose mixer is unavailable is handed on. */
  async autoAssignMixer(jobId: string, principal: AuthPrincipal) {
    const held = await this.assignedMixer(this.sql, jobId);
    if (held && (await this.mixerAvailable(this.sql, held))) {
      const j = await this.job(jobId);
      return { floorJobId: jobId, jobNo: j.job_no, mixerAssignedTo: held, changed: false, why: 'The assigned mixer is available, so the batch stays with them.' };
    }
    const pick = await this.suggestMixer(this.sql, jobId);
    if (!pick) throw new ConflictException('No available mixer can take this batch: everyone eligible is away, or picked or verified it.');
    const r = await this.assignMixer(jobId, pick.userId, principal);
    return { ...r, changed: true, why: held
      ? `The assigned mixer is not available; handed to the available mixer with the fewest open batches (${pick.openBatches}).`
      : `Assigned to the available mixer with the fewest open batches (${pick.openBatches}).` };
  }

  /** GET /v1/floor/jobs/:id/mix/assignment — STAGE-2-RP (STK-38): what the supervisor's "Assign mixer"
   *  control shows: who holds the batch, and the people who may be given it. People only (a user id
   *  and the name on their account); no material, no step, no code. `cannot` says why a mixer may not
   *  take THIS batch, in the words assignMixer refuses with, so the control never offers a refusal. */
  async mixAssignment(jobId: string) {
    const j = await this.job(jobId);
    const [a] = await this.sql<{ who: string | null; at: string | null; by: string | null; done: number }[]>`
      select fj.mixer_assigned_to as who, fj.mixer_assigned_dt::text as at, fj.mixer_assigned_by as by,
             (select count(*)::int from production.floor_mix_step s where s.floor_job_id = fj.floor_job_id and s.done_dt is not null) as done
        from production.floor_job fj where fj.floor_job_id = ${jobId}`;
    const people = await this.sql<{ id: string; name: string | null }[]>`
      select distinct u.user_id::text as id, u.user_name as name
        from iam.user_master u join iam.user_role_mapping urm on urm.user_id = u.user_id
        join iam.role_master r on r.role_id = urm.role_id
       where lower(r.role_code) = 'mixer' and coalesce(u.is_active, true)
       order by 2, 1`;
    const nameOf = (id: string | null) => (id ? people.find((p) => p.id === id)?.name ?? null : null);
    const assignedName = a?.who
      ? nameOf(a.who) ?? (await this.sql<{ name: string | null }[]>`select user_name as name from iam.user_master where user_id::text = ${a.who}`)[0]?.name ?? null
      : null;
    return {
      floorJobId: jobId, jobNo: j.job_no, stage: j.stage,
      assigned: a?.who ? { userId: a.who, name: assignedName, assignedAt: a.at, assignedBy: a.by, available: await this.mixerAvailable(this.sql, a.who),
        /** FA-15: RAC OS's mark for them today (`checked_out`, `leave`, `absent`, `present`), or null when it sent none. */
        attendance: await this.attendanceToday(this.sql, a.who) } : null,
      /** FIX-RP (P28, E090): who the system would assign (auto-assign), or null when nobody can. */
      suggested: await this.suggestMixer(this.sql, jobId),
      /** true once a mixing step is done: the batch then stays with its mixer (assignMixer refuses a change). */
      mixingStarted: (a?.done ?? 0) > 0,
      mixers: people.map((p) => ({
        userId: p.id, name: p.name ?? 'A mixer with no name on their account',
        cannot: p.id === j.verified_by || p.id === j.picked_by ? 'They picked or verified this job, so they cannot mix it.' : null,
      })),
    };
  }

  /** POST /v1/floor/jobs/:id/mix/reveal — the current step's material name, to its assigned mixer. */
  async revealCurrentStep(jobId: string, body: { seq?: number }, principal: AuthPrincipal) {
    // Defence in depth: the route already demands this permission.
    if (!principal.permissions.includes('production:floor_mix:reveal_name')) throw new ForbiddenException('Only a mixer sees a material name, and only on their own batch.');
    return this.sql.begin(async (tx) => {
      const j = await this.lockJob(tx, jobId);
      if (j.stage !== 'MIX' || j.oil_batch_id) throw new ConflictException(`${j.job_no} is not a batch being mixed, so no name is shown.`);
      await this.assertRunning(tx, j);
      this.assertNotVerifier(j, principal);
      const mixer = await this.assignedMixer(tx, jobId);
      if (!mixer) throw new ForbiddenException(`${j.job_no} has no assigned mixer, so no name is shown. A supervisor assigns it first.`);
      if (mixer !== principal.userId) throw new ForbiddenException(`${j.job_no} is assigned to another mixer.`);
      const [step] = await tx<{ seq: number; instruction: string }[]>`
        select seq, instruction from production.floor_mix_step where floor_job_id = ${jobId} and done_dt is null order by seq limit 1`;
      if (!step) throw new ConflictException('Every step is done: nothing is shown.');
      if (body.seq !== undefined && body.seq !== step.seq) throw new ForbiddenException(`Only the current step (${step.seq}) is shown.`);
      const [line] = await tx<{ floor_line_id: string; material_id: string }[]>`
        select floor_line_id::text, material_id::text from production.floor_line where floor_job_id = ${jobId} and seq = ${step.seq}`;
      if (!line || !step.instruction.startsWith(`Add line ${step.seq}:`)) throw new ConflictException(`Step ${step.seq} adds no material, so there is no name to show.`);
      const [m] = await tx<{ name: string | null }[]>`select material_name as name from masterdata.material where material_id = ${line.material_id}`;
      const fc = await this.codes.codeFor(line.material_id);
      await tx`insert into production.floor_mix_reveal (floor_mix_reveal_id, floor_job_id, step_seq, floor_line_id, revealed_to)
               values (${uuidv7()}, ${jobId}, ${step.seq}, ${line.floor_line_id}, ${principal.userId})`;
      return { jobNo: j.job_no, seq: step.seq, code: fc?.code ?? null, name: m?.name ?? null, shownUntil: 'this step is confirmed' };
    });
  }

  /** GET /v1/floor/jobs/:id/mix/reveals — the reveal log for a supervisor: who, step, when. No names. */
  async revealLog(jobId: string) {
    const j = await this.job(jobId);
    const rows = await this.sql<{ seq: number; who: string; at: string; person: string | null }[]>`
      select r.step_seq as seq, r.revealed_to as who, r.revealed_dt::text as at, u.user_name as person
        from production.floor_mix_reveal r left join iam.user_master u on u.user_id::text = r.revealed_to
       where r.floor_job_id = ${jobId} order by r.revealed_dt, r.floor_mix_reveal_id`;
    return { floorJobId: jobId, jobNo: j.job_no, items: rows.map((r) => ({ stepSeq: r.seq, revealedTo: r.who, revealedToName: r.person, revealedAt: r.at })) };
  }

  async doStep(jobId: string, seq: number, principal: AuthPrincipal) {
    return this.sql.begin(async (tx) => {
      const j = await this.lockJob(tx, jobId);
      this.assertStage(j, 'MIX', 'mix');
      await this.assertRunning(tx, j);
      await assertHandoff(tx, jobId, 'MIX', j.job_no); // C31 (b): the VERIFIED label was read here
      this.assertNotVerifier(j, principal);
      await this.assertAssignedMixerIfAny(tx, j, principal); // STK-15
      const steps = await tx<{ seq: number; instruction: string; done_dt: string | null }[]>`
        select seq, instruction, done_dt::text from production.floor_mix_step where floor_job_id = ${jobId} order by seq`;
      const step = steps.find((s) => s.seq === seq);
      if (!step) throw new NotFoundException(`No step ${seq} on this job.`);
      if (step.done_dt) throw new ConflictException(`Step ${seq} is already done.`);
      const next = steps.find((s) => !s.done_dt)!;
      if (next.seq !== seq) throw new ConflictException(`Do step ${next.seq} first: steps run in order.`);
      await tx`update production.floor_mix_step set done_by = ${principal.userId}, done_dt = now() where floor_job_id = ${jobId} and seq = ${seq}`;
      if (j.mixing_session_id) {
        await this.mixing.logStep(j.mixing_session_id, { stepSequence: seq, stepDescription: step.instruction } as never, principal);
      }
      return { seq, done: true };
    });
  }

  /**
   * FA-11: the mixer weighs the batch off the mixer (`outputMg`, integer mg) and the batch is booked at
   * that, never at the sum of the inputs: vessel hold-up and evaporation are real, and booking the inputs
   * put oil in the ledger that did not exist. Booked at most at the inputs (mass is never created); heavier
   * than the inputs beyond the plant tolerance is a mis-weigh and refused. Input, output, who and when
   * are kept on the job. Output below what the order needs raises a floor alert for the planner.
   */
  async completeMix(jobId: string, principal: AuthPrincipal, output?: { outputMg?: unknown }) {
    const outputMg = output?.outputMg;
    // FA-11: a floor screen loaded before this release still sends Mix finish with no weight. Refuse it
    // (nothing is booked) and say how to get the new screen; never book zero or the inputs' weight.
    if (outputMg === undefined || outputMg === null) {
      throw new BadRequestException('This screen is out of date: reload the app (close and reopen it), then weigh the batch off the mixer and enter its weight. Nothing was booked.');
    }
    if (typeof outputMg !== 'number' || !Number.isSafeInteger(outputMg) || outputMg <= 0) {
      throw new BadRequestException('Weigh the batch off the mixer and enter its weight: the batch is booked at what came out, not at what went in.');
    }
    return this.sql.begin(async (tx) => {
      const j = await this.lockJob(tx, jobId);
      this.assertStage(j, 'MIX', 'finish mixing');
      await this.assertRunning(tx, j);
      await assertHandoff(tx, jobId, 'MIX', j.job_no); // C31 (b)
      this.assertNotVerifier(j, principal);
      await this.assertAssignedMixerIfAny(tx, j, principal); // STK-15
      const open = await tx<{ seq: number }[]>`select seq from production.floor_mix_step where floor_job_id = ${jobId} and done_dt is null order by seq`;
      if (open.length) throw new ConflictException(`${open.length} step(s) still open: ${open.map((s) => s.seq).join(', ')}.`);
      const ls = await this.lines(tx, jobId);
      // FA-11: checked before the mixing session is closed (that write is not in this transaction).
      const inputMg = ls.reduce((a, l) => a + Number(l.actual_mg ?? 0), 0);
      if (outputMg > inputMg && !withinToleranceMg(outputMg, inputMg, defaultTolerancePpm())) {
        throw new ConflictException(`The batch weighs ${gramsText(outputMg)}, more than the ${gramsText(inputMg)} that went in: tare the vessel and weigh it again.`);
      }
      const yymm = new Date().toISOString().slice(2, 7).replace('-', '');
      const batchNo = `B-${yymm}-${j.job_no.replace(/^J-/, '')}`;
      if (!j.mixing_session_id) throw new ConflictException('No mixing session on this job: it was never weighed.');
      await this.mixing.endSession(j.mixing_session_id, {} as never, principal);
      // The batch, in grams, with one consumption row per raw lot used: the genealogy a recall reads.
      const producedMg = Math.min(outputMg, inputMg);
      const [g] = await tx<{ uom_id: string }[]>`select uom_id::text from platform.uom_master where lower(uom_code) in ('g', 'gm', 'gram', 'grams') order by uom_code limit 1`;
      // PROM-4: the floor mints the batch number itself (above) and hands it in as assigned; nobody types it.
      const made = await this.batches.produceOilBatch({
        productionOrderId: j.production_order_id,
        secureMixingSessionId: j.mixing_session_id,
        producedQty: producedMg / 1000,
        producedMg, // STOCK-FIX-RP (STK-10): the oil ledger's MADE row, exact in mg
        uomId: g?.uom_id,
        consumption: ls.map((l) => ({ consumedForDocumentId: l.picked_batch_id!, consumedQty: Number(l.actual_mg) / 1000, uomId: g?.uom_id })),
      } as never, principal, { batchNumber: batchNo, by: 'floor_station' });
      const oilBatchId = (made as { batch: { oilBatchId: string } }).batch.oilBatchId;
      await tx`update production.floor_job set stage = 'DONE', mixed_by = ${principal.userId}, mixed_dt = now(), batch_no = ${batchNo}, oil_batch_id = ${oilBatchId},
                 input_mg = ${inputMg}, output_mg = ${outputMg}, output_by = ${principal.userId}, output_dt = now()
        where floor_job_id = ${jobId}`;
      // FA-11: what the order needs, in mg, when it is in a mass unit (else the comparison is not made).
      const [po] = await tx<{ qty: string | null; uom_code: string | null }[]>`
        select o.order_qty::text as qty, u.uom_code from production.production_order o left join platform.uom_master u on u.uom_id = o.uom_id
         where o.production_order_id = ${j.production_order_id}`;
      const neededMg = po?.qty ? qtyToMgExact(po.qty, po.uom_code) : null;
      const shortMg = neededMg !== null && producedMg < neededMg ? neededMg - producedMg : 0;
      const yieldPpm = Number((BigInt(producedMg) * 1_000_000n) / BigInt(inputMg));
      if (shortMg > 0) {
        await raiseAlert(tx as unknown as Sql, {
          kind: 'BATCH_SHORT', station: 'Floor', subjectType: 'FLOOR_JOB', subjectId: jobId,
          title: `${j.job_no}: batch ${batchNo} is short of its order`,
          body: `Made ${gramsText(producedMg)} against ${gramsText(neededMg!)} ordered: short by ${gramsText(shortMg)} (${gramsText(inputMg)} went in). Planner: top up with another run, or tell sales the order will be short.`,
          dedupeKey: `batch_short:${jobId}`,
        }, new Date());
      }
      const label = await this.printTx(tx, jobId, 'MIXED', principal, null);
      return { stage: 'DONE', batchNo, oilBatchId, label, inputMg, outputMg, bookedMg: producedMg, lossMg: inputMg - producedMg, yieldPpm, shortMg };
    });
  }

  /* ── C31 (b): the previous label, read before the station starts ─────────────────────── */

  private async handoffState(j: JobRow, stage: 'VERIFY' | 'MIX') {
    const last = await lastHandoff(this.sql, j.floor_job_id, stage);
    return { stage, read: LABEL_READ[stage], expect: [j.tote, j.job_no].filter(Boolean), done: !!last, last };
  }

  /** POST /v1/floor/jobs/:id/{verify|mix}/handoff — the receiving station reads the previous label. */
  async handoff(jobId: string, stage: 'VERIFY' | 'MIX', body: { code?: unknown; source?: unknown; reason?: unknown }, principal: AuthPrincipal) {
    return this.sql.begin(async (tx) => {
      const j = await this.lockJob(tx, jobId);
      this.assertStage(j, stage, stage === 'VERIFY' ? 'verify' : 'mix');
      const r = await recordHandoff(tx, { subjectType: 'FLOOR_JOB', subjectId: jobId, stage, expected: [j.tote, j.job_no], code: body.code, source: body.source, reason: body.reason, by: principal.userId });
      return { floorJobId: jobId, jobNo: j.job_no, ...r };
    });
  }

  /* ── C25d (c): one label per weighed portion ─────────────────────────────────────────────
   * The formulator weighs out each portion and labels it. The label carries the material's FLOOR CODE
   * (never its name: the floor works in code names), the weighed quantity and its unit, the job and the
   * picked lot, so a portion set down beside the vessel is still identified. The scan code is the
   * portion's own opaque id (job number + line). A second label for a portion is a REPRINT with a reason. */
  private async portionLabelTx(tx: TransactionSql, j: JobRow, l: LineRow, actualMg: number, principal: AuthPrincipal, reason: string | null) {
    const [prior] = await tx`select 1 from production.floor_portion_label where floor_line_id = ${l.floor_line_id} limit 1`;
    const reprint = !!prior;
    if (reprint && !String(reason ?? '').trim()) throw new BadRequestException('A reprint needs a reason: two labels on one portion is a mix-up risk.');
    const [row] = await tx<{ id: string; printed_dt: string }[]>`
      insert into production.floor_portion_label (floor_portion_label_id, floor_line_id, reprint, reason, printed_by)
      values (${uuidv7()}, ${l.floor_line_id}, ${reprint}, ${reprint ? String(reason).trim().slice(0, 300) : null}, ${principal.userId})
      returning floor_portion_label_id::text as id, printed_dt::text`;
    const fc = await this.codes.codeFor(l.material_id);
    const [lot] = await tx<{ batch_number: string | null; barcode: string | null }[]>`
      select rb.batch_number, lb.barcode from inventory.inventory_batch ib
        left join inventory.rm_batch_master rb on rb.rm_batch_id = ib.rm_batch_id
        left join inventory.lot_barcode lb on lb.inventory_batch_id = ib.inventory_batch_id
       where ib.inventory_batch_id = ${l.picked_batch_id}`;
    const [u] = await tx<{ user_name: string | null; email: string | null }[]>`select user_name, email from iam.user_master where user_id::text = ${principal.userId}`;
    return {
      kind: 'PORTION' as const, floorPortionLabelId: row!.id, reprint, portionCode: portionCode(j.job_no, l.seq),
      // A line with no floor code yet is printed as such, never with the material's name.
      floorCode: fc?.code ?? 'NO FLOOR CODE', colourName: fc?.colourName ?? null, initial: fc?.initial ?? null,
      qtyMg: actualMg, qtyText: gramsText(actualMg), unit: 'g', jobNo: j.job_no, seq: l.seq,
      lot: lot?.batch_number ?? lot?.barcode ?? null, person: u?.user_name ?? u?.email ?? principal.userId, printedDt: row!.printed_dt,
    };
  }

  /** POST /v1/floor/jobs/:id/lines/:line/portion-label — a weighed portion's label again (REPRINT, with a reason). */
  async portionLabel(jobId: string, lineId: string, reason: string | null, principal: AuthPrincipal) {
    return this.sql.begin(async (tx) => {
      const j = await this.lockJob(tx, jobId);
      const l = (await this.lines(tx, jobId)).find((x) => x.floor_line_id === lineId);
      if (!l) throw new NotFoundException('That line is not on this job.');
      if (l.actual_mg === null) throw new ConflictException(`Line ${l.seq} is not weighed yet, so it has no portion label.`);
      return this.portionLabelTx(tx, j, l, Number(l.actual_mg), principal, reason);
    });
  }

  /* ── hand-off labels ─────────────────────────────────────────────────────────────────── */

  private async printTx(tx: TransactionSql, jobId: string, kind: LabelKind, principal: AuthPrincipal, reason: string | null) {
    const [prior] = await tx`select 1 from production.floor_label where floor_job_id = ${jobId} and kind = ${kind} limit 1`;
    const reprint = !!prior;
    if (reprint && !String(reason ?? '').trim()) throw new BadRequestException('A reprint needs a reason: a duplicate label is a recall risk.');
    const [row] = await tx<{ floor_label_id: string; printed_dt: string }[]>`
      insert into production.floor_label (floor_label_id, floor_job_id, kind, reprint, reason, printed_by)
      values (${uuidv7()}, ${jobId}, ${kind}, ${reprint}, ${reprint ? String(reason).trim() : null}, ${principal.userId})
      returning floor_label_id, printed_dt::text`;
    return this.labelPayload(tx, jobId, kind, row!.floor_label_id, row!.printed_dt, reprint, principal.userId);
  }

  private async labelPayload(sql: Sql | TransactionSql, jobId: string, kind: LabelKind, labelId: string, printedDt: string, reprint: boolean, userId: string) {
    const [j] = await sql<{ job_no: string; order_ref: string | null; tote: string | null; batch_no: string | null }[]>`
      select job_no, order_ref, tote, batch_no from production.floor_job where floor_job_id = ${jobId}`;
    const [u] = await sql<{ user_name: string | null; email: string | null }[]>`select user_name, email from iam.user_master where user_id::text = ${userId}`;
    const lots = await sql<{ batch_number: string | null; barcode: string | null }[]>`
      select rb.batch_number, lb.barcode from production.floor_line l
        left join inventory.inventory_batch ib on ib.inventory_batch_id = l.picked_batch_id
        left join inventory.rm_batch_master rb on rb.rm_batch_id = ib.rm_batch_id
        left join inventory.lot_barcode lb on lb.inventory_batch_id = l.picked_batch_id
       where l.floor_job_id = ${jobId} order by l.seq`;
    return {
      floorLabelId: labelId, kind, reprint, jobNo: j!.job_no, orderRef: j!.order_ref, tote: j!.tote, batchNo: j!.batch_no,
      person: u?.user_name ?? u?.email ?? userId, printedDt,
      lots: lots.map((x) => x.batch_number ?? x.barcode).filter(Boolean),
    };
  }

  /** Reprint (or a first print missed by a dead printer): REPRINT with a reason, logged. */
  async print(jobId: string, kind: LabelKind, reason: string | null, principal: AuthPrincipal) {
    if (!['PICKED', 'VERIFIED', 'MIXED'].includes(kind)) throw new BadRequestException('Labels are PICKED, VERIFIED or MIXED.');
    return this.sql.begin(async (tx) => {
      const j = await this.lockJob(tx, jobId);
      const reached = { PICKED: j.picked_dt, VERIFIED: j.verified_dt, MIXED: j.mixed_dt }[kind];
      if (!reached) throw new ConflictException(`${j.job_no} has not reached ${kind} yet.`);
      return this.printTx(tx, jobId, kind, principal, reason);
    });
  }
}
