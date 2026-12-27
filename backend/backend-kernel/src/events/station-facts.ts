/**
 * FOUR-STATIONS: tells RAW OS when Receive, Test, Pick and Verify were done for the batch made for an order.
 *
 * Blend (the machine the oil turns in after mixing) follows the same rules behind its own switch, BLEND_STATION_SEND.
 *
 * Before, the buyer's order page drew ten stations and the first four read "No record for this station" on
 * every order, because the factory recorded all four and never sent them.
 *
 *   pick     production.floor_job.picked_dt      the picker finished the job (FloorStationService.completePick)
 *   verify   production.floor_job.verified_dt    every portion weighed and accepted (completeVerify)
 *   blend    production.floor_blend.ended_at     the blend ended (BlendService.end)
 *   receive  the LATEST goods receipt among the raw lots the batch used (inventory.grn_master.created_dt)
 *   test     the LATEST incoming-QC release among them (quality.qc_disposition.disposed_dt of the inspection
 *            in force; for a lot released before the sample rule, the release time its legacy record copied)
 *
 * The lots are the floor job's picked lots, which are the lots completeMix writes as the batch's consumption
 * (it passes floor_line.picked_batch_id); a batch made without the floor stations reads its consumption rows,
 * and has no pick or verify to report. "Used" is when the pick finished (or the batch was made): a receipt or
 * a release dated after that did not come before the use, so it does not count.
 *
 * NOTHING IS GUESSED (rule 3). receive and test are sent only when EVERY lot has one; a lot with no receipt,
 * a cancelled one, one whose receipt day is not the day it was entered (the day is known, the time is not), or
 * no dated release, holds the station back.
 *
 * WHAT CROSSES: the station and the time. Never which lot, how many, of what, from whom, or by whom.
 *
 * ONE FACT PER REQUIREMENT AND STATION. The outbox row's aggregate id is derived from the two, so a station is
 * queued once however often this runs. It is NOT the requirement's id: the relay holds an aggregate's later
 * events behind an undelivered one, so a refused station fact would have held up the requirement's own steps.
 * A run that serves several requirements tells each of them (emitBridgeOutbound's rule).
 *
 * Read from the records rather than emitted inside each station's write, so orders already on the floor when
 * this ships, and stations done while the gate (bridge-gate.ts) was off, are reported too.
 */
import { sql } from 'drizzle-orm';
import { bridge as bridgeContracts } from '@core/contracts';
import { emitBridgeManualEvent, type BridgeEmitTx } from './bridge-emit.js';
import { blendStationSendOn, bridgeSendOn } from './bridge-gate.js';

/** A requirement older than this is left alone: its order page has long moved past these stations. */
const LOOK_BACK_DAYS = 180;

interface FactRow { aggregate_id: string; station: bridgeContracts.ReachedStation; at_ms: number; correlation_id: string; org_id: string }

/** Queues every early-station fact not yet queued, in the caller's transaction. Returns how many. */
export async function emitStationFacts(tx: BridgeEmitTx, opts: { requirementId?: string } = {}): Promise<number> {
  if (!bridgeSendOn(bridgeContracts.STATION_REACHED)) return 0;
  const blend = blendStationSendOn();
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext('bridge.station_facts'))`); // two sweeps never queue one twice
  const facts = Array.from((await tx.execute(sql`
    with sent as materialized (
      -- One read of the queue: bridge.outbox has no index on type or aggregate.
      select aggregate_id from bridge.outbox where type = ${bridgeContracts.STATION_REACHED} and aggregate_id is not null
    ), req as (
      select r.alembic_requirement_id as req_id, r.correlation_id, r.org_id, r.production_order_id as order_id
        from bridge.production_requirement r
       where r.production_order_id is not null and r.lifecycle_status not in ('CANCELLED', 'REJECTED_MAPPING')
         and r.created_dt > now() - make_interval(days => ${LOOK_BACK_DAYS}::int)
         and (${opts.requirementId ?? null}::uuid is null or r.alembic_requirement_id = ${opts.requirementId ?? null}::uuid)
         and exists (select 1 from unnest(array['receive', 'test', 'pick', 'verify', 'blend']) s
                      where (s <> 'blend' or ${blend}::boolean) and md5(r.alembic_requirement_id::text || ':' || s)::uuid not in (select aggregate_id from sent))
    ), job as (
      select j.production_order_id as order_id, j.floor_job_id, j.picked_dt, j.verified_dt
        from production.floor_job j where j.production_order_id in (select order_id from req)
    ), made as (
      -- Off the floor stations: the first batch made for the order, unless it failed.
      select distinct on (b.production_order_id) b.production_order_id as order_id, b.oil_batch_id, b.created_dt
        from production.oil_batch_master b
       where b.production_order_id in (select order_id from req) and upper(coalesce(b.status, '')) <> 'FAILED'
         and not exists (select 1 from job where job.order_id = b.production_order_id)
       order by b.production_order_id, b.created_dt, b.oil_batch_id
    ), used as (
      select job.order_id, l.picked_batch_id as lot_id, job.picked_dt as used_at
        from job join production.floor_line l on l.floor_job_id = job.floor_job_id where job.picked_dt is not null
      union all
      select made.order_id, c.consumed_for_document_id, made.created_dt
        from made join production.oil_batch_consumption c on c.oil_batch_id = made.oil_batch_id
    ), lot as (
      select u.order_id, g.received_at, coalesce(q.released_at, legacy.released_at) as released_at
        from used u
        left join inventory.inventory_batch ib on ib.inventory_batch_id = u.lot_id
        left join lateral (
          select gm.created_dt as received_at
            from inventory.rm_batch_master rb
            join inventory.grn_items gi on gi.grn_item_id = rb.grn_item_id
            join inventory.grn_master gm on gm.grn_id = gi.grn_id
           where rb.rm_batch_id = ib.rm_batch_id and upper(coalesce(gm.status, '')) <> 'CANCELLED' and gm.created_dt <= u.used_at
             and (gm.grn_date is null or gm.grn_date = (gm.created_dt at time zone 'Asia/Kolkata')::date)) g on true
        -- The inspection in force when the lot was used, the reading inventory.rm_lot_qc_result makes.
        left join lateral (
          select qi.qc_inspection_id, upper(coalesce(qi.overall_result, '')) as result, qi.created_dt
            from quality.qc_inspections qi where qi.rm_batch_id = ib.rm_batch_id and qi.created_dt <= u.used_at
           order by qi.created_dt desc limit 1) i on true
        left join lateral (
          select e.released_at, e.at from inventory.lot_qc_event e
           where e.rm_batch_id = ib.rm_batch_id and e.event = 'LEGACY_RELEASE' and e.at <= u.used_at
           order by e.at desc limit 1) le on true
        left join lateral (
          select le.released_at where le.at is not null and (i.created_dt is null or le.at > i.created_dt) and le.released_at <= u.used_at) legacy on true
        left join lateral (
          select d.disposed_dt as released_at from quality.qc_disposition d
           where d.qc_inspection_id = i.qc_inspection_id and i.result in ('ACCEPT', 'PASS')
             and upper(coalesce(d.disposition_code, '')) in ('ACCEPT', 'PASS') and d.disposed_dt <= u.used_at
             and (le.at is null or le.at <= i.created_dt)
           order by d.disposed_dt desc limit 1) q on true
    ), fact as (
      select order_id, 'pick' as station, picked_dt as at from job where picked_dt is not null
      union all
      select order_id, 'verify', verified_dt from job where verified_dt is not null
      union all
      select job.order_id, 'blend', turn.ended_at from job join production.floor_blend turn on turn.floor_job_id = job.floor_job_id
       where turn.ended_at is not null and ${blend}::boolean
      union all
      select order_id, 'receive', max(received_at) from lot group by order_id having count(*) = count(received_at)
      union all
      select order_id, 'test', max(released_at) from lot group by order_id having count(*) = count(released_at)
    )
    select md5(req.req_id::text || ':' || fact.station)::uuid::text as aggregate_id, fact.station,
           (extract(epoch from fact.at) * 1000)::float8 as at_ms, req.correlation_id::text as correlation_id, req.org_id::text as org_id
      from req join fact on fact.order_id = req.order_id
     where md5(req.req_id::text || ':' || fact.station)::uuid not in (select aggregate_id from sent)
     order by fact.at, aggregate_id`)) as unknown as FactRow[]);
  for (const f of facts) {
    const wire: bridgeContracts.StationReachedWire = { station: f.station, at: new Date(Number(f.at_ms)).toISOString() };
    const problems = bridgeContracts.checkStationReachedWire(wire);
    if (problems.length) throw new Error(`station fact refused before it was queued: ${problems.join(', ')}`);
    await emitBridgeManualEvent(tx, bridgeContracts.STATION_REACHED, f.aggregate_id, { ...wire, _correlation_id: f.correlation_id, _org_id: f.org_id });
  }
  return facts.length;
}
