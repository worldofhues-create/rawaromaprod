/**
 * FA-2 — a hold on a RELEASED oil batch, or on a finished-goods lot, stops every onward step and
 * reaches RAC OS. Real Postgres, the real services.
 *
 * The defect, in real life: QA puts a released oil batch on hold (a complaint, a doubtful GC trace).
 * Before this the hold was read only for raw lots, so the batch was still filled, put away, sent to
 * RAC OS as `fg.batch.received` and shipped, and RAC OS kept selling a lot the factory had stopped.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/postgres-js';
import { assertNotHeld } from '../../../backend-kernel/src/events/lot-hold-gate.js';
import { shelfDb } from '../shelf/shelf.tokens.js';
import { ShelfLayoutService } from '../shelf/shelf-layout.service.js';
import { ShelfTaskService } from '../shelf/shelf-task.service.js';
import { PickLightService } from '../shelf/pick-light.service.js';
import { LotTraceService } from '../prodfloor/lot-trace.service.js';
import { ReservationService } from '../../../cluster-packaging/src/reservation/reservation.service.js';
import { OrdersService } from '../../../cluster-packaging/src/orders/orders.service.js';
import { ensureSchema, testClient, packagingDb, principal, closeTestClient } from '../../../test-support/db.js';
import { finishedGood, rack } from '../../../test-support/produce-fixtures.js';

const qa = principal({ userId: randomUUID(), roles: ['qc'] });
const worker = principal({ userId: randomUUID(), roles: ['warehouse'] });
let tasks: ShelfTaskService;
let lots: LotTraceService;

before(async () => {
  await ensureSchema();
  process.env.BRIDGE_HMAC_KEK = process.env.BRIDGE_HMAC_KEK ?? randomBytes(32).toString('base64');
  const db = shelfDb(testClient());
  const layout = new ShelfLayoutService(db);
  tasks = new ShelfTaskService(db, layout, new PickLightService(db));
  lots = new LotTraceService(testClient());
});
after(async () => { await closeTestClient(); });

const outbox = (type: string, aggregate: string) =>
  testClient()`select payload from bridge.outbox where type = ${type} and aggregate_id = ${aggregate} order by id`;

test('FA-2: a hold on a RELEASED oil batch stops put-away, reservation and a new package order; fg.lot.held names the lot; nothing is sent as received', async () => {
  const fg = await finishedGood();
  const r = await rack({ shelves: 1, bins: 2 });
  await testClient()`update production.oil_batch_master set status = 'RELEASED' where oil_batch_id = ${fg.oilBatchId}`;
  const held = await lots.hold({ subjectType: 'OIL_BATCH', subjectId: fg.oilBatchId, reason: 'Customer complaint: off odour on two bottles' }, qa) as { lotHoldId: string };

  // RAC OS is told which finished lots to stop selling: batch numbers only, no reason text.
  const sent = await outbox('fg.lot.held', held.lotHoldId);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0]!.payload.batch_nos, [fg.fgBatchNo]);
  assert.equal(sent[0]!.payload.qc_batch_no, fg.oilBatchNo);
  assert.equal(sent[0]!.payload.cause, 'hold');
  assert.equal(JSON.stringify(sent[0]!.payload).includes('odour'), false);

  // put-away to the FG rack is refused, and fg.batch.received is never queued
  const task = await tasks.ensurePutaway(fg.fgBatchId, worker, { binCode: r.bins[0] }).catch((e: Error) => e);
  if (!(task instanceof Error)) await assert.rejects(() => tasks.completePutaway(task.shelfTaskId, r.bins[0]!, worker), /on hold/);
  else assert.match(task.message, /on hold/);
  assert.equal((await outbox('fg.batch.received', fg.fgBatchId)).length, 0);

  // a reservation and a new package order on the held oil are refused
  await assert.rejects(() => new ReservationService(packagingDb()).createReservation({ finishedGoodBatchId: fg.fgBatchId, salesOrderId: randomUUID(), reservedQty: 1 } as never, worker), /on hold/);
  await assert.rejects(() => new OrdersService(packagingDb()).createPackageOrder({ oilBatchId: fg.oilBatchId, productSkuId: fg.skuId, orderQty: 1 } as never, worker), /on hold/);
  // despatch and packing ask the same gate
  await assert.rejects(() => assertNotHeld(drizzle(testClient()), { finishedGoodBatchId: fg.fgBatchId }, 'ship'), new RegExp(`Oil batch ${fg.oilBatchNo} is on hold`));

  // the release: put-away goes ahead, and RAC OS is told the lot is free again
  await lots.release(held.lotHoldId, { reason: 'Retest of retained sample matched the reference (QC-RT-118)' }, qa);
  const freed = await outbox('fg.lot.hold_released', held.lotHoldId);
  assert.deepEqual(freed[0]!.payload.batch_nos, [fg.fgBatchNo]);
  await assertNotHeld(drizzle(testClient()), { finishedGoodBatchId: fg.fgBatchId }, 'ship');
});

test('FA-2: a finished-goods lot can be held by its number; the lot alone stops, and its release leaves it held while its oil batch still is', async () => {
  const fg = await finishedGood();
  const h = await lots.hold({ subjectType: 'FG_BATCH', subjectId: fg.fgBatchNo.toLowerCase(), reason: 'Cap seal found loose on a carton' }, qa) as { lotHoldId: string };
  assert.ok(h.lotHoldId);
  await assert.rejects(() => assertNotHeld(drizzle(testClient()), { finishedGoodBatchId: fg.fgBatchId }, 'be packed'), new RegExp(`Finished-goods lot ${fg.fgBatchNo} is on hold`));
  assert.deepEqual((await outbox('fg.lot.held', h.lotHoldId))[0]!.payload.batch_nos, [fg.fgBatchNo]);
  const oil = await lots.hold({ subjectType: 'OIL_BATCH', subjectId: fg.oilBatchId, reason: 'Batch QC doubt' }, qa) as { lotHoldId: string };
  await lots.release(h.lotHoldId, { reason: 'Re-capped and checked' }, qa);
  const freed = (await outbox('fg.lot.hold_released', h.lotHoldId))[0]!.payload;
  assert.deepEqual(freed.batch_nos, []);
  assert.deepEqual(freed.still_held, [fg.fgBatchNo]);
  await assert.rejects(() => assertNotHeld(drizzle(testClient()), { finishedGoodBatchId: fg.fgBatchId }, 'ship'), /on hold/);
  await lots.release(oil.lotHoldId, { reason: 'Cleared' }, qa);
});
