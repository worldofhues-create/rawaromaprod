/**
 * FIX-RP (Test_Cases E231, E024) — two read-only facts ALEMBIC asks over the signed Facts channel
 * (facts.controller.ts: HMAC over `timestamp.nonce.body`, single-use nonce, caller re-checked
 * against RawProd's own grants). Both are answered from what RawProd already computes, never a
 * second planner:
 *
 *   manufacture_next  E231 "What should be manufactured next?" ALEMBIC's U12 ranked by demand
 *                     alone because capacity lives here. This is the per-SKU answer of the
 *                     stock-cover engine (planning/cover.service.ts: demand from ALEMBIC's own
 *                     requirements, stock, measured station + QC + maceration lead time, raw-stock
 *                     check, holds, the planning.cover policy) joined to the floor's capacity
 *                     (open jobs per station, measured station medians). `feasible` is true only
 *                     when every input says yes; anything unmeasured or unchecked is not feasible.
 *   ready_date        E024 "an evidence-backed delivery commitment", RawProd's half: when ALEMBIC's
 *                     order is predicted ready, and from what. A job on the floor reads the floor
 *                     queue's own prediction (pipeline.ts predictLate, measured medians); a job not
 *                     yet on the floor reads the cover lead time for its SKU. No measurement means
 *                     `readyBy: null` and the reason, never a guess.
 *
 * FORMULA IS CORE IP. Neither answer carries a material, a floor code, a share, a quantity of any
 * ingredient, a formula name or a version id: a material identity joined to a product IS the
 * formula. Counts, statuses and dates only. The cover engine's prose (`why`) is NOT passed on,
 * because it names short materials by floor code beside the SKU.
 */
import type { Sql } from 'postgres';
import { PolicyService } from '../policy/policy.service.js';
import { CoverService } from '../planning/cover.service.js';
import { FloorCodeService } from '../floor/floor-code.service.js';
import { FloorQueueService } from '../floor/floor-queue.service.js';
import { stationMedians } from '../floor/pipeline.js';

const DAY = 86_400_000;

export interface ManufactureNextItem {
  sku: string;
  status: 'SUGGEST' | 'NONE' | 'HOLD' | 'BLOCKED' | 'LOCKED';
  suggestedUnits: number;
  forecastPerWeek: number;
  availableUnits: number;
  leadDays: number | null;
  earliestStartAt: string | null;
  readyBy: string | null;
  rawChecked: boolean;
  rawShortLines: number;
  rawUncheckedLines: number;
  holds: number;
  formulaLinked: boolean;
  planBlocked: string | null;
  feasible: boolean;
  notFeasibleBecause: string[];
}

export interface ManufactureNext {
  asOf: string;
  policy: { published: boolean; version: number | null };
  capacity: {
    openJobsByStage: { PICK: number; VERIFY: number; MIX: number };
    waitingOnStock: number;
    measuredJobs: number;
    stationDays: number | null;
    qcDays: number | null;
    pickFreeAt: string | null;
  };
  items: ManufactureNextItem[];
}

function services(sql: Sql) {
  const policies = new PolicyService(sql);
  const codes = new FloorCodeService(sql);
  return { cover: new CoverService(sql, policies), queue: new FloorQueueService(sql, policies, codes) };
}

/** Station medians measured from finished floor jobs (the same 50 jobs cover/queue read). */
async function medians(sql: Sql) {
  const done = await sql<{ created_dt: string; picked_dt: string | null; verified_dt: string | null; mixed_dt: string | null }[]>`
    select created_dt::text, picked_dt::text, verified_dt::text, mixed_dt::text from production.floor_job
     where stage = 'DONE' and mixed_dt is not null order by mixed_dt desc limit 50`;
  return stationMedians(done.map((d) => ({ createdDt: d.created_dt, pickedDt: d.picked_dt, verifiedDt: d.verified_dt, mixedDt: d.mixed_dt })));
}

export async function manufactureNext(sql: Sql, opts: { sku?: string | null; at?: Date } = {}): Promise<ManufactureNext> {
  const now = opts.at ?? new Date();
  const { cover } = services(sql);
  const c = await cover.compute({ sku: opts.sku ?? null, at: now });

  const stages = await sql<{ stage: string; n: number }[]>`
    select stage, count(*)::int as n from production.floor_job where stage in ('PICK', 'VERIFY', 'MIX') group by stage`;
  const open = { PICK: 0, VERIFY: 0, MIX: 0 };
  for (const s of stages) open[s.stage as keyof typeof open] = s.n;
  const m = await medians(sql);
  // The pick station is the floor's entry: a new batch starts when the jobs already queued there
  // have been picked, at the measured pick median. Unmeasured: no start date is given.
  const pickFreeAt = m.PICK == null ? null : new Date(now.getTime() + open.PICK * m.PICK).toISOString();
  // Jobs at PICK whose lines no released lot can hold (the floor queue's own readiness rule).
  const { queue } = services(sql);
  const waitingOnStock = (await queue.jobs('PICK')).filter((j) => !j.ready).length;

  const items: ManufactureNextItem[] = [];
  for (const it of c.items) {
    const [p] = await sql<{ formula_id: string | null }[]>`
      select pm.formula_id::text from packaging.product_sku s join packaging.product_master pm on pm.product_id = s.product_id
       where s.sku_code = ${it.sku} limit 1`;
    const [blk] = await sql<{ reason: string | null }[]>`
      select produce_block_reason as reason from bridge.production_requirement
       where mapped_sku = ${it.sku} and production_order_id is null and produce_block_reason is not null
       order by produce_blocked_at desc nulls last limit 1`;
    const rawShortLines = it.raw.short.filter((l) => l.shortQty !== null).length;
    const rawUncheckedLines = it.raw.short.filter((l) => l.shortQty === null).length;
    const leadDays = it.numbers.leadDays;
    const earliestStartAt = it.status === 'SUGGEST' ? pickFreeAt : null;
    const readyBy = earliestStartAt && leadDays != null ? new Date(Date.parse(earliestStartAt) + leadDays * DAY).toISOString() : null;
    const why: string[] = [];
    if (it.status !== 'SUGGEST') why.push(`cover status ${it.status}`);
    if (!p?.formula_id) why.push('no formula linked to the product');
    if (blk?.reason) why.push(`planning blocked: ${blk.reason}`);
    if (it.status === 'SUGGEST' && !it.raw.checked) why.push('raw stock not checked (no earlier production order gives a bill of materials)');
    if (rawShortLines) why.push(`${rawShortLines} raw line(s) short`);
    if (rawUncheckedLines) why.push(`${rawUncheckedLines} raw line(s) could not be checked`);
    if (it.reasons.length && it.status === 'BLOCKED') why.push(`${it.reasons.length} hold(s)`);
    if (it.status === 'SUGGEST' && !earliestStartAt) why.push('station times not measured, so no start date');
    items.push({
      sku: it.sku, status: it.status, suggestedUnits: it.qty,
      forecastPerWeek: it.numbers.forecastPerWeek, availableUnits: it.numbers.availableUnits,
      leadDays, earliestStartAt, readyBy,
      rawChecked: it.raw.checked, rawShortLines, rawUncheckedLines,
      holds: it.status === 'BLOCKED' ? it.reasons.length : 0,
      formulaLinked: !!p?.formula_id, planBlocked: blk?.reason ?? null,
      feasible: why.length === 0, notFeasibleBecause: why,
    });
  }
  // Feasible first, then the cover engine's own order (status, then units).
  items.sort((a, b) => Number(b.feasible) - Number(a.feasible));
  return {
    asOf: now.toISOString(),
    policy: { published: c.policyStatus.published, version: c.policyStatus.version },
    capacity: {
      openJobsByStage: open, waitingOnStock, measuredJobs: m.samples,
      stationDays: c.measured.stationDays, qcDays: c.measured.qcDays, pickFreeAt,
    },
    items,
  };
}

export interface ReadyDate {
  orderRef: string;
  sku: string;
  stage: 'NOT_PLANNED' | 'PLANNED' | 'ON_FLOOR' | 'MACERATING' | 'FLOOR_DONE';
  readyBy: string | null;
  basis: 'floor_prediction' | 'cover_lead_time' | 'maceration' | 'none';
  atRisk: boolean;
  lateByDays: number;
  evidence: string;
}

/** E024: when ALEMBIC's order is predicted ready, and the evidence. Null for an unknown order.
 *  BR-4: `requirementId` reads that one requirement of the order (the ETA sweep), not its latest. */
export async function readyDate(sql: Sql, orderRef: string, at?: Date, requirementId?: string): Promise<ReadyDate | null> {
  const now = at ?? new Date();
  const one = requirementId ? sql`and alembic_requirement_id = ${requirementId}::uuid` : sql``;
  const [r] = await sql<{ sku: string; production_order_id: string | null; needed_by: string | null }[]>`
    select mapped_sku as sku, production_order_id::text, needed_by::text from bridge.production_requirement
     where order_ref = ${orderRef} and coalesce(origin, 'order') <> 'sales_request'
       and upper(lifecycle_status) not in ('CANCELLED', 'REJECTED_MAPPING') ${one}
     order by created_dt desc limit 1`;
  if (!r) return null;
  const base = { orderRef, sku: r.sku };
  const [job] = r.production_order_id ? await sql<{ floor_job_id: string; stage: string }[]>`
    select floor_job_id::text, stage from production.floor_job where production_order_id = ${r.production_order_id}` : [];

  if (job && job.stage !== 'DONE') {
    const { queue } = services(sql);
    const q = await queue.queue(null, now);
    const item = q.items.find((i) => i.floorJobId === job.floor_job_id);
    const p = item?.prediction ?? null;
    return {
      ...base, stage: 'ON_FLOOR', readyBy: p?.finishAt ?? null, basis: p?.finishAt ? 'floor_prediction' : 'none',
      atRisk: p?.atRisk ?? false, lateByDays: p?.lateByDays ?? 0,
      evidence: p?.explain ?? (item?.priority === 'HOLD' ? 'The floor queue policy holds this job, so no prediction is made.' : 'No prediction for this job.'),
    };
  }
  if (job) {
    const [mac] = await sql<{ ready_at: string | null }[]>`
      select min(mr.started_at + make_interval(days => mr.min_days + mr.extend_days))::text as ready_at
        from production.oil_batch_master ob join production.maceration_run mr on mr.oil_batch_id = ob.oil_batch_id and mr.status = 'MACERATING'
       where ob.production_order_id = ${r.production_order_id}`;
    if (mac?.ready_at) {
      return { ...base, stage: 'MACERATING', readyBy: new Date(mac.ready_at).toISOString(), basis: 'maceration', atRisk: false, lateByDays: 0,
        evidence: 'Mixed and resting: ready when the maceration run ends (its minimum days plus any extension), before QC release.' };
    }
    return { ...base, stage: 'FLOOR_DONE', readyBy: null, basis: 'none', atRisk: false, lateByDays: 0,
      evidence: 'Mixed; awaiting QC release. The release itself is not predicted.' };
  }
  // Not on the floor yet: the measured lead time for the SKU, the parts the cover engine adds up
  // (station medians + QC days, both measured, + the formula's maceration minimum). It does not
  // depend on the planning.cover policy, which decides HOW MUCH to make, not how long it takes.
  const { cover } = services(sql);
  const c = await cover.compute({ sku: r.sku, at: now });
  const [mac] = await sql<{ min_days: number | null }[]>`
    select ms.min_days from packaging.product_sku s join packaging.product_master pm on pm.product_id = s.product_id
      join production.maceration_setting ms on ms.formula_id = pm.formula_id and ms.required
     where s.sku_code = ${r.sku} limit 1`;
  const macDays = Number(mac?.min_days ?? 0);
  const stage = r.production_order_id ? 'PLANNED' : 'NOT_PLANNED';
  if (c.measured.stationDays != null && c.measured.qcDays != null) {
    const lead = Math.round((c.measured.stationDays + c.measured.qcDays + macDays) * 10) / 10;
    const readyBy = new Date(now.getTime() + lead * DAY).toISOString();
    const late = r.needed_by && Date.parse(readyBy) > Date.parse(r.needed_by) ? Math.ceil((Date.parse(readyBy) - Date.parse(r.needed_by)) / DAY) : 0;
    return { ...base, stage, readyBy, basis: 'cover_lead_time', atRisk: late > 0, lateByDays: late,
      evidence: `Lead time ${lead} days: ${c.measured.stationDays} station days and ${c.measured.qcDays} QC days measured from ${c.measured.samples} finished jobs${macDays ? `, plus ${macDays} days maceration` : ''}; the floor backlog is not included until the job is on the floor.` };
  }
  const why = 'No station or QC times measured yet, so no date is given.';
  return { ...base, stage, readyBy: null, basis: 'none', atRisk: false, lateByDays: 0, evidence: why };
}
