/**
 * FIX-RP (Test_Cases E250) — a revoked kiosk or floor device is refused on its very next protected
 * action, through the real device-agent routes' controllers and the real DevicesService against
 * Postgres. Nothing behind the guard runs: the stubs below count calls to prove it.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import 'reflect-metadata';
import { UnauthorizedException } from '@nestjs/common';
import { ensureSchema, testClient, closeTestClient, principal } from '../../../test-support/db.js';
import { DevicesService } from '../floor-ops/devices.service.js';
import { DeviceAgentController } from '../floor-ops/devices.controller.js';
import { ScaleController } from '../floor-ops/scale.controller.js';

let svc: DevicesService;
const admin = principal({ userId: randomUUID(), roles: ['admin'], permissions: ['platform:device:write', 'platform:device:read'] });
const station = () => `TC kiosk bay ${randomUUID().slice(0, 6)}`;
let feeds = 0, readings = 0;
const display = { feed: async (s: string) => { feeds++; return { station: s }; } } as never;
const scales = { record: async () => { readings++; return { ok: true }; } } as never;

before(async () => { await ensureSchema(); svc = new DevicesService(testClient()); });
after(async () => closeTestClient());

const refused = (e: unknown) => e instanceof UnauthorizedException && /not recognised or was revoked/.test((e as Error).message);

test('E250: a kiosk revoked from the desk is refused on its next protected action: board, heartbeat and identity; a revoked scale books no weight', async () => {
  const agent = new DeviceAgentController(svc, display);
  const scaleCtl = new ScaleController(scales, svc);
  const kiosk = await svc.create({ kind: 'kiosk', station: station(), name: 'TC Tablet' }, admin);
  const kt = (await svc.pair(kiosk.pairing.code)).token;
  const scale = await svc.create({ kind: 'scale', station: station(), name: 'TC Scale', config: { model: 'test' } }, admin);
  const st = (await svc.pair(scale.pairing.code)).token;

  // Before: every action works.
  await agent.tv(kt);
  await agent.heartbeat(kt);
  assert.equal((await agent.me(kt)).deviceId, kiosk.device.deviceId);
  await scaleCtl.record(st, { mg: 1000, stable: true });
  assert.equal(feeds, 1); assert.equal(readings, 1);

  // DEVICE-REVOKE (0467267): a revoke carries the admin's reason, as the Devices screen sends it; this test
  // predates that rule and revoked with none, so it failed on "reason is required." before reaching E250.
  await svc.revoke(kiosk.device.deviceId, admin, { reason: 'Tablet lost from the packing bay' });
  await svc.revoke(scale.device.deviceId, admin, { reason: 'Scale sent for recalibration' });

  // After: refused at once, with no grace period and no cached session, and nothing behind the guard runs.
  await assert.rejects(() => agent.tv(kt), refused);
  await assert.rejects(() => agent.heartbeat(kt), refused);
  await assert.rejects(() => agent.me(kt), refused);
  await assert.rejects(() => scaleCtl.record(st, { mg: 1000, stable: true }), refused);
  assert.equal(feeds, 1, 'the board was not served');
  assert.equal(readings, 1, 'the weight was not booked');
  const [d] = await testClient()`select status, revoked_at is not null as revoked from platform.device_master where device_id = ${kiosk.device.deviceId}::uuid`;
  assert.equal(d!.status, 'revoked');
  assert.equal(d!.revoked, true);
  // And it cannot come back on its own: no new code for a revoked device.
  await assert.rejects(() => svc.newPairingCode(kiosk.device.deviceId, admin), /revoked/i);
});
