/**
 * FA-13 (gap-audit rawprod.md FA-13, CONFIRMED P1 in review-full.md) -- an order changed after it was
 * planned tells the planner, and a change to a SKU the factory does not know is not silently taken.
 *
 * Before: applyChanged wrote the new quantity and SKU onto the requirement and stopped. The planned run
 * kept its old size, the new SKU was never checked (skuExists ran only on Created), and nobody was told:
 * a customer raising 5 kg to 8 kg got 5 kg made, and a SKU swap to one the factory cannot make surfaced
 * only when someone tried to plan it.
 *
 * Now: a change to quantity, SKU or pack size on a requirement already linked to a production run raises
 * a produce alert naming old and new, so the planner tops up or re-plans; a change to an unknown SKU
 * raises its own alert. One alert per change (version), not one per re-send.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { ImporterService } from '../bridge/importer.service.js';
import { sealSecret } from '../bridge/secret-box.js';
import { signBody } from '../bridge/signing.js';
import { ensureSchema, bridgeDb, testClient, closeTestClient } from '../../../test-support/db.js';

const SECRET = 'fa13-changed-after-plan-secret';
let importer: ImporterService;
let sku: string;
let sku2: string;
const orgId = randomUUID();

before(async () => {
  await ensureSchema();
  process.env.BRIDGE_HMAC_KEK = process.env.BRIDGE_HMAC_KEK ?? randomBytes(32).toString('base64');
  const sql = testClient();
  await sql`insert into bridge.connector_config (id, enabled, webhook_url, hmac_secret_sealed)
            values ('default', true, 'https://rac.example.test/api/v1/bridge/rawprod/webhooks/in', ${sealSecret(SECRET)})
            on conflict (id) do update set enabled = true, webhook_url = excluded.webhook_url,
                                           hmac_secret_sealed = excluded.hmac_secret_sealed`;
  const productId = randomUUID();
  sku = 'FA13-' + randomUUID().slice(0, 8);
  sku2 = 'FA13B-' + randomUUID().slice(0, 8);
  await sql`insert into packaging.product_master (product_id, formula_id, product_name) values (${productId}, ${randomUUID()}, 'FA-13 product')`;
  await sql`insert into packaging.product_sku (product_id, sku_code) values (${productId}, ${sku})`;
  await sql`insert into packaging.product_sku (product_id, sku_code) values (${productId}, ${sku2})`;
  importer = new ImporterService(bridgeDb(), sql);
});
after(async () => { await closeTestClient(); });

function ev(reqId: string, type: string, version: number, payload: Record<string, unknown> = {}) {
  return {
    event_id: randomUUID(), version, type, org_id: orgId, correlation_id: randomUUID(), causation_id: null,
    occurred_at: new Date().toISOString(), source: 'alembic',
    aggregate: { type: 'production_requirement', id: reqId },
    payload: { requirement_id: reqId, ...payload },
  };
}
const send = (env: unknown) => { const body = JSON.stringify(env); return importer.handleAlembicEvent(body, signBody(body, SECRET)); };
const createdOf = (reqId: string) => ev(reqId, 'ProductionRequirementCreated', 1, {
  order_ref: 'SO-FA13', mapped_sku: sku, qty: '5', uom: 'kg', pack_size: null, needed_by: '2027-01-30T00:00:00.000Z', priority: 'normal' });
const alerts = async (reqId: string) => testClient()`select kind, title, detail, roles from production.produce_alert where ref_id = ${reqId}::uuid order by seq`;

async function planned(reqId: string) {
  const po = randomUUID();
  await testClient()`insert into production.production_order (production_order_id, order_qty, status) values (${po}, 5, 'PLANNED')`;
  await testClient()`update bridge.production_requirement set production_order_id = ${po} where alembic_requirement_id = ${reqId}`;
  return po;
}

test('FA-13: 5 kg raised to 8 kg after planning -> one alert to the planner naming old and new; a re-send adds none', async () => {
  const reqId = randomUUID();
  assert.equal((await send(createdOf(reqId))).body.outcome, 'applied');
  await planned(reqId);
  const change = ev(reqId, 'ProductionRequirementChanged', 2, { qty: '8', uom: 'kg' });
  assert.equal((await send(change)).body.outcome, 'applied');
  const a = (await alerts(reqId)).filter((x) => x.kind === 'changed_after_plan');
  assert.equal(a.length, 1);
  assert.match(String(a[0]!.title), /changed after it was planned/i);
  assert.match(String(a[0]!.detail), /5 kg.*8 kg/);
  assert.match(String(a[0]!.detail), /top up|re-plan/i);
  assert.ok((a[0]!.roles as string[]).includes('production'), 'the planner hears of it');
  await send(change);
  assert.equal((await alerts(reqId)).filter((x) => x.kind === 'changed_after_plan').length, 1, 'a re-send is already_seen, no second alert');
});

test('FA-13: a change before any run is planned needs no alert (the plan will read the new figures)', async () => {
  const reqId = randomUUID();
  await send(createdOf(reqId));
  await send(ev(reqId, 'ProductionRequirementChanged', 2, { qty: '8', uom: 'kg' }));
  assert.equal((await alerts(reqId)).filter((x) => x.kind === 'changed_after_plan').length, 0);
});

test('FA-13: a change that does not touch quantity, SKU or pack size (need-by only) raises no planning alert', async () => {
  const reqId = randomUUID();
  await send(createdOf(reqId));
  await planned(reqId);
  await send(ev(reqId, 'ProductionRequirementChanged', 2, { needed_by: '2027-02-15T00:00:00.000Z' }));
  assert.equal((await alerts(reqId)).filter((x) => x.kind === 'changed_after_plan').length, 0);
});

test('FA-13: a change to a SKU the factory does not know raises its own alert; a known SKU swap after planning is a planning alert', async () => {
  const reqId = randomUUID();
  await send(createdOf(reqId));
  await send(ev(reqId, 'ProductionRequirementChanged', 2, { mapped_sku: 'NO-SUCH-' + randomUUID().slice(0, 6) }));
  const unknown = (await alerts(reqId)).filter((x) => x.kind === 'changed_unknown_sku');
  assert.equal(unknown.length, 1);
  assert.match(String(unknown[0]!.detail), /Product SKUs/);

  const req2 = randomUUID();
  await send(createdOf(req2));
  await planned(req2);
  await send(ev(req2, 'ProductionRequirementChanged', 2, { mapped_sku: sku2 }));
  assert.equal((await alerts(req2)).filter((x) => x.kind === 'changed_unknown_sku').length, 0);
  const a = (await alerts(req2)).filter((x) => x.kind === 'changed_after_plan');
  assert.equal(a.length, 1);
  assert.match(String(a[0]!.detail), new RegExp(`${sku}.*${sku2}`));
});
