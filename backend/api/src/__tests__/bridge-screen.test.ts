/**
 * BRIDGE-SCREEN: RawProd had no screen for its connection to RAC OS. PUT /v1/bridge/config was the only
 * way to set RAC OS's webhook address and the shared signing secret, so no person could connect the
 * bridge, and production has never carried a bridge event. The change was also unaudited.
 *
 *   read     GET /v1/bridge/config says whether the link is on, the address, and whether a secret is held
 *            -- never the secret, sealed or not -- behind the same permission as the write
 *   audit    every save writes bridge.audit_events: what changed (on/off, address, "secret replaced"),
 *            never the secret's value, and who did it
 *   keep     a save with no secret keeps the one held (the field is write-only: blank means keep)
 *   screen   Platform -> Sales system link carries a Connection card for platform:flag:write: the
 *            address, a masked write-only secret field, a switch, Save; and the PL-1 lists stay
 * Real Postgres.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { META_PERMISSIONS } from '@core/backend-kernel';
import { BridgeController } from '../bridge/bridge.controller.js';
import { RequirementsQueueService } from '../bridge/requirements-queue.service.js';
import { ConfigAdminService } from '../bridge/config-admin.service.js';
import { ImporterService } from '../bridge/importer.service.js';
import { OutboxAdminService } from '../bridge/outbox-admin.service.js';
import { InboundAdminService } from '../bridge/inbound-admin.service.js';
import { ensureSchema, bridgeDb, testClient, principal, closeTestClient } from '../../../test-support/db.js';

const SECRET = 'bridge-screen-secret-value-0123456789';
const ADMIN = '00000000-0000-7000-8000-0000000000c7';
let controller: BridgeController;

before(async () => {
  await ensureSchema();
  process.env.BRIDGE_HMAC_KEK = process.env.BRIDGE_HMAC_KEK ?? Buffer.alloc(32, 7).toString('base64');
  const db = bridgeDb(), sql = testClient();
  controller = new BridgeController(new ImporterService(db, sql), new ConfigAdminService(db), new RequirementsQueueService(sql),
    new OutboxAdminService(db), new InboundAdminService(sql));
});
after(async () => { await closeTestClient(); });

test('read: the status says on/off, the address and whether a secret is held, never the secret; same permission as the write', async () => {
  await controller.configure({ enabled: true, webhookUrl: 'https://rac.example.com/api/v1/bridge/rawprod/webhooks/in', hmacSecret: SECRET },
    principal({ userId: ADMIN }));
  const s = await controller.configStatus() as unknown as Record<string, unknown>;
  assert.equal(s.enabled, true);
  assert.equal(s.webhookUrl, 'https://rac.example.com/api/v1/bridge/rawprod/webhooks/in');
  assert.equal(s.hasSecret, true);
  assert.equal(s.configuredBy, ADMIN);
  const text = JSON.stringify(s);
  assert.ok(!text.includes(SECRET), 'the secret never leaves');
  assert.ok(!('hmacSecretSealed' in s) && !('hmacSecret' in s));
  const perm = (m: string) => Reflect.getMetadata(META_PERMISSIONS, (BridgeController.prototype as unknown as Record<string, object>)[m]!);
  assert.deepEqual(perm('configStatus'), perm('configure'));
});

test('audit: each save is recorded with who and what changed, never the secret; a save with no secret keeps the one held', async () => {
  const sql = testClient();
  const before = Number((await sql`select count(*)::int as n from bridge.audit_events where action = 'bridge.config_changed'`)[0]!.n);
  await controller.configure({ hmacSecret: SECRET + '-new' }, principal({ userId: ADMIN }));
  await controller.configure({ enabled: false }, principal({ userId: ADMIN }));
  const rows = await sql`select actor_id::text as actor, before, after from bridge.audit_events where action = 'bridge.config_changed'
                           order by occurred_at desc, id limit 2`;
  assert.equal(Number((await sql`select count(*)::int as n from bridge.audit_events where action = 'bridge.config_changed'`)[0]!.n), before + 2);
  for (const r of rows) {
    assert.equal(r.actor, ADMIN);
    assert.ok(!JSON.stringify([r.before, r.after]).includes(SECRET), 'no secret, sealed or plain, in the audit');
  }
  const [off, replaced] = rows as unknown as Array<{ after: Record<string, unknown>; before: Record<string, unknown> }>;
  assert.equal(replaced!.after.secretReplaced, true);
  assert.equal(off!.after.secretReplaced, false);
  assert.equal(off!.before.enabled, true);
  assert.equal(off!.after.enabled, false);
  const s = await controller.configStatus();
  assert.equal(s.hasSecret, true, 'a save without a secret keeps the one held');
});

test('screen: Platform -> Sales system link has a Connection card with the address, a write-only masked secret and Save; the parked lists stay', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
  const js = readFileSync(join(root, 'web-platform/platform.js'), 'utf8');
  assert.match(js, /function connectionCard\(/);
  const card = js.slice(js.indexOf('function connectionCard('), js.indexOf('function connectionCard(') + 4000);
  assert.match(card, /api\('\/v1\/bridge\/config'\)/, 'reads the status');
  assert.match(card, /method: 'PUT'/, 'saves through the existing route');
  assert.match(card, /type: 'password', autocomplete: 'new-password'/, 'the secret is masked and never prefilled');
  assert.doesNotMatch(card, /value: s\.hmac|hmacSecretSealed/, 'nothing puts a secret back in the field');
  assert.match(js, /hasPerm\('platform:flag:write'\)\) content\.appendChild\(await connectionCard\(\)\)/);
  assert.match(js, /function heldInCard\(/);
  assert.match(js, /function heldBackCard\(/);
  const sw = readFileSync(join(root, 'web-platform/sw.js'), 'utf8');
  assert.match(sw, /platform-shell-v(3[4-9]|[4-9]\d)'; \/\/ .*v34: BRIDGE-SCREEN/, 'shipped in v34 or a later cache'); // RAW-NAME bumped it to v35
});
