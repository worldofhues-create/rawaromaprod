/**
 * E256 (FIX-RETRY), RawProd's half of REPLAY-SINCE: real Postgres, the real controller, the real relay's envelope.
 *
 *   signed      a request not signed `${timestamp}.${nonce}.${body}` with the bridge secret is a 401, and a nonce
 *               is spent once (a captured request cannot be replayed);
 *   after       only PUBLISHED events strictly after the named one, in `seq` order, paged with `next`/`more`;
 *               an unknown id is a 404, never "from the start"; unpublished, parked and discarded events are not sent;
 *   same bytes  each event is byte-for-byte the envelope the relay POSTs, with the relay's `x-bridge-signature`
 *               (verifyBody over the body with the bridge secret), and carries no field the event did not.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { BridgeController } from '../bridge/bridge.controller.js';
import { BridgeRelayService } from '../bridge/relay.service.js';
import { OutboxReplayService } from '../bridge/outbox-replay.service.js';
import { sealSecret } from '../bridge/secret-box.js';
import { signBody, verifyBody } from '../bridge/signing.js';
import { ensureSchema, bridgeDb, testClient, closeTestClient } from '../../../test-support/db.js';

const SECRET = 'e256-replay-since-secret';
const WEBHOOK = 'https://alembic.example.test/api/v1/bridge/rawprod/webhooks/in';
let controller: BridgeController;
let relay: BridgeRelayService;
const TENANT = randomUUID();

before(async () => {
  await ensureSchema();
  process.env.BRIDGE_HMAC_KEK = process.env.BRIDGE_HMAC_KEK ?? randomBytes(32).toString('base64');
  const sql = testClient();
  await sql`insert into bridge.connector_config (id, enabled, webhook_url, hmac_secret_sealed)
            values ('default', true, ${WEBHOOK}, ${sealSecret(SECRET)})
            on conflict (id) do update set enabled = true, webhook_url = excluded.webhook_url,
                                           hmac_secret_sealed = excluded.hmac_secret_sealed`;
  relay = new BridgeRelayService(bridgeDb());
  controller = new BridgeController(null as never, null as never, null as never, null as never,
    new OutboxReplayService(bridgeDb(), relay), bridgeDb());
});
after(async () => { relay?.onModuleDestroy(); await closeTestClient(); });

async function published(type: string, payload: Record<string, unknown>, publishedAt: Date | null = new Date()): Promise<string> {
  const r = await testClient()`insert into bridge.outbox (type, aggregate_id, payload, published_at)
    values (${type}, ${randomUUID()}, ${JSON.stringify({ ...payload, _org_id: TENANT })}::jsonb, ${publishedAt ? publishedAt.toISOString() : null}::timestamptz)
    returning id`;
  return r[0]!.id as string;
}

function fakeReply() {
  let code: number | undefined;
  const reply = { status(c: number) { code = c; return reply; } } as unknown as FastifyReply;
  return { reply, status: () => code };
}
async function ask(body: unknown, secret: string = SECRET, reuse?: { timestamp: string; nonce: string }) {
  const raw = JSON.stringify(body);
  const timestamp = reuse?.timestamp ?? String(Math.floor(Date.now() / 1000));
  const nonce = reuse?.nonce ?? randomUUID();
  const { reply, status } = fakeReply();
  const out = await controller.since({ rawBody: raw } as unknown as FastifyRequest, reply,
    signBody(`${timestamp}.${nonce}.${raw}`, secret), timestamp, nonce);
  return { out: out as Record<string, unknown>, status: status(), timestamp, nonce };
}

test('E256: replay-since is signed like the bridge: a wrong secret is a 401 and a nonce is spent once', async () => {
  const bad = await ask({ after: null, limit: 1 }, 'not-the-secret');
  assert.equal(bad.status, 401);
  assert.deepEqual(bad.out, { ok: false, reason: 'unauthenticated' });
  const good = await ask({ after: null, limit: 1 });
  assert.equal(good.status, undefined);
  assert.equal(good.out.ok, true);
  const again = await ask({ after: null, limit: 1 }, SECRET, { timestamp: good.timestamp, nonce: good.nonce });
  assert.equal(again.status, 401, 'a captured request is refused the second time');
});

test('E256: only the published events after the named one, in order, paged; each is the relay\'s own signed envelope', async () => {
  const anchor = await published('qc.batch.released', { lot_code: 'RAW-E256-0' });
  const a = await published('qc.batch.released', { lot_code: 'RAW-E256-1' });
  const unsent = await published('qc.batch.released', { lot_code: 'RAW-E256-X' }, null);
  const parked = await published('qc.batch.released', { lot_code: 'RAW-E256-P' }, null);
  await testClient()`insert into bridge.outbox_delivery (outbox_id, attempts, next_attempt_at, parked_at, parked_reason, updated_at)
    values (${parked}::uuid, 1, now(), now(), 'permanent', now())`;
  const b = await published('qc.batch.released', { lot_code: 'RAW-E256-2' });

  const first = await ask({ after: anchor, limit: 1 });
  assert.equal(first.out.ok, true);
  const p1 = first.out as { events: { event_id: string; body: string; signature: string }[]; next: string; more: boolean };
  assert.deepEqual(p1.events.map((e) => e.event_id), [a]);
  assert.equal(p1.next, a);
  assert.equal(p1.more, true);

  const second = await ask({ after: p1.next, limit: 50 });
  const p2 = second.out as typeof p1;
  assert.deepEqual(p2.events.map((e) => e.event_id), [b], 'not the unsent one, not the parked one');
  assert.ok(!p2.events.some((e) => e.event_id === unsent || e.event_id === parked));
  assert.equal(p2.more, false);

  for (const e of [...p1.events, ...p2.events]) {
    assert.ok(verifyBody(e.body, SECRET, e.signature), 'the relay\'s x-bridge-signature over the exact bytes');
    const env = JSON.parse(e.body) as Record<string, unknown>;
    assert.deepEqual(Object.keys(env).sort(),
      ['aggregate', 'causation_id', 'correlation_id', 'event_id', 'occurred_at', 'org_id', 'payload', 'source', 'type', 'version']);
    assert.equal(env.event_id, e.event_id);
    assert.equal(env.org_id, TENANT);
    assert.deepEqual(Object.keys(env.payload as object), ['lot_code'], 'transport metadata stripped; nothing added');
    /* Byte-for-byte what a delivery would carry. */
    const row = (await testClient()`select id, type, payload, aggregate_id, occurred_at, 0::int as attempts from bridge.outbox where id = ${e.event_id}`)[0]!;
    const built = await relay.envelopeFor(row as never, SECRET);
    assert.ok('body' in built && built.body === e.body);
  }
});

test('E256: an after that names no event here is a 404, never read as "from the start"; a malformed one is a 400', async () => {
  const unknown = await ask({ after: randomUUID() });
  assert.equal(unknown.status, 404);
  assert.deepEqual(unknown.out, { ok: false, reason: 'unknown_event' });
  const bad = await ask({ after: 'RAW-1' });
  assert.equal(bad.status, 400);
});
