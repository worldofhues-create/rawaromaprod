/**
 * FIX-RP (Test_Cases P09, E068, E069, E204, E259, E260) — the factory's half of the ALEMBIC bridge,
 * against real Postgres, the real signed ImporterService and the real BridgeRelayService with a
 * scripted ALEMBIC transport. Every case is named by its Test_Cases row.
 *
 *   P09   a requirement goes in signed, is acknowledged out signed, and a completion reconciles it.
 *   E068  the acknowledgement is a signed ProductionRequirementAccepted, keyed to the requirement.
 *   E069  a lost response (ALEMBIC re-sends the same event) never creates a second requirement or
 *         a second acknowledgement.
 *   E204  two tenants' requirements: each acknowledgement carries its own org id and nothing of
 *         the other's.
 *   E259  an event stamped by a clock far from the factory's is recorded as a discrepancy, and the
 *         order of application is the per-requirement version, never the wall clock.
 *   E260  ALEMBIC unreachable: the factory's own work still commits, the outbound facts queue with
 *         a backoff, and they go out exactly once when ALEMBIC is back.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { ImporterService } from '../bridge/importer.service.js';
import { BridgeRelayService } from '../bridge/relay.service.js';
import { sealSecret } from '../bridge/secret-box.js';
import { signBody, verifyBody } from '../bridge/signing.js';
import { BRIDGE_CLOCK_SKEW_TOLERANCE_SECONDS } from '../bridge/contract.js';
import { ensureSchema, bridgeDb, testClient, closeTestClient } from '../../../test-support/db.js';

const SECRET = 'tc-bridge-requirements-secret';
const WEBHOOK = 'https://alembic.example.test/api/v1/bridge/rawprod/webhooks/in';
let importer: ImporterService;
let relay: BridgeRelayService;
let sku: string;

before(async () => {
  await ensureSchema();
  process.env.BRIDGE_HMAC_KEK = process.env.BRIDGE_HMAC_KEK ?? randomBytes(32).toString('base64');
  const sql = testClient();
  await sql`insert into bridge.connector_config (id, enabled, webhook_url, hmac_secret_sealed)
            values ('default', true, ${WEBHOOK}, ${sealSecret(SECRET)})
            on conflict (id) do update set enabled = true, webhook_url = excluded.webhook_url,
                                           hmac_secret_sealed = excluded.hmac_secret_sealed`;
  const productId = randomUUID();
  sku = 'TCB-' + randomUUID().slice(0, 8);
  await sql`insert into packaging.product_master (product_id, formula_id, product_name) values (${productId}, ${randomUUID()}, 'TC bridge product')`;
  await sql`insert into packaging.product_sku (product_id, sku_code) values (${productId}, ${sku})`;
  // ISOLATION (as bridge-poison.test.ts): one drain sends the 50 oldest due rows, and files that run
  // before this one (prom-*) leave more than 50 of their own unsent, which pushed E068's acknowledgement
  // out of the drain. They are not this file's to deliver.
  await sql`update bridge.outbox set published_at = now() where published_at is null`;
  importer = new ImporterService(bridgeDb(), sql);
  relay = new BridgeRelayService(bridgeDb());
});
after(async () => { relay?.onModuleDestroy(); await closeTestClient(); });

function created(o: { reqId?: string; orgId?: string; occurredAt?: string; type?: string; version?: number; payload?: Record<string, unknown> } = {}) {
  const reqId = o.reqId ?? randomUUID();
  return {
    event_id: randomUUID(), version: o.version ?? 1, type: o.type ?? 'ProductionRequirementCreated',
    org_id: o.orgId ?? randomUUID(), correlation_id: randomUUID(), causation_id: null,
    occurred_at: o.occurredAt ?? new Date().toISOString(), source: 'alembic',
    aggregate: { type: 'production_requirement', id: reqId },
    payload: { requirement_id: reqId, order_ref: 'SO-TCB', mapped_sku: sku, qty: '10', uom: 'kg', pack_size: null,
      needed_by: '2026-12-20T00:00:00.000Z', priority: 'normal', ...(o.payload ?? {}) },
  };
}
function send(env: unknown) {
  const body = JSON.stringify(env);
  return importer.handleAlembicEvent(body, signBody(body, SECRET));
}
const outboxFor = (reqId: string) => testClient()`select id::text as id, type, payload, published_at from bridge.outbox where aggregate_id = ${reqId} order by seq`;
const reqRow = async (reqId: string) => (await testClient()`select lifecycle_status, last_applied_version::int as v, qty::text as qty, org_id::text as org
                                                             from bridge.production_requirement where alembic_requirement_id = ${reqId}`)[0];

/** Scripted ALEMBIC: records every delivery (verified signed) and answers `answer` for the ids asked. */
function alembic(sent: Array<{ body: Record<string, unknown>; raw: string }>, answer: (id: string) => Response | 'down' = () => new Response('{"outcome":"applied"}', { status: 200 })) {
  relay.fetchImpl = async (_url, init) => {
    const raw = String(init?.body ?? '');
    const sig = (init?.headers as Record<string, string>)['x-bridge-signature'];
    assert.ok(verifyBody(raw, SECRET, sig), 'every delivery to ALEMBIC is signed over its exact bytes');
    const body = JSON.parse(raw) as Record<string, unknown>;
    const a = answer(String(body.event_id));
    if (a === 'down') throw Object.assign(new Error('connect ECONNREFUSED alembic'), { code: 'ECONNREFUSED' });
    sent.push({ body, raw });
    return a;
  };
}

test('E068: a signed requirement is accepted and acknowledged by a signed ProductionRequirementAccepted for that requirement, version 1', async () => {
  const env = created();
  const r = await send(env);
  assert.equal(r.status, 200);
  assert.equal(r.body.outcome, 'applied');
  assert.equal((await reqRow(env.aggregate.id))!.lifecycle_status, 'ACCEPTED');
  const sent: Array<{ body: Record<string, unknown>; raw: string }> = [];
  alembic(sent);
  await relay.drain();
  const ack = sent.find((s) => (s.body.aggregate as { id: string }).id === env.aggregate.id);
  assert.ok(ack, 'the acknowledgement was delivered');
  assert.equal(ack.body.type, 'ProductionRequirementAccepted');
  assert.equal(ack.body.version, 1);
  assert.equal(ack.body.source, 'rawprod');
  assert.equal(ack.body.org_id, env.org_id, 'acknowledged to the tenant that asked');
  assert.deepEqual(ack.body.aggregate, { type: 'production_requirement', id: env.aggregate.id });
  assert.equal((ack.body.payload as Record<string, unknown>).requirement_id, env.aggregate.id);
  assert.equal((ack.body.payload as Record<string, unknown>)._bridge_version, undefined, 'transport metadata is stripped');
  assert.ok((await outboxFor(env.aggregate.id))[0]!.published_at, 'marked delivered once ALEMBIC answered 200');
  // An unsigned or wrongly signed requirement is not acknowledged at all.
  const forged = created();
  const raw = JSON.stringify(forged);
  assert.equal((await importer.handleAlembicEvent(raw, signBody(raw, 'not-the-secret'))).status, 401);
  assert.equal((await outboxFor(forged.aggregate.id)).length, 0);
  // An unknown SKU is answered, never silently accepted.
  const unmapped = created({ payload: { mapped_sku: 'NO-SUCH-SKU-' + randomUUID().slice(0, 6) } });
  await send(unmapped);
  assert.deepEqual((await outboxFor(unmapped.aggregate.id)).map((o) => o.type), ['ProductionRequirementRejectedMapping']);
});

test('E069: ALEMBIC re-sending a requirement whose response was lost creates no second requirement and no second acknowledgement', async () => {
  const env = created();
  assert.equal((await send(env)).body.outcome, 'applied');
  // The response was lost: ALEMBIC re-sends the same signed event, more than once, and concurrently.
  const again = await Promise.all([send(env), send(env), send(env)]);
  for (const a of again) { assert.equal(a.status, 200); assert.equal(a.body.outcome, 'already_seen'); }
  const n = await testClient()`select count(*)::int as n from bridge.production_requirement where alembic_requirement_id = ${env.aggregate.id}`;
  assert.equal(n[0]!.n, 1);
  assert.deepEqual((await outboxFor(env.aggregate.id)).map((o) => o.type), ['ProductionRequirementAccepted'], 'one acknowledgement');
  // A second Created for the same requirement under a NEW event id (a re-raised retry) is parked, not applied twice.
  const reraised = await send({ ...env, event_id: randomUUID() });
  assert.equal(reraised.body.outcome, 'parked_out_of_order');
  assert.equal((await outboxFor(env.aggregate.id)).length, 1);
  // And the relay delivering the acknowledgement twice (its own lost response) is the same event id: ALEMBIC dedupes it.
  const sent: Array<{ body: Record<string, unknown>; raw: string }> = [];
  let first = true;
  alembic(sent, () => { if (first) { first = false; return new Response('', { status: 503 }); } return new Response('{"outcome":"applied"}', { status: 200 }); });
  await relay.drain();
  const [row] = await outboxFor(env.aggregate.id);
  await testClient()`update bridge.outbox_delivery set next_attempt_at = now() - interval '1 second' where outbox_id = ${row!.id}::uuid`;
  await relay.drain();
  const mine = sent.filter((s) => (s.body.aggregate as { id: string }).id === env.aggregate.id);
  assert.equal(mine.length, 1, 'delivered once after the failed attempt');
  assert.equal(mine[0]!.body.event_id, row!.id, 'the retry carries the same event id, so ALEMBIC can dedupe it');
});

test('P09: a requirement is transmitted in, acknowledged out, and reconciled by ALEMBIC\'s completion: COMPLETE once, re-sent completion changes nothing', async () => {
  const env = created();
  await send(env);
  const fulfilled = {
    event_id: randomUUID(), version: 2, type: 'ProductionRequirementFulfilled', org_id: env.org_id, correlation_id: env.correlation_id,
    causation_id: null, occurred_at: new Date().toISOString(), source: 'alembic', aggregate: env.aggregate,
    payload: { requirement_id: env.aggregate.id, order_ref: 'SO-TCB', received_qty: '10', uom: 'kg', receipt_ref: 'GRN-TCB-1', received_at: new Date().toISOString() },
  };
  const r = await send(fulfilled);
  assert.equal(r.body.outcome, 'applied', JSON.stringify(r.body));
  assert.equal((await reqRow(env.aggregate.id))!.lifecycle_status, 'COMPLETE');
  const types = (await outboxFor(env.aggregate.id)).map((o) => o.type);
  assert.equal(types[0], 'ProductionRequirementAccepted');
  assert.equal(types.filter((t) => t === 'ProductionRequirementCompleted').length, 1, JSON.stringify(types));
  assert.equal((await send(fulfilled)).body.outcome, 'already_seen');
  assert.equal((await outboxFor(env.aggregate.id)).length, types.length, 'a re-sent completion emits nothing');
});

test('E204: two tenants\' requirements share the factory; each acknowledgement carries its own tenant and nothing of the other\'s', async () => {
  const orgA = randomUUID(), orgB = randomUUID();
  const a = created({ orgId: orgA, payload: { order_ref: 'SO-PARTNER-A' } });
  const b = created({ orgId: orgB, payload: { order_ref: 'SO-PARTNER-B' } });
  await send(a); await send(b);
  assert.equal((await reqRow(a.aggregate.id))!.org, orgA);
  assert.equal((await reqRow(b.aggregate.id))!.org, orgB);
  const sent: Array<{ body: Record<string, unknown>; raw: string }> = [];
  alembic(sent);
  await relay.drain();
  const ackA = sent.find((s) => (s.body.aggregate as { id: string }).id === a.aggregate.id)!;
  const ackB = sent.find((s) => (s.body.aggregate as { id: string }).id === b.aggregate.id)!;
  assert.equal(ackA.body.org_id, orgA);
  assert.equal(ackB.body.org_id, orgB);
  for (const [ack, other] of [[ackA, b], [ackB, a]] as const) {
    assert.ok(!ack.raw.includes(other.org_id), 'no other tenant id in the bytes sent');
    assert.ok(!ack.raw.includes(other.aggregate.id), 'no other tenant requirement in the bytes sent');
    assert.ok(!ack.raw.includes(other.payload.order_ref), 'no other tenant order in the bytes sent');
    assert.ok(!ack.raw.includes(other.correlation_id));
  }
});

test('E259: an event stamped by a clock far from the factory\'s is applied by version and recorded as a clock discrepancy; a near clock is not', async () => {
  const skewMs = 2 * 3600 * 1000;
  const ahead = created({ occurredAt: new Date(Date.now() + skewMs).toISOString() });
  assert.equal((await send(ahead)).body.outcome, 'applied');
  const audits = await testClient()`select action, after from bridge.audit_events where action = 'bridge.clock_skew' and after->>'eventId' = ${ahead.event_id}`;
  assert.equal(audits.length, 1, 'the discrepancy is on file');
  const a = audits[0]!.after as Record<string, unknown>;
  assert.equal(a.type, 'ProductionRequirementCreated');
  assert.equal(a.aggregateId, ahead.aggregate.id);
  assert.ok(Math.abs(Number(a.skewSeconds) - skewMs / 1000) < 60, `skew ${a.skewSeconds}s recorded`);
  assert.equal(a.toleranceSeconds, BRIDGE_CLOCK_SKEW_TOLERANCE_SECONDS);

  // Ordering: v2 stamped EARLIER than v1 (the sender's clock jumped back) still applies after v1, by version;
  // a v3 that arrives before v2 is parked, whatever its clock says.
  const changed = (v: number, at: Date, qty: string) => ({ ...created({ reqId: ahead.aggregate.id, type: 'ProductionRequirementChanged', version: v, occurredAt: at.toISOString(), payload: { qty } }), org_id: ahead.org_id });
  const v3 = changed(3, new Date(Date.now() + skewMs + 60_000), '30');
  assert.equal((await send(v3)).body.outcome, 'parked_out_of_order');
  const v2 = changed(2, new Date(Date.now() - skewMs), '20');
  assert.equal((await send(v2)).body.outcome, 'applied');
  // BR-1: v2 fills the gap, so the parked v3 re-applies after it (it used to stay parked for good).
  const row = await reqRow(ahead.aggregate.id);
  assert.equal(row!.v, 3);
  assert.equal(Number(row!.qty), 30, 'state follows the version, not the timestamp: v2 then v3');

  const near = created({ occurredAt: new Date(Date.now() - 5_000).toISOString() });
  await send(near);
  assert.equal((await testClient()`select 1 from bridge.audit_events where action = 'bridge.clock_skew' and after->>'eventId' = ${near.event_id}`).length, 0);
  // A duplicate of the skewed event is not recorded twice.
  await send(ahead);
  assert.equal((await testClient()`select 1 from bridge.audit_events where action = 'bridge.clock_skew' and after->>'eventId' = ${ahead.event_id}`).length, 1);
});

test('E260: ALEMBIC unreachable: the factory\'s work commits, acknowledgements queue with a backoff (not parked), and go out once when ALEMBIC is back', async () => {
  const sent: Array<{ body: Record<string, unknown>; raw: string }> = [];
  alembic(sent, () => 'down');
  const env = created();
  assert.equal((await send(env)).body.outcome, 'applied', 'the factory still takes the requirement');
  assert.equal((await reqRow(env.aggregate.id))!.lifecycle_status, 'ACCEPTED');
  await relay.drain();
  const [row] = await outboxFor(env.aggregate.id);
  assert.equal(row!.published_at, null, 'not delivered');
  const d = (await testClient()`select attempts, parked_at, next_attempt_at > now() as backed_off, last_error from bridge.outbox_delivery where outbox_id = ${row!.id}::uuid`)[0]!;
  assert.equal(d.attempts, 1);
  assert.equal(d.parked_at, null, 'a network failure is transient, never parked on the first try');
  assert.equal(d.backed_off, true);
  assert.match(String(d.last_error), /ECONNREFUSED/);
  // Meanwhile more factory work lands in the queue behind it.
  const env2 = created();
  await send(env2);
  // ALEMBIC is back.
  alembic(sent);
  await testClient()`update bridge.outbox_delivery set next_attempt_at = now() - interval '1 second' where outbox_id = ${row!.id}::uuid`;
  await relay.drain();
  await relay.drain();
  for (const e of [env, env2]) {
    const mine = sent.filter((s) => (s.body.aggregate as { id: string }).id === e.aggregate.id);
    assert.equal(mine.length, 1, 'each acknowledgement delivered exactly once');
    assert.ok((await outboxFor(e.aggregate.id))[0]!.published_at);
  }
});

/* Cross-repository contract, pinned on both sides. ALEMBIC's packages/domain/test/bridge-rawprod-contract.test.ts
 * holds the same body and the same signature: if either side changes the envelope's shape or the signing,
 * one of the two tests fails. */
const GOLDEN_ACK_SECRET = 'fix-rp-golden-vector';
const GOLDEN_ACK_BODY = '{"event_id":"0190f0a1-0000-7000-8000-0000000e0681","version":1,"type":"ProductionRequirementAccepted","org_id":"0190f0a1-0000-7000-8000-00000000b17e","correlation_id":"0190f0a1-0000-7000-8000-0000000e0682","causation_id":null,"occurred_at":"2026-12-01T03:00:00.000Z","source":"rawprod","aggregate":{"type":"production_requirement","id":"0190f0a1-0000-7000-8000-0000000e0683"},"payload":{"requirement_id":"0190f0a1-0000-7000-8000-0000000e0683","correlation_id":"0190f0a1-0000-7000-8000-0000000e0682"}}';
const GOLDEN_ACK_SIGNATURE = 'sha256=9e52fd3eec1d7aecbbfba4b36a7c1079539be21890515b1e8645d2a8d0cb8926';

test('E068 contract: the acknowledgement the relay sends has exactly the golden envelope\'s fields, and RawProd signs the golden body to the pinned signature', async () => {
  const env = created();
  await send(env);
  const sent: Array<{ body: Record<string, unknown>; raw: string }> = [];
  alembic(sent);
  await relay.drain();
  const ack = sent.find((s) => (s.body.aggregate as { id: string }).id === env.aggregate.id)!;
  const golden = JSON.parse(GOLDEN_ACK_BODY) as Record<string, unknown>;
  assert.deepEqual(Object.keys(ack.body), Object.keys(golden), 'same top-level fields, same order');
  assert.deepEqual(Object.keys(ack.body.payload as object).sort(), Object.keys(golden.payload as object).sort());
  assert.equal(signBody(GOLDEN_ACK_BODY, GOLDEN_ACK_SECRET), GOLDEN_ACK_SIGNATURE);
  assert.ok(verifyBody(GOLDEN_ACK_BODY, GOLDEN_ACK_SECRET, GOLDEN_ACK_SIGNATURE));
});
