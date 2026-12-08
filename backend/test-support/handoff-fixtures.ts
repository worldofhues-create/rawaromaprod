/**
 * C31 (b) test support. The Verify and Mix stations now refuse their first write until the previous
 * label was read at the station (backend/api/src/floor/handoff.ts). Tests about weights, stock, steps
 * and reveals are not about that read, so they call `readLabelsOnHandOff(stations)` once: after every
 * finished pick and every finished verify the next station's read is recorded, as a SCAN of the job
 * number, exactly as the kiosk records it. The read itself (a wrong code refused, a typed code needing a
 * reason, the write refused without it) is proven in c25d-blend-rack.test.ts.
 */
import { randomUUID } from 'node:crypto';
import { testClient } from './db.js';

type Station = {
  completePick: (...a: never[]) => Promise<unknown>;
  completeVerify: (...a: never[]) => Promise<unknown>;
};

export async function readLabel(subjectId: string, stage: 'VERIFY' | 'MIX' | 'BLEND' | 'QC1', subjectType: 'FLOOR_JOB' | 'OIL_BATCH' = 'FLOOR_JOB') {
  await testClient()`insert into production.floor_handoff (floor_handoff_id, subject_type, subject_id, stage, code, method, checked_by)
                     values (${randomUUID()}, ${subjectType}, ${subjectId}, ${stage}, 'TEST-LABEL', 'SCAN', 'test-fixture')`;
}

export function readLabelsOnHandOff<T extends Station>(stations: T): T {
  const s = stations as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
  const pick = s.completePick!.bind(stations), verify = s.completeVerify!.bind(stations);
  s.completePick = async (jobId: unknown, ...rest: unknown[]) => { const r = await pick(jobId, ...rest); await readLabel(String(jobId), 'VERIFY'); return r; };
  s.completeVerify = async (jobId: unknown, ...rest: unknown[]) => { const r = await verify(jobId, ...rest); await readLabel(String(jobId), 'MIX'); return r; };
  return stations;
}

/** A floor batch that has been through the blending machine and whose READY FOR QC label QC has read. */
export async function blendedAndRead(oilBatchId: string) {
  const sql = testClient();
  await sql`insert into production.floor_blend (floor_blend_id, oil_batch_id, station, started_by, started_at, ended_by, ended_at)
            values (${randomUUID()}, ${oilBatchId}, 'Blending', 'test-fixture', now() - interval '1 hour', 'test-fixture', now())
            on conflict (oil_batch_id) do nothing`;
  await readLabel(oilBatchId, 'QC1', 'OIL_BATCH');
}
