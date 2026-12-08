-- Migration: 2026-12-09-in-flight-at-deploy (C28, C25d). Runs once, after 2026-12-08-c28-despatch-shelf and
-- 2026-12-08-c25d-blend-rack (it sorts after them).
--
-- Two new gates would otherwise strand work that was already past them on the day of the deploy:
--
--   C28   Logistics checks a carton only once its shipment is on the despatch shelf. A shipment PACKED before
--         the deploy was never shelved (there was no shelf), so Logistics would refuse it until a packer
--         walked back and scanned a location. Each such shipment gets one shelf row at the location
--         AT-DEPLOY, TYPED, with the reason below: Logistics shows "on shelf AT-DEPLOY", which says plainly
--         that nobody recorded where it stands. A packer who shelves it properly moves it (the latest wins).
--
--   C25d  QC 1 refuses a floor batch that has not finished blending, and the Blend station lists every floor
--         batch off the mixer with no blend on record. Without this, every batch the floor ever mixed (up to
--         200) would appear on the Blend queue as waiting, and QC 1 would refuse batches already in QC.
--         Only a floor batch already AT or PAST QC 1 (a QC round, review, rework or retained sample, legacy QC,
--         a maceration run, a COA, a fill or package order, or status IN_MATURATION / RELEASED / REJECTED)
--         gets one blend row at station AT-DEPLOY, started and ended at the deploy instant, with a note:
--         blending was not tracked before C25d, so its time is NOT known. A batch mixed but with no QC record
--         is NOT recorded: it genuinely still goes on the blending machine, and stays on the Blend queue.
--
-- Both are recorded in platform.audit_events (action *.recorded_at_deploy, actor null: the migration).
-- Jobs mid-flow at Verify or Mix are not touched: their PICKED / VERIFIED labels exist, and the C31 read is
-- one scan (or typed with a reason) at the station. See docs/floor-handbook/deploy-in-flight.md.
--
-- IDEMPOTENT: each insert skips what already has a row, so a re-run records nothing new.
-- Rollback: scripts/migrations/rollback/2026-12-09-in-flight-at-deploy.down.sql (ledger row only; see there).

-- @target: main

with stranded as (
  select s.shipment_id, s.shipment_no, s.status from sales.shipment s
   where s.status in ('PACKED', 'DOCS_READY', 'AWB_ASSIGNED', 'HOLD')
     and not exists (select 1 from sales.despatch_shelf_put p
                      where p.shipment_id = s.shipment_id and (s.packed_at is null or p.put_at >= s.packed_at))
), put as (
  insert into sales.despatch_shelf_put (despatch_shelf_put_id, shipment_id, location_code, method, reason, put_by)
  select gen_random_uuid(), shipment_id, 'AT-DEPLOY', 'TYPED',
         'Packed before the despatch shelf existed (C28); recorded at deploy by migration 2026-12-09-in-flight-at-deploy. Where it stands was not recorded.',
         'migration:2026-12-09-in-flight-at-deploy'
    from stranded
  returning shipment_id, despatch_shelf_put_id
)
insert into platform.audit_events (actor_id, action, entity_type, entity_id, after)
select null, 'despatch_shelf.recorded_at_deploy', 'shipment', put.shipment_id,
       jsonb_build_object('despatchShelfPutId', put.despatch_shelf_put_id, 'shipmentNo', st.shipment_no, 'status', st.status,
                          'location', 'AT-DEPLOY', 'migration', '2026-12-09-in-flight-at-deploy')
  from put join stranded st on st.shipment_id = put.shipment_id;

with stranded as (
  select distinct on (j.oil_batch_id) j.oil_batch_id, j.floor_job_id, j.job_no, j.batch_no
    from production.floor_job j
   where j.stage = 'DONE' and j.oil_batch_id is not null and j.batch_no is not null
     and not exists (select 1 from production.floor_blend b where b.oil_batch_id = j.oil_batch_id)
     -- Only a batch that is already AT or PAST QC 1: it went to QC before blending was tracked, so the
     -- blend is behind it. A batch with no QC record yet still has the blending machine ahead of it
     -- (mix -> blend -> READY FOR QC -> QC 1): it stays on the Blend queue as real work, unrecorded.
     and (exists (select 1 from quality.batch_qc_round x where x.oil_batch_id = j.oil_batch_id)
       or exists (select 1 from quality.batch_review_decision x where x.oil_batch_id = j.oil_batch_id)
       or exists (select 1 from quality.batch_rework x where x.oil_batch_id = j.oil_batch_id)
       or exists (select 1 from quality.qc_sample_retention x where x.oil_batch_id = j.oil_batch_id)
       or exists (select 1 from production.production_qc x where x.oil_batch_id = j.oil_batch_id)
       or exists (select 1 from production.oil_batch_qc_history x where x.oil_batch_id = j.oil_batch_id)
       or exists (select 1 from production.maceration_run x where x.oil_batch_id = j.oil_batch_id)
       or exists (select 1 from production.batch_coa x where x.oil_batch_id = j.oil_batch_id)
       or exists (select 1 from production.oil_batch_consumption x where x.oil_batch_id = j.oil_batch_id)
       or exists (select 1 from packaging.package_order x where x.oil_batch_id = j.oil_batch_id)
       or exists (select 1 from production.oil_batch_master o where o.oil_batch_id = j.oil_batch_id
                   and upper(coalesce(o.status, '')) in ('IN_MATURATION', 'RELEASED', 'REJECTED')))
   order by j.oil_batch_id, j.created_dt
), blend as (
  insert into production.floor_blend (floor_blend_id, oil_batch_id, floor_job_id, station, started_by, started_at, ended_by, ended_at, note)
  select gen_random_uuid(), oil_batch_id, floor_job_id, 'AT-DEPLOY', 'migration:2026-12-09-in-flight-at-deploy', now(),
         'migration:2026-12-09-in-flight-at-deploy', now(),
         'Mixed before blending was tracked (C25d). Recorded at deploy, not observed: when, or whether, it was blended is not known.'
    from stranded
  returning oil_batch_id, floor_blend_id
)
insert into platform.audit_events (actor_id, action, entity_type, entity_id, after)
select null, 'floor_blend.recorded_at_deploy', 'oil_batch', blend.oil_batch_id,
       jsonb_build_object('floorBlendId', blend.floor_blend_id, 'jobNo', st.job_no, 'batchNo', st.batch_no,
                          'station', 'AT-DEPLOY', 'migration', '2026-12-09-in-flight-at-deploy')
  from blend join stranded st on st.oil_batch_id = blend.oil_batch_id;
