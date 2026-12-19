/**
 * BR-3b: BR-3 told RAC OS why a requirement was stuck only for a missing or unapproved formula and a raw
 * material shortage. Planning also refuses a requirement for an unknown SKU, a customer hold and a
 * quantity not in kg -- three of the six codes RAC OS accepts (FACTORY_BLOCK_CODES, RAC OS
 * docs/platform/17-cross-system-contracts.md 2.2a) -- and for those it threw and recorded nothing, so the
 * order's Factory tab in RAC OS read "accepted, on its way" while the floor showed it blocked.
 *
 *   each of the three  a refused plan records the code on the requirement and sends it once (version 1)
 *   customer hold      when RAC OS releases the hold, the CUSTOMER_HOLD block is cleared and Unblocked
 *                      is sent: a stale "Held by RAC OS" must not outlive the hold
 *   off                switched off, the block is recorded and nothing is queued
 * Real Postgres, the real ProducePlanService and the signed ImporterService path.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { BRIDGE_SEND_ENV } from '@core/backend-kernel';
import { PlanningService } from '../../../cluster-production/src/planning/planning.service.js';
import { ProducePlanService, PlanBlockedException } from '../../../cluster-production/src/produce/produce-plan.service.js';
import { ImporterService } from '../bridge/importer.service.js';
import { sealSecret } from '../bridge/secret-box.js';
import { signBody } from '../bridge/signing.js';
import { ensureSchema, testClient, bridgeDb, productionDb, principal, closeTestClient } from '../../../test-support/db.js';
import { requirement } from '../../../test-support/produce-fixtures.js';

const SECRET = 'br3b-block-codes-secret';
const sql = () => testClient();
const outbox = (type: string, aggregate: string) =>
  sql()`select payload from bridge.outbox where type = ${type} and aggregate_id = ${aggregate} order by seq`;
const blockOf = async (id: string) => (await sql()`select produce_block_reason, produce_blocked_at from bridge.production_requirement
                                                    where alembic_requirement_id = ${id}`)[0]!;
const planner = principal({ roles: ['production'] });
let plan: ProducePlanService;
let importer: ImporterService;

before(async () => {
  await ensureSchema();
  process.env.BRIDGE_HMAC_KEK = process.env.BRIDGE_HMAC_KEK ?? randomBytes(32).toString('base64');
  await sql()`insert into bridge.connector_config (id, enabled, webhook_url, hmac_secret_sealed)
            values ('default', true, 'https://rac.example.test/api/v1/bridge/rawprod/webhooks/in', ${sealSecret(SECRET)})
            on conflict (id) do update set enabled = true, webhook_url = excluded.webhook_url, hmac_secret_sealed = excluded.hmac_secret_sealed`;
  importer = new ImporterService(bridgeDb(), sql());
  const planning = new PlanningService(productionDb(), { async resolveManufacturingInstruction() { return null; }, async resolvePickList() { return []; } } as never);
  plan = new ProducePlanService(productionDb(), planning);
});
beforeEach(() => { process.env[BRIDGE_SEND_ENV] = 'all'; });
after(async () => { delete process.env[BRIDGE_SEND_ENV]; await closeTestClient(); });

async function refused(id: string, code: string): Promise<void> {
  await assert.rejects(plan.planRequirement(id, planner), (e: unknown) => e instanceof PlanBlockedException && e.reason === code);
}
const codesSent = async (id: string) => (await outbox('ProductionRequirementBlocked', id)).map((r) => (r.payload as Record<string, unknown>).code);

function changed(r: { id: string; correlationId: string; orgId: string }, version: number, payload: Record<string, unknown>) {
  const env = {
    event_id: randomUUID(), version, type: 'ProductionRequirementChanged',
    org_id: r.orgId, correlation_id: r.correlationId, causation_id: null,
    occurred_at: new Date().toISOString(), source: 'alembic',
    aggregate: { type: 'production_requirement', id: r.id },
    payload: { ...payload, requirement_id: r.id },
  };
  const body = JSON.stringify(env);
  return importer.handleAlembicEvent(body, signBody(body, SECRET));
}

test('BR-3b: an accepted requirement for a SKU the factory does not hold is recorded UNKNOWN_SKU and sent once', async () => {
  const r = await requirement({ sku: `BR3B-NOSKU-${randomUUID().slice(0, 6)}` });
  await refused(r.id, 'UNKNOWN_SKU');
  await refused(r.id, 'UNKNOWN_SKU'); // a person presses again: not news
  assert.equal((await blockOf(r.id)).produce_block_reason, 'UNKNOWN_SKU');
  assert.deepEqual(await codesSent(r.id), ['UNKNOWN_SKU']);
  const p = (await outbox('ProductionRequirementBlocked', r.id))[0]!.payload as Record<string, unknown>;
  assert.deepEqual(Object.keys(p).filter((k) => !k.startsWith('_')).sort(), ['blocked_at', 'code', 'order_ref', 'requirement_id', 'words']);
  assert.equal('_bridge_version' in p, false, 'a fact outside the requirement counter: version 1');
});

test('BR-3b: a quantity not in a unit of mass is recorded QTY_NOT_IN_KG and sent', async () => {
  const r = await requirement({ sku: `BR3B-QTY-${randomUUID().slice(0, 6)}` });
  await sql()`update bridge.production_requirement set qty_kg = null, uom = 'pcs' where alembic_requirement_id = ${r.id}`;
  await refused(r.id, 'QTY_NOT_IN_KG');
  assert.equal((await blockOf(r.id)).produce_block_reason, 'QTY_NOT_IN_KG');
  assert.deepEqual(await codesSent(r.id), ['QTY_NOT_IN_KG']);
});

test('BR-3b: a customer hold is recorded CUSTOMER_HOLD and sent; RAC OS releasing it clears the block and sends Unblocked', async () => {
  const r = await requirement({ sku: `BR3B-HOLD-${randomUUID().slice(0, 6)}` });
  const held = await changed(r, 2, { hold: { reason_code: 'material_change_unacknowledged', since: '2026-12-20T05:00:00.000Z' } });
  assert.equal(held.status, 200, JSON.stringify(held.body));
  await refused(r.id, 'CUSTOMER_HOLD');
  assert.equal((await blockOf(r.id)).produce_block_reason, 'CUSTOMER_HOLD');
  assert.deepEqual(await codesSent(r.id), ['CUSTOMER_HOLD']);

  // A change that does not touch the hold leaves the block.
  assert.equal((await changed(r, 3, { qty: '60', uom: 'kg' })).status, 200);
  assert.equal((await blockOf(r.id)).produce_block_reason, 'CUSTOMER_HOLD');
  assert.equal((await outbox('ProductionRequirementUnblocked', r.id)).length, 0);

  const rel = await changed(r, 4, { hold: null });
  assert.equal(rel.status, 200, JSON.stringify(rel.body));
  const b = await blockOf(r.id);
  assert.equal(b.produce_block_reason, null, 'the hold is gone, so is the block it caused');
  assert.equal(b.produce_blocked_at, null);
  const cleared = await outbox('ProductionRequirementUnblocked', r.id);
  assert.equal(cleared.length, 1);
  assert.ok(Date.parse(String((cleared[0]!.payload as Record<string, unknown>).cleared_at))
    >= Date.parse(String(((await outbox('ProductionRequirementBlocked', r.id))[0]!.payload as Record<string, unknown>).blocked_at)));
});

test('BR-3b: releasing a hold leaves another block alone and sends nothing', async () => {
  const r = await requirement({ sku: `BR3B-OTHER-${randomUUID().slice(0, 6)}` });
  await sql()`update bridge.production_requirement set produce_block_reason = 'NO_FORMULA_LINK', produce_blocked_at = now(),
                     customer_hold_reason = 'material_change_unacknowledged', customer_hold_since = now()
               where alembic_requirement_id = ${r.id}`;
  assert.equal((await changed(r, 2, { hold: null })).status, 200);
  assert.equal((await blockOf(r.id)).produce_block_reason, 'NO_FORMULA_LINK');
  assert.equal((await outbox('ProductionRequirementUnblocked', r.id)).length, 0);
});

test('BR-3b: switched off, the block is recorded and nothing is queued', async () => {
  delete process.env[BRIDGE_SEND_ENV];
  const r = await requirement({ sku: `BR3B-OFF-${randomUUID().slice(0, 6)}` });
  await refused(r.id, 'UNKNOWN_SKU');
  assert.equal((await blockOf(r.id)).produce_block_reason, 'UNKNOWN_SKU');
  assert.equal((await outbox('ProductionRequirementBlocked', r.id)).length, 0);
});
