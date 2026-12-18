/**
 * BR-2 — a factory recall reaches RAC OS with the finished lots it covers. Real Postgres, the real service.
 *
 * The defect, in real life: QA starts a recall on a raw lot (the supplier's recall notice) or on an oil
 * batch. Before this only the named lot was held: the oil batches made with the recalled raw lot went on
 * being filled and sold, nothing crossed the bridge, and no customer who had received the goods was told.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { ensureSchema, testClient, principal, closeTestClient } from '../../../test-support/db.js';
import { finishedGood } from '../../../test-support/produce-fixtures.js';
import { FactoryDeskService } from '../factory-desk/factory-desk.service.js';
import { FactoryDeskWritesService } from '../factory-desk/factory-desk-writes.service.js';

const qa = principal({ userId: randomUUID(), roles: ['qc'] });
const sql = () => testClient();
const writes = () => new FactoryDeskWritesService(sql(), new FactoryDeskService(sql()));

before(async () => {
  await ensureSchema();
  process.env.BRIDGE_HMAC_KEK = process.env.BRIDGE_HMAC_KEK ?? randomBytes(32).toString('base64');
});
after(async () => { await closeTestClient(); });

const outbox = (type: string, aggregate: string) =>
  sql()`select payload from bridge.outbox where type = ${type} and aggregate_id = ${aggregate} order by id`;

test('BR-2: a recall on an oil batch sends fg.lot.recall.started naming its finished lots, and holds them as a recall', async () => {
  const fg = await finishedGood();
  const r = await writes().startRecall({ lot: fg.oilBatchNo, reason: 'GC trace off reference' }, qa) as Record<string, unknown>;
  const sent = await outbox('fg.lot.recall.started', String(r.recallReviewId));
  assert.equal(sent.length, 1, 'RAC OS is told about the recall');
  assert.equal(sent[0]!.payload.recall_ref, r.recallNo);
  assert.deepEqual(sent[0]!.payload.batch_nos, [fg.fgBatchNo]);
  assert.deepEqual(sent[0]!.payload.qc_batch_nos, [fg.oilBatchNo]);
  assert.equal(JSON.stringify(sent[0]!.payload).includes('GC trace'), false, "the factory's reason stays in the factory");
  const held = await outbox('fg.lot.held', String(r.lotHoldId));
  assert.equal(held[0]!.payload.cause, 'recall');
  assert.equal(held[0]!.payload.recall_ref, r.recallNo);
});

test('BR-2: a recall on a raw lot holds the oil batch made with it and names that batch\'s finished lots', async () => {
  const fg = await finishedGood();
  const [kg] = await sql()`select uom_id::text as id from platform.uom_master where uom_code = 'KG' limit 1`;
  const materialId = randomUUID();
  await sql()`insert into masterdata.material (material_id, material_code, material_name, status, uom_id)
              values (${materialId}, ${'MAT-' + materialId.slice(0, 8)}, 'BR2 material', 'ACTIVE', ${kg?.id ?? null})`;
  const rmBatchId = randomUUID();
  const lot = `RMR-${rmBatchId.slice(0, 8)}`;
  await sql()`insert into inventory.rm_batch_master (rm_batch_id, material_id, batch_number, received_qty, uom_id, status, expiry_date)
              values (${rmBatchId}, ${materialId}, ${lot}, 5, ${kg?.id ?? null}, 'RELEASED', '2027-06-30')`;
  await sql()`insert into inventory.batch_genealogy_history (oil_batch_id, rm_batch_id, relationship_type) values (${fg.oilBatchId}, ${rmBatchId}, 'CONSUMED')`;

  const r = await writes().startRecall({ lot, reason: 'supplier recall notice' }, qa) as Record<string, unknown>;
  const [oilHold] = await sql()`select source, reason from inventory.lot_hold where subject_type = 'OIL_BATCH' and subject_id = ${fg.oilBatchId} and released_dt is null`;
  assert.ok(oilHold, 'the oil batch made with the recalled raw lot is held too');
  assert.equal(oilHold!.source, 'RECALL');
  const sent = await outbox('fg.lot.recall.started', String(r.recallReviewId));
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0]!.payload.batch_nos, [fg.fgBatchNo]);
  assert.deepEqual(sent[0]!.payload.qc_batch_nos, [fg.oilBatchNo]);
});
