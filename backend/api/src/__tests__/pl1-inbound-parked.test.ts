/**
 * PL-1 (gap-audit rawprod.md PL-1, review-full.md PL-1 PARTLY) -- an event from the sales system that
 * RawProd parked is visible, and one parked too long reaches every admin.
 *
 * Before: BR-1 re-applies a parked requirement event once its predecessor lands, but an event whose
 * predecessor NEVER arrives stayed parked with only a count on Platform -> Sales system link, no list
 * of which order it was, and no alert (`bridge.failing` fires on outbound parked only). A customer's
 * cancel could sit unseen while the factory made the order.
 *
 * Now: GET /v1/bridge/inbound/parked lists them (no payload), and Ruh raises `bridge.inbound_parked`
 * to the admins once the oldest has been parked longer than `bridge.inboundParkedMinutes` (data, set
 * on Ruh's settings screen).
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, randomUUID } from 'node:crypto';
import { ImporterService } from '../bridge/importer.service.js';
import { InboundAdminService } from '../bridge/inbound-admin.service.js';
import { sealSecret } from '../bridge/secret-box.js';
import { signBody } from '../bridge/signing.js';
import { detectBridge, DETECTOR_KINDS, type BridgeFacts } from '../ruh/ruh-detectors.js';
import { RUH_DEFAULTS, RUH_SETTINGS } from '../ruh/ruh-settings.service.js';
import { ensureSchema, bridgeDb, testClient, closeTestClient } from '../../../test-support/db.js';

const SECRET = 'pl1-inbound-parked-secret';
let importer: ImporterService;
let admin: InboundAdminService;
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
  sku = 'PL1-' + randomUUID().slice(0, 8);
  await sql`insert into packaging.product_master (product_id, formula_id, product_name) values (${productId}, ${randomUUID()}, 'PL-1 product')`;
  await sql`insert into packaging.product_sku (product_id, sku_code) values (${productId}, ${sku})`;
  importer = new ImporterService(bridgeDb(), sql);
  admin = new InboundAdminService(sql);
});
after(async () => { await closeTestClient(); });

function ev(reqId: string, type: string, version: number, payload: Record<string, unknown> = {}) {
  return {
    event_id: randomUUID(), version, type, org_id: orgId, correlation_id: randomUUID(), causation_id: null,
    occurred_at: new Date().toISOString(), source: 'alembic',
    aggregate: { type: 'production_requirement', id: reqId },
    payload: { requirement_id: reqId, order_ref: 'SO-PL1-SECRET', ...payload },
  };
}
function send(env: unknown) {
  const body = JSON.stringify(env);
  return importer.handleAlembicEvent(body, signBody(body, SECRET));
}

test('PL-1: a parked inbound event is listed (type, order, version, reason, since) without its payload, and leaves the list once applied', async () => {
  const reqId = randomUUID();
  const cancelled = ev(reqId, 'ProductionRequirementCancelled', 2, { reason: 'customer cancelled' });
  assert.equal((await send(cancelled)).body.outcome, 'parked_unknown_aggregate');

  const page = await admin.listParked();
  const row = page.items.find((i) => i.eventId === cancelled.event_id);
  assert.ok(row, 'the parked cancel is listed');
  assert.equal(row!.type, 'ProductionRequirementCancelled');
  assert.equal(row!.aggregateId, reqId);
  assert.equal(row!.version, 2);
  assert.equal(row!.parkedReason, 'unknown_aggregate');
  assert.ok(row!.receivedAt && !Number.isNaN(Date.parse(row!.receivedAt)));
  assert.ok(page.total >= 1 && page.total >= page.items.length, 'the total is the whole backlog, not the page');
  assert.doesNotMatch(JSON.stringify(page), /SO-PL1-SECRET|customer cancelled/, 'no payload leaves the server');

  await send(ev(reqId, 'ProductionRequirementCreated', 1, {
    mapped_sku: sku, qty: '10', uom: 'kg', pack_size: null, needed_by: '2026-12-30T00:00:00.000Z', priority: 'normal' }));
  const after = await admin.listParked();
  assert.equal(after.items.find((i) => i.eventId === cancelled.event_id), undefined, 'applied once v1 landed, so no longer listed');
});

test('PL-1: the list is oldest first and bounded', async () => {
  const page = await admin.listParked(1);
  assert.ok(page.items.length <= 1);
  const all = await admin.listParked(500);
  const times = all.items.map((i) => Date.parse(i.receivedAt));
  assert.deepEqual(times, [...times].sort((a, b) => a - b));
});

const NOW = new Date('2026-12-19T10:00:00.000Z');
const facts = (over: Partial<BridgeFacts['inbound']>): BridgeFacts => ({
  connector: { configured: true, enabled: true },
  outbound: { waiting: 0, parked: 0, oldestWaitingAt: null },
  inbound: { parked: 0, oldestParkedAt: null, ...over },
  catalogue: { items: 0, lastSyncedAt: null },
  ruhQueue: { waiting: 0, parked: 0, oldestWaitingAt: null },
});

test('PL-1: the threshold is a Ruh setting (data), 60 minutes unless changed', () => {
  assert.equal(RUH_DEFAULTS['bridge.inboundParkedMinutes'], 60);
  assert.equal(RUH_SETTINGS.shape['bridge.inboundParkedMinutes'].safeParse(0).success, false);
  assert.ok(DETECTOR_KINDS.bridge.includes('bridge.inbound_parked' as never), 'owned by the bridge group, so it clears when the list empties');
});

test('PL-1: parked past the threshold -> an urgent note for every admin, mirrored to the sales system; under it -> nothing', () => {
  const S = { ...RUH_DEFAULTS, 'bridge.inboundParkedMinutes': 60 };
  const young = detectBridge(facts({ parked: 2, oldestParkedAt: new Date(NOW.getTime() - 20 * 60_000).toISOString() }), S, NOW);
  assert.equal(young.find((i) => i.kind === 'bridge.inbound_parked'), undefined);

  const old = detectBridge(facts({ parked: 2, oldestParkedAt: new Date(NOW.getTime() - 90 * 60_000).toISOString() }), S, NOW);
  const i = old.find((x) => x.kind === 'bridge.inbound_parked');
  assert.ok(i, 'raised once the oldest has waited 90 min against a 60 min threshold');
  assert.equal(i!.severity, 'urgent');
  for (const r of ['owner', 'admin', 'super_admin', 'platform_super_admin']) assert.ok(i!.audienceRoles.includes(r), `${r} hears of it`);
  assert.equal(i!.mirror, true, 'the sales system admins hear of it too');
  assert.equal(i!.deepLink, '#/bridge');
  assert.match(i!.title, /2 updates from the sales system/);
  assert.match(i!.body, /90 min/);

  const lowered = detectBridge(facts({ parked: 1, oldestParkedAt: new Date(NOW.getTime() - 20 * 60_000).toISOString() }), { ...S, 'bridge.inboundParkedMinutes': 15 }, NOW);
  assert.ok(lowered.find((x) => x.kind === 'bridge.inbound_parked'), 'a lower threshold set as data takes effect');
});

test('PL-1: Platform -> Sales system link lists the held-back incoming updates, and the setting is on Ruh\'s screen', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
  const platform = readFileSync(join(root, 'web-platform/platform.js'), 'utf8');
  assert.match(platform, /\/v1\/bridge\/inbound\/parked/);
  assert.match(platform, /function heldInCard\(/);
  const ruh = readFileSync(join(root, 'web-platform/ruh.js'), 'utf8');
  assert.match(ruh, /'bridge\.inboundParkedMinutes'/);
});
