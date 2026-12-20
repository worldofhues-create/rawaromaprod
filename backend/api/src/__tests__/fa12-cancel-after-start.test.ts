/**
 * FA-12 (gap-audit rawprod.md FA-12, CONFIRMED in review.md): a customer cancels while the batch is at
 * MIX or resting. Before: applyCancelled set the requirement CANCELLED and acked; the run, its raw
 * reservations and the floor job carried on and nobody on the factory side was told, so the batch was
 * finished for an order that no longer exists and its stock stayed promised to it.
 *
 * Now a cancel on a requirement already linked to a run raises one high alert to production naming the
 * run, where it is (planned, on the floor at PICK/VERIFY/MIX, done) and the decision a person must make:
 * finish to stock or stop. Nothing on the floor is changed by the cancel itself: which of the two applies
 * is the owner's rule (TASKMASTER FA-12, OWNER), so the system asks rather than guessing.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { ImporterService } from '../bridge/importer.service.js';
import { sealSecret } from '../bridge/secret-box.js';
import { signBody } from '../bridge/signing.js';
import { ensureSchema, bridgeDb, testClient, closeTestClient } from '../../../test-support/db.js';

const SECRET = 'fa12-cancel-after-start-secret';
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
  sku = 'FA12-' + randomUUID().slice(0, 8);
  sku2 = 'FA12B-' + randomUUID().slice(0, 8);
  await sql`insert into packaging.product_master (product_id, formula_id, product_name) values (${productId}, ${randomUUID()}, 'FA-12 product')`;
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
  order_ref: 'SO-FA12', mapped_sku: sku, qty: '5', uom: 'kg', pack_size: null, needed_by: '2027-01-30T00:00:00.000Z', priority: 'normal' });
const alerts = async (reqId: string) => testClient()`select kind, title, detail, roles from production.produce_alert where ref_id = ${reqId}::uuid order by seq`;

const cancel = (reqId: string, v = 2) => ev(reqId, 'ProductionRequirementCancelled', v, { reason: 'customer cancelled' });

async function planned(reqId: string, orderNumber: string) {
  const po = randomUUID();
  await testClient()`insert into production.production_order (production_order_id, order_number, order_qty, status) values (${po}, ${orderNumber}, 5, 'INPROGRESS')`;
  await testClient()`update bridge.production_requirement set production_order_id = ${po} where alembic_requirement_id = ${reqId}`;
  return po;
}

test('FA-12: cancelled while the batch is at MIX -> one high alert to production naming the run, the job, the stage and the decision', async () => {
  const reqId = randomUUID();
  assert.equal((await send(createdOf(reqId))).body.outcome, 'applied');
  const on = 'PO-FA12-' + randomUUID().slice(0, 6);
  const po = await planned(reqId, on);
  const jobNo = 'J-FA12' + randomUUID().slice(0, 4);
  await testClient()`insert into production.floor_job (job_no, production_order_id, material_pick_list_id, stage) values (${jobNo}, ${po}, ${randomUUID()}, 'MIX')`;
  const c = cancel(reqId);
  assert.equal((await send(c)).body.outcome, 'applied');
  const [r] = await testClient()`select lifecycle_status from bridge.production_requirement where alembic_requirement_id = ${reqId}`;
  assert.equal(r!.lifecycle_status, 'CANCELLED');
  const a = (await alerts(reqId)).filter((x) => x.kind === 'cancelled_after_start');
  assert.equal(a.length, 1);
  assert.match(String(a[0]!.title), /cancelled after production started/i);
  assert.match(String(a[0]!.detail), new RegExp(on));
  assert.match(String(a[0]!.detail), new RegExp(jobNo));
  assert.match(String(a[0]!.detail), /MIX/);
  assert.match(String(a[0]!.detail), /finish to stock|stop/i);
  assert.ok((a[0]!.roles as string[]).includes('production'));
  const [ob] = await testClient()`select count(*)::int as n from production.outbox where type = 'production.produce.cancelled_after_start'`;
  assert.ok(Number(ob!.n) >= 1, 'the alert is also emailed');
  const [job] = await testClient()`select stage from production.floor_job where production_order_id = ${po}`;
  assert.equal(job!.stage, 'MIX', 'the cancel itself changes nothing on the floor: a person decides');
  await send(c);
  assert.equal((await alerts(reqId)).filter((x) => x.kind === 'cancelled_after_start').length, 1, 'a re-send adds none');
});

test('FA-12: cancelled after planning but before the floor -> the alert says the raw stock is still reserved for it', async () => {
  const reqId = randomUUID();
  await send(createdOf(reqId));
  const on = 'PO-FA12P-' + randomUUID().slice(0, 6);
  await planned(reqId, on);
  await send(cancel(reqId));
  const a = (await alerts(reqId)).filter((x) => x.kind === 'cancelled_after_start');
  assert.equal(a.length, 1);
  assert.match(String(a[0]!.detail), /not on the floor/i);
  assert.match(String(a[0]!.detail), /reserved/i);
});

test('FA-12: cancelled before any run was planned -> no production alert (nothing was started)', async () => {
  const reqId = randomUUID();
  await send(createdOf(reqId));
  await send(cancel(reqId));
  assert.equal((await alerts(reqId)).filter((x) => x.kind === 'cancelled_after_start').length, 0);
});
