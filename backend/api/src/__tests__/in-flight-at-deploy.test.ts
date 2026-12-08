/**
 * 2026-12-09-in-flight-at-deploy (C28, C25d) on a real Postgres: the migration FILE is run, as the deploy
 * runs it, over work that was already past the new gates when they arrived.
 *   - a shipment PACKED with no shelf (there was none) is recorded on shelf AT-DEPLOY, TYPED, with the reason,
 *     and Logistics' shelf check passes; a shipment still PACKING, or already shelved, is left alone.
 *   - a floor batch off the mixer with no blend is recorded blended AT-DEPLOY with a note that says the time
 *     is not known; it leaves the Blend queue; QC 1's blend check passes, and its label read is still asked.
 *   - each is audited; a second run records nothing.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import 'reflect-metadata';
import { ensureSchema, testClient, closeTestClient } from '../../../test-support/db.js';
import { assertOnShelf, shelfOf } from '../floor-ops/despatch-shelf.js';
import { assertReadyForQc1 } from '../floor/blend-gate.js';
import { BlendService } from '../floor-ops/blend.service.js';

const FILE = fileURLToPath(new URL('../../../../scripts/migrations/2026-12-09-in-flight-at-deploy.sql', import.meta.url));
const sql = () => testClient();
const tag = () => randomUUID().slice(0, 6).toUpperCase();
const run = () => sql().unsafe(readFileSync(FILE, 'utf8'));

before(ensureSchema);
after(closeTestClient);

async function shipment(status: string, packedAt: string | null) {
  const id = randomUUID(), no = `SH-${tag()}`;
  await sql()`insert into sales.shipment (shipment_id, shipment_no, sales_order_id, status, lots, packed_at) values (${id}, ${no}, ${randomUUID()}, ${status}, '{}', ${packedAt}::timestamptz)`;
  return { id, no };
}
async function floorJob(stage: string) {
  const id = randomUUID(), oil = randomUUID(), batch = `OB-${tag()}`, jobNo = `FJ-${tag()}`;
  await sql()`insert into production.floor_job (floor_job_id, job_no, production_order_id, material_pick_list_id, stage, oil_batch_id, batch_no, mixed_dt)
              values (${id}, ${jobNo}, ${randomUUID()}, ${randomUUID()}, ${stage}, ${oil}, ${batch}, ${stage === 'DONE' ? new Date().toISOString() : null}::timestamptz)`;
  return { id, oil, batch, jobNo };
}

test('work past the new gates at the deploy is recorded as such, audited, and the gates let it through', async () => {
  const packed = await shipment('PACKED', new Date().toISOString());
  const awb = await shipment('AWB_ASSIGNED', new Date().toISOString());
  const packing = await shipment('PACKING', null);
  const shelved = await shipment('PACKED', new Date(Date.now() - 60_000).toISOString());
  await sql()`insert into sales.despatch_shelf_put (despatch_shelf_put_id, shipment_id, location_code, method, put_by) values (${randomUUID()}, ${shelved.id}, 'DS-1', 'SCAN', 'packer')`;
  const mixed = await floorJob('DONE');
  const mixing = await floorJob('MIX');

  await assert.rejects(assertOnShelf(sql(), packed.id, packed.no), /not on the despatch shelf/, 'before: stranded');
  await assert.rejects(assertReadyForQc1(sql(), mixed.oil), /has not been blended/, 'before: stranded');

  await run();

  for (const s of [packed, awb]) {
    const shelf = await shelfOf(sql(), s.id);
    assert.equal(shelf?.location, 'AT-DEPLOY');
    assert.equal(shelf?.method, 'TYPED');
    await assertOnShelf(sql(), s.id, s.no);
    const [a] = await sql()`select after from platform.audit_events where action = 'despatch_shelf.recorded_at_deploy' and entity_id = ${s.id}::uuid`;
    assert.equal((a!.after as Record<string, unknown>).location, 'AT-DEPLOY');
  }
  const [reason] = await sql()`select reason from sales.despatch_shelf_put where shipment_id = ${packed.id}::uuid`;
  assert.match(String(reason!.reason), /Where it stands was not recorded/);
  assert.equal(await shelfOf(sql(), packing.id), null, 'still being packed: left for the packer');
  assert.equal((await shelfOf(sql(), shelved.id))?.location, 'DS-1', 'already shelved: untouched');

  const [b] = await sql()`select station, started_at, ended_at, note from production.floor_blend where oil_batch_id = ${mixed.oil}::uuid`;
  assert.equal(b!.station, 'AT-DEPLOY');
  assert.match(String(b!.note), /not known/);
  assert.equal((await sql()`select 1 from production.floor_blend where oil_batch_id = ${mixed.oil}::uuid`).length, 1);
  assert.equal((await sql()`select 1 from production.floor_blend where oil_batch_id = ${mixing.oil}::uuid`).length, 0, 'still at Mix: it goes to the Blend station');
  const blendQueue = await new BlendService(sql(), undefined as never).queue();
  assert.ok(!blendQueue.some((q) => q.oilBatchId === mixed.oil), 'not on the Blend queue as waiting');
  await assert.rejects(assertReadyForQc1(sql(), mixed.oil), /Read the READY FOR QC label/, 'the blend check passes; QC 1 still reads the label');
  assert.equal((await sql()`select 1 from platform.audit_events where action = 'floor_blend.recorded_at_deploy' and entity_id = ${mixed.oil}::uuid`).length, 1);

  await run();
  assert.equal((await sql()`select 1 from sales.despatch_shelf_put where shipment_id = ${packed.id}::uuid`).length, 1, 'a re-run records nothing');
  assert.equal((await sql()`select 1 from platform.audit_events where action = 'despatch_shelf.recorded_at_deploy' and entity_id = ${packed.id}::uuid`).length, 1);
  assert.equal((await sql()`select 1 from platform.audit_events where action = 'floor_blend.recorded_at_deploy' and entity_id = ${mixed.oil}::uuid`).length, 1);
});
