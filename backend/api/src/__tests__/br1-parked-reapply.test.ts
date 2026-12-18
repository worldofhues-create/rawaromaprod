/**
 * BR-1 (gap-audit rawprod.md BR-1) -- per-requirement ordering is exact, and a parked event is not lost.
 *
 * Before: RAC OS's Created v1 sat in backoff while RawProd was down and Cancelled v2 went out first. The
 * importer parked v2 (unknown aggregate) and answered 200; nothing ever re-applied it, and a re-send of the
 * same event id was answered `already_seen`, which RAC OS took as delivered. When v1 finally arrived the
 * requirement was ACCEPTED and the factory would have made an order the customer had cancelled.
 *
 * Now: a re-send of a parked event is decided again (never `already_seen`), and once an event applies, that
 * requirement's parked events are re-applied in version order.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { ImporterService } from '../bridge/importer.service.js';
import { sealSecret } from '../bridge/secret-box.js';
import { signBody } from '../bridge/signing.js';
import { ensureSchema, bridgeDb, testClient, closeTestClient } from '../../../test-support/db.js';

const SECRET = 'br1-parked-reapply-secret';
let importer: ImporterService;
let sku: string;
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
  sku = 'BR1-' + randomUUID().slice(0, 8);
  await sql`insert into packaging.product_master (product_id, formula_id, product_name) values (${productId}, ${randomUUID()}, 'BR-1 product')`;
  await sql`insert into packaging.product_sku (product_id, sku_code) values (${productId}, ${sku})`;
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
const createdOf = (reqId: string) => ev(reqId, 'ProductionRequirementCreated', 1, {
  order_ref: 'SO-BR1', mapped_sku: sku, qty: '10', uom: 'kg', pack_size: null,
  needed_by: '2026-12-30T00:00:00.000Z', priority: 'normal' });
function send(env: unknown) {
  const body = JSON.stringify(env);
  return importer.handleAlembicEvent(body, signBody(body, SECRET));
}
const status = async (reqId: string) => (await testClient()`select lifecycle_status, last_applied_version::int as v
  from bridge.production_requirement where alembic_requirement_id = ${reqId}`)[0];
const inbound = async (eventId: string) => (await testClient()`select parked_reason, processed_at from bridge.inbound_event where event_id = ${eventId}::uuid`)[0];

test('BR-1: Cancelled v2 arriving before Created v1 is parked, a re-send is decided again (not already_seen), and when v1 lands the requirement ends CANCELLED', async () => {
  const reqId = randomUUID();
  const cancelled = ev(reqId, 'ProductionRequirementCancelled', 2, { reason: 'customer cancelled' });
  assert.equal((await send(cancelled)).body.outcome, 'parked_unknown_aggregate');
  assert.equal((await send(cancelled)).body.outcome, 'parked_unknown_aggregate',
    'a re-send of a parked event is not already_seen: RAC OS would take that as delivered and stop');
  assert.equal((await send(createdOf(reqId))).body.outcome, 'applied');
  const r = await status(reqId);
  assert.equal(r!.lifecycle_status, 'CANCELLED', 'the cancel is applied once the gap fills');
  assert.equal(r!.v, 2);
  const row = await inbound(cancelled.event_id);
  assert.equal(row!.parked_reason, null);
  assert.ok(row!.processed_at, 'the parked event is now applied');
  assert.equal((await send(cancelled)).body.outcome, 'already_seen', 'once applied, a re-send is a duplicate');
});

test('BR-1: parked successors re-apply in version order (v3 then v2 arrive early; v1 lands; state is v3)', async () => {
  const reqId = randomUUID();
  const v3 = ev(reqId, 'ProductionRequirementChanged', 3, { qty: '30' });
  const v2 = ev(reqId, 'ProductionRequirementChanged', 2, { qty: '20' });
  assert.equal((await send(v3)).body.outcome, 'parked_unknown_aggregate');
  assert.equal((await send(v2)).body.outcome, 'parked_unknown_aggregate');
  assert.equal((await send(createdOf(reqId))).body.outcome, 'applied');
  const r = (await testClient()`select last_applied_version::int as v, qty::text as qty from bridge.production_requirement where alembic_requirement_id = ${reqId}`)[0];
  assert.equal(r!.v, 3);
  assert.equal(Number(r!.qty), 30);
});
