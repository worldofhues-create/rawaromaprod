/**
 * C25d — what QC 1 needs of a batch made on the floor, and where a batch stands on the QC 1 rack.
 *
 * The owner's flow: Mix -> the blending machine -> a READY FOR QC label -> QC 1. A batch made at the
 * floor's Mix station (it has a floor job) has not reached QC 1 until its blend has ENDED and QC has
 * read its READY FOR QC label (C31 (b)). A batch with no floor job never passed a floor station, so
 * there is no blend on its record to ask for; the rule applies to what the floor makes.
 *
 * Pure SQL over the caller's client or transaction.
 */
import { ConflictException } from '@nestjs/common';
import type { Sql, TransactionSql } from 'postgres';
import { assertHandoff, lastHandoff } from './handoff.js';

type Q = Sql | TransactionSql;

export async function floorReadiness(q: Q, oilBatchId: string) {
  const [fj] = await q<{ floor_job_id: string; batch_no: string | null; job_no: string }[]>`
    select floor_job_id::text, batch_no, job_no from production.floor_job where oil_batch_id = ${oilBatchId} order by created_dt limit 1`;
  const [b] = await q<{ station: string; started_at: string; ended_at: string | null }[]>`
    select station, started_at::text, ended_at::text from production.floor_blend where oil_batch_id = ${oilBatchId}`;
  const rack = await currentRack(q, oilBatchId);
  const read = fj ? await lastHandoff(q, oilBatchId, 'QC1') : null;
  return {
    floorMade: !!fj,
    jobNo: fj?.job_no ?? null,
    blend: b ? { station: b.station, startedAt: b.started_at, endedAt: b.ended_at } : null,
    blendEnded: !!b?.ended_at,
    readyForQcLabelRead: !!read,
    rack,
  };
}

/** Refuses QC 1 on a floor batch that has not finished blending, or whose READY FOR QC label was not read. */
export async function assertReadyForQc1(q: Q, oilBatchId: string): Promise<void> {
  const [fj] = await q<{ batch_no: string | null; job_no: string }[]>`
    select batch_no, job_no from production.floor_job where oil_batch_id = ${oilBatchId} order by created_dt limit 1`;
  if (!fj) return; // not made on the floor: no blending station in its history
  const name = fj.batch_no ?? fj.job_no;
  const [b] = await q<{ ended_at: string | null }[]>`select ended_at::text from production.floor_blend where oil_batch_id = ${oilBatchId}`;
  if (!b) throw new ConflictException(`${name} has not been blended. QC 1 starts after the blending machine, on its READY FOR QC label.`);
  if (!b.ended_at) throw new ConflictException(`${name} is still blending. QC 1 starts when the blend is ended and the READY FOR QC label is printed.`);
  await assertHandoff(q, oilBatchId, 'QC1', name);
}

/** The batch's latest rack location (the QC 1 rack), or null. */
export async function currentRack(q: Q, oilBatchId: string) {
  const [r] = await q<{ location_code: string; stage: string; method: string; put_at: string; put_by: string }[]>`
    select location_code, stage, method, put_at::text, put_by from production.batch_rack_put
     where oil_batch_id = ${oilBatchId} order by put_at desc, batch_rack_put_id desc limit 1`;
  return r ? { location: r.location_code, stage: r.stage, method: r.method, putAt: r.put_at, putBy: r.put_by } : null;
}
