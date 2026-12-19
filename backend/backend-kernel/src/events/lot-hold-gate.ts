/**
 * FA-2 — the finished-goods hold gate, shared by every cluster that moves a batch onward: the
 * package order and its filling, the finished-goods batch, packing, the put-away to the FG rack,
 * a reservation and a despatch. Lives in the kernel beside the maceration gate for the same
 * reason: several clusters call it inside their own transaction, and none may import another.
 *
 * Before this, `inventory.lot_hold` was read only for RAW lots (picking refused a held raw lot).
 * A hold or a recall on an oil batch that QC had already RELEASED stopped nothing: the oil was
 * filled, packed, put away, sent to RAC OS as `fg.batch.received` and despatched, so RAC OS sold
 * goods the factory had stopped. Now:
 *
 *   - a hold may name a finished-goods batch (`FG_BATCH`) as well as a raw lot or an oil batch;
 *   - a finished-goods batch is held when it, or the oil batch it was filled from, is on hold;
 *   - every onward step asks here and is REFUSED, in words naming the batch and the hold, while
 *     the hold is active. It does not warn: a held batch does not move to sale;
 *   - a hold placed on an oil batch or a finished-goods batch is sent to RAC OS as
 *     `fg.lot.held` (batch numbers only: no reason text, no material), and its release as
 *     `fg.lot.hold_released`, so RAC OS takes the lot off sale and puts it back only when told.
 */
import { ConflictException } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { emitBridgeManualEvent, type BridgeEmitTx } from './bridge-emit.js';

/** Hold subjects. RM_LOT = a raw lot; OIL_BATCH = a compounded batch; FG_BATCH = a filled lot. */
export type LotHoldSubject = 'RM_LOT' | 'OIL_BATCH' | 'FG_BATCH';

export const FG_LOT_HELD = 'fg.lot.held' as const;
export const FG_LOT_HOLD_RELEASED = 'fg.lot.hold_released' as const;
export const FG_LOT_RECALL_STARTED = 'fg.lot.recall.started' as const;
export const LOT_HOLD_AGGREGATE_TYPE = 'lot_hold' as const;
export const RECALL_AGGREGATE_TYPE = 'recall_review' as const;

async function rows<T>(tx: BridgeEmitTx, q: unknown): Promise<T[]> {
  return Array.from((await tx.execute(q)) as unknown as T[]);
}

export interface ActiveHold { subjectType: LotHoldSubject; batchNumber: string | null; heldDt: string; /** REV-7b: the day in India it was held */ heldDay: string }

/**
 * The active hold that stops this batch, or null. A finished-goods batch is stopped by its own hold
 * and by its oil batch's; an oil batch by its own.
 */
export async function activeFinishedHold(
  tx: BridgeEmitTx,
  ref: { oilBatchId?: string | null; finishedGoodBatchId?: string | null },
): Promise<ActiveHold | null> {
  const fg = ref.finishedGoodBatchId ?? null;
  let oil = ref.oilBatchId ?? null;
  if (!oil && fg) {
    oil = (await rows<{ oil: string | null }>(tx, sql`
      select po.oil_batch_id::text as oil from packaging.finished_good_batch_master f
        join packaging.package_order po on po.package_order_id = f.package_order_id
       where f.finished_good_batch_id = ${fg}::uuid`))[0]?.oil ?? null;
  }
  if (!fg && !oil) return null;
  const r = (await rows<{ subject_type: LotHoldSubject; number: string | null; held: string; held_day: string }>(tx, sql`
    select h.subject_type, coalesce(f.batch_number, ob.batch_number) as number, h.held_dt::text as held, (h.held_dt at time zone 'Asia/Kolkata')::date::text as held_day
      from inventory.lot_hold h
      left join packaging.finished_good_batch_master f on h.subject_type = 'FG_BATCH' and f.finished_good_batch_id = h.subject_id
      left join production.oil_batch_master ob on h.subject_type = 'OIL_BATCH' and ob.oil_batch_id = h.subject_id
     where h.released_dt is null
       and ((h.subject_type = 'FG_BATCH' and h.subject_id = ${fg}::uuid) or (h.subject_type = 'OIL_BATCH' and h.subject_id = ${oil}::uuid))
     order by h.held_dt limit 1`))[0];
  return r ? { subjectType: r.subject_type, batchNumber: r.number, heldDt: r.held, heldDay: r.held_day } : null;
}

/** Throws when the batch is on hold. `action` finishes the sentence "it cannot …". */
export async function assertNotHeld(
  tx: BridgeEmitTx,
  ref: { oilBatchId?: string | null; finishedGoodBatchId?: string | null },
  action: string,
): Promise<void> {
  const h = await activeFinishedHold(tx, ref);
  if (!h) return;
  const what = h.subjectType === 'FG_BATCH' ? 'Finished-goods lot' : 'Oil batch';
  throw new ConflictException(
    `${what} ${h.batchNumber ?? '(no number)'} is on hold (since ${h.heldDay}). It cannot ${action} until QA releases the hold, with the evidence.`,
  );
}

export interface FgLotsOf { oilBatchNumber: string | null; fgBatchNumbers: string[] }

/** The finished-goods batch numbers a hold on this subject covers, and the oil batch behind them. */
export async function fgLotsOfSubject(tx: BridgeEmitTx, type: LotHoldSubject, id: string): Promise<FgLotsOf> {
  if (type === 'FG_BATCH') {
    const r = (await rows<{ fg: string | null; oil: string | null }>(tx, sql`
      select f.batch_number as fg, ob.batch_number as oil from packaging.finished_good_batch_master f
        left join packaging.package_order po on po.package_order_id = f.package_order_id
        left join production.oil_batch_master ob on ob.oil_batch_id = po.oil_batch_id
       where f.finished_good_batch_id = ${id}::uuid`))[0];
    return { oilBatchNumber: r?.oil ?? null, fgBatchNumbers: r?.fg ? [r.fg] : [] };
  }
  if (type === 'OIL_BATCH') {
    const oil = (await rows<{ n: string | null }>(tx, sql`select batch_number as n from production.oil_batch_master where oil_batch_id = ${id}::uuid`))[0]?.n ?? null;
    const fg = await rows<{ n: string }>(tx, sql`
      select distinct f.batch_number as n from packaging.finished_good_batch_master f
        join packaging.package_order po on po.package_order_id = f.package_order_id
       where po.oil_batch_id = ${id}::uuid and f.batch_number is not null order by 1`);
    return { oilBatchNumber: oil, fgBatchNumbers: fg.map((x) => x.n) };
  }
  return { oilBatchNumber: null, fgBatchNumbers: [] };
}

/**
 * `fg.lot.held` for a hold just placed, in the caller's transaction. Sent only when the hold covers
 * at least one finished-goods lot: RAC OS learns of lots only through those, so a hold on an oil
 * batch nobody has filled yet has nothing there to stop (and nothing can be filled from it now).
 */
export async function emitLotHeld(
  tx: BridgeEmitTx,
  hold: { lotHoldId: string; type: LotHoldSubject; subjectId: string; source: string; heldAt: string; recallRef?: string | null },
): Promise<boolean> {
  if (hold.type === 'RM_LOT') return false;
  const lots = await fgLotsOfSubject(tx, hold.type, hold.subjectId);
  if (!lots.fgBatchNumbers.length) return false;
  await emitBridgeManualEvent(tx, FG_LOT_HELD, hold.lotHoldId, {
    hold_ref: hold.lotHoldId,
    cause: hold.source === 'RECALL' ? 'recall' : 'hold',
    batch_nos: lots.fgBatchNumbers,
    qc_batch_no: lots.oilBatchNumber,
    held_at: hold.heldAt,
    ...(hold.recallRef ? { recall_ref: hold.recallRef } : {}),
  });
  return true;
}

/**
 * `fg.lot.hold_released` for a hold just released, naming only the lots that no other active hold
 * still stops (an FG lot whose oil batch is still held stays off sale).
 */
export async function emitLotHoldReleased(
  tx: BridgeEmitTx,
  hold: { lotHoldId: string; type: LotHoldSubject; subjectId: string; releasedAt: string },
): Promise<boolean> {
  if (hold.type === 'RM_LOT') return false;
  const lots = await fgLotsOfSubject(tx, hold.type, hold.subjectId);
  if (!lots.fgBatchNumbers.length) return false;
  const free = await rows<{ n: string }>(tx, sql`
    select f.batch_number as n from packaging.finished_good_batch_master f
      left join packaging.package_order po on po.package_order_id = f.package_order_id
     where f.batch_number = any(string_to_array(${lots.fgBatchNumbers.join('\u001f')}, chr(31)))
       and not exists (select 1 from inventory.lot_hold h where h.released_dt is null
                        and ((h.subject_type = 'FG_BATCH' and h.subject_id = f.finished_good_batch_id)
                          or (h.subject_type = 'OIL_BATCH' and h.subject_id = po.oil_batch_id)))
     order by 1`);
  await emitBridgeManualEvent(tx, FG_LOT_HOLD_RELEASED, hold.lotHoldId, {
    hold_ref: hold.lotHoldId,
    batch_nos: free.map((x) => x.n),
    still_held: lots.fgBatchNumbers.filter((n) => !free.some((x) => x.n === n)),
    qc_batch_no: lots.oilBatchNumber,
    released_at: hold.releasedAt,
  });
  return true;
}

/**
 * BR-2: `fg.lot.recall.started` for a recall review just opened, in its transaction. Names every
 * finished-goods lot the recall reaches (from the recalled raw lot or oil batch, forward) and the oil
 * batches between, so RAC OS can find the orders and customers that received them and send the
 * recall notice through its own path. Sent even when it reaches no finished lot, so RAC OS records
 * that the factory traced nothing to a customer rather than hearing nothing. The recall's reason
 * stays here: batch numbers and the recall number only.
 */
export async function emitRecallStarted(
  tx: BridgeEmitTx,
  r: { recallReviewId: string; recallNo: string; fgBatchNumbers: string[]; oilBatchNumbers: string[]; startedAt: string },
): Promise<void> {
  await emitBridgeManualEvent(tx, FG_LOT_RECALL_STARTED, r.recallReviewId, {
    recall_ref: r.recallNo,
    batch_nos: [...new Set(r.fgBatchNumbers)].sort(),
    qc_batch_nos: [...new Set(r.oilBatchNumbers)].sort(),
    started_at: r.startedAt,
  });
}
