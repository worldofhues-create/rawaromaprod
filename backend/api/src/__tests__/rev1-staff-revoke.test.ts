/**
 * REV-1 (+MAS-2) -- a staff account RAC OS suspends or deactivates is made inactive in the factory.
 *
 * Before: RAC OS ended its own sessions and told RawProd nothing; the RawProd account stayed active and its
 * refresh token renewed for 30 days. Now `staff.access.revoked` sets `is_active = false` and
 * `status = 'SUSPENDED'` on the account bound to that RAC OS staff id (or, if never bound, the one with that
 * email), so refresh() and the assertion sign-in both refuse it. Nothing here ever re-activates an account.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { ImporterService } from '../bridge/importer.service.js';
import { sealSecret } from '../bridge/secret-box.js';
import { signBody } from '../bridge/signing.js';
import { ensureSchema, bridgeDb, testClient, closeTestClient } from '../../../test-support/db.js';

const SECRET = 'rev1-staff-revoke-secret';
let importer: ImporterService;

before(async () => {
  await ensureSchema();
  process.env.BRIDGE_HMAC_KEK = process.env.BRIDGE_HMAC_KEK ?? randomBytes(32).toString('base64');
  await testClient()`insert into bridge.connector_config (id, enabled, webhook_url, hmac_secret_sealed)
            values ('default', true, 'https://rac.example.test/api/v1/bridge/rawprod/webhooks/in', ${sealSecret(SECRET)})
            on conflict (id) do update set enabled = true, webhook_url = excluded.webhook_url,
                                           hmac_secret_sealed = excluded.hmac_secret_sealed`;
  importer = new ImporterService(bridgeDb(), testClient());
});
after(async () => { await closeTestClient(); });

function revoked(staffId: string, email: string, version = 1) {
  return {
    event_id: randomUUID(), version, type: 'staff.access.revoked', org_id: randomUUID(), correlation_id: randomUUID(),
    causation_id: null, occurred_at: new Date().toISOString(), source: 'alembic',
    aggregate: { type: 'staff_access', id: staffId },
    payload: { staff_id: staffId, email, hold: 'suspended', revoked_at: new Date().toISOString() },
  };
}
function send(env: unknown) {
  const body = JSON.stringify(env);
  return importer.handleAlembicEvent(body, signBody(body, SECRET));
}
async function user(opts: { email: string; subject: string | null }) {
  const id = randomUUID();
  await testClient()`insert into iam.user_master (user_id, email, user_name, is_active, status, alembic_subject, created_by, updated_by)
    values (${id}, ${opts.email}, ${opts.email}, true, 'ACTIVE', ${opts.subject}, 'test', 'test')`;
  return id;
}
const state = async (id: string) => (await testClient()`select is_active, status from iam.user_master where user_id = ${id}`)[0]!;

test('REV-1: staff.access.revoked makes the bound account inactive; an unbound one is matched by email; an unknown one is recorded and changes nothing', async () => {
  const staffId = randomUUID();
  const bound = await user({ email: `rev1-${staffId.slice(0, 8)}@rawaroma.local`, subject: staffId });
  const env = revoked(staffId, `REV1-${staffId.slice(0, 8)}@rawaroma.local`);
  assert.equal((await send(env)).body.outcome, 'applied');
  assert.deepEqual(await state(bound), { is_active: false, status: 'SUSPENDED' });
  assert.equal((await send(env)).body.outcome, 'already_seen');

  const other = randomUUID();
  const unbound = await user({ email: `rev1u-${other.slice(0, 8)}@rawaroma.local`, subject: null });
  assert.equal((await send(revoked(other, `rev1u-${other.slice(0, 8)}@rawaroma.local`))).body.outcome, 'applied');
  assert.deepEqual(await state(unbound), { is_active: false, status: 'SUSPENDED' });

  // An email that belongs to an account bound to a DIFFERENT RAC OS identity is not touched (no cross-account reach).
  const third = randomUUID();
  const elsewhere = await user({ email: `rev1x-${third.slice(0, 8)}@rawaroma.local`, subject: randomUUID() });
  assert.equal((await send(revoked(third, `rev1x-${third.slice(0, 8)}@rawaroma.local`))).body.outcome, 'applied');
  assert.deepEqual(await state(elsewhere), { is_active: true, status: 'ACTIVE' });

  const audit = await testClient()`select after from bridge.audit_events where action = 'bridge.staff_access_revoked' and entity_id = ${env.event_id}`;
  assert.equal(audit.length, 1, 'on file');
  assert.deepEqual((audit[0]!.after as Record<string, unknown>).userIds, [bound]);
});

test('REV-1: a malformed revocation is refused permanently, never applied', async () => {
  const env = revoked(randomUUID(), 'not-an-email');
  const r = await send(env);
  assert.equal(r.status, 400);
  assert.equal(r.body.outcome, 'bad_payload');
});
