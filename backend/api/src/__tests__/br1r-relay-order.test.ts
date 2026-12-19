/**
 * BR-1R (TASKMASTER, gap-audit rawprod.md BR-1 "the same backoff hole exists in RawProd's relay") --
 * the RawProd -> RAC OS direction keeps one aggregate's events in order.
 *
 * Before: the relay held a later event only behind a PARKED earlier one for the same aggregate. An
 * earlier event still backing off after a failed attempt (2^n s) did not hold it, so v2 went out ahead
 * of v1 -- ProductionCompleted before ProductionStarted, a hold release before the hold -- and RAC OS,
 * which applies an aggregate strictly in order, had to park the overtaking event.
 *
 * Now: a later event waits behind ANY undelivered earlier event for the same aggregate (backing off,
 * parked, or not yet tried); a discarded one no longer holds it. Events with no aggregate never wait.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { BridgeRelayService } from '../bridge/relay.service.js';
import { OutboxAdminService } from '../bridge/outbox-admin.service.js';
import { sealSecret } from '../bridge/secret-box.js';
import { ensureSchema, bridgeDb, testClient, closeTestClient } from '../../../test-support/db.js';

const SECRET = 'br1r-relay-order-secret';
let relay: BridgeRelayService;
let admin: OutboxAdminService;

before(async () => {
  await ensureSchema();
  process.env.BRIDGE_HMAC_KEK = process.env.BRIDGE_HMAC_KEK ?? randomBytes(32).toString('base64');
  const sql = testClient();
  await sql`insert into bridge.connector_config (id, enabled, webhook_url, hmac_secret_sealed)
            values ('default', true, 'https://rac.example.test/api/v1/bridge/rawprod/webhooks/in', ${sealSecret(SECRET)})
            on conflict (id) do update set enabled = true, webhook_url = excluded.webhook_url,
                                           hmac_secret_sealed = excluded.hmac_secret_sealed`;
  // Other files' unsent rows are not this file's to deliver (same isolation as bridge-poison.test.ts).
  await sql`update bridge.outbox set published_at = now() where published_at is null`;
  relay = new BridgeRelayService(bridgeDb());
  admin = new OutboxAdminService(bridgeDb());
});
after(async () => { relay?.onModuleDestroy(); await closeTestClient(); });

async function queue(type: string, aggregateId: string | null): Promise<string> {
  const r = await testClient()`insert into bridge.outbox (type, aggregate_id, payload)
    values (${type}, ${aggregateId}, ${JSON.stringify({ requirement_id: aggregateId ?? randomUUID(), _bridge_version: 2 })}::jsonb)
    returning id`;
  return r[0]!.id as string;
}
const published = async (id: string) => (await testClient()`select published_at from bridge.outbox where id = ${id}`)[0]!.published_at as Date | null;

/** A scripted RAC OS: `fail` answers 503 for the ids in it; everything else is applied. */
function rac(fail: Set<string>, calls: string[]) {
  relay.fetchImpl = async (_url, init) => {
    const id = JSON.parse(String(init?.body ?? '{}')).event_id as string;
    calls.push(id);
    return fail.has(id)
      ? new Response(JSON.stringify({ outcome: 'transient_error', permanent: false }), { status: 503 })
      : new Response('{"outcome":"applied"}', { status: 200 });
  };
}

test('BR-1R: v2 is not sent while v1 is backing off; once v1 lands, v2 follows in order', async () => {
  const agg = randomUUID();
  const v1 = await queue('ProductionStarted', agg);
  const v2 = await queue('ProductionCompleted', agg);
  const calls: string[] = [];
  const fail = new Set([v1]);
  rac(fail, calls);
  await relay.drain();
  assert.ok(calls.includes(v1), 'v1 was tried');
  assert.equal(calls.includes(v2), false, 'v2 waits: v1 is backing off, not parked, and still holds it');
  assert.equal(await published(v2), null);
  await relay.drain();
  assert.equal(calls.includes(v2), false, 'still waiting while v1 backs off');

  fail.clear();
  await testClient()`update bridge.outbox_delivery set next_attempt_at = now() where outbox_id = ${v1}`;
  await relay.drain();
  assert.ok(await published(v1), 'v1 delivered');
  await relay.drain();
  assert.ok(await published(v2), 'then v2');
  assert.ok(calls.lastIndexOf(v1) < calls.indexOf(v2), 'v1 reached RAC OS before v2');
});

test('BR-1R: an earlier event discarded by an operator no longer holds the later one', async () => {
  const agg = randomUUID();
  const v1 = await queue('ProductionStarted', agg);
  const v2 = await queue('ProductionCompleted', agg);
  const calls: string[] = [];
  rac(new Set([v1]), calls);
  await testClient()`insert into bridge.outbox_delivery (outbox_id, attempts, next_attempt_at, parked_at, parked_reason)
                     values (${v1}, 1, now(), now(), 'permanent')`;
  await relay.drain();
  assert.equal(calls.includes(v2), false, 'held behind the parked v1');
  await admin.discard(v1, '00000000-0000-7000-8000-0000000000f1', 'sent by hand to the sales system');
  await relay.drain();
  assert.ok(await published(v2), 'v1 discarded: v2 goes');
});

test('BR-1R: events of different aggregates, and events with no aggregate, do not wait on each other', async () => {
  const a = randomUUID(), b = randomUUID();
  const a1 = await queue('ProductionStarted', a);
  const b1 = await queue('ProductionStarted', b);
  const n1 = await queue('factory.rules.state', null);
  const calls: string[] = [];
  rac(new Set([a1]), calls);
  await relay.drain();
  assert.equal(await published(a1), null);
  assert.ok(await published(b1), 'another aggregate is not held by a1');
  assert.ok(await published(n1), 'an event with no aggregate is never held');
});
