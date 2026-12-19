/**
 * FA-9: a scale that reads 3 g heavy after a knock was trusted, because nothing recorded its
 * calibration or a daily check-weight. Now a scale with a calibration on file is refused as a
 * "scale" source when the calibration is past due, or when no check-weight has passed today (India
 * day), and the refusal says why. A scale with no calibration on file is not stopped (opt-in), so a
 * deploy does not halt the floor before the calibrations are entered.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import 'reflect-metadata';
import { ensureSchema, testClient, closeTestClient, principal } from '../../../test-support/db.js';
import { DevicesService } from '../floor-ops/devices.service.js';
import { ScaleService } from '../floor-ops/scale.service.js';
import { recordCalibration, recordCheckWeight, scaleUnfitReason, listCalibrations } from '../floor-ops/scale-calibration.js';

let now = new Date('2026-12-19T05:00:00Z'); // 10:30 in India
const clock = () => now;
let devices: DevicesService;
let scales: ScaleService;
const admin = principal({ userId: randomUUID(), permissions: ['platform:device:write'] });

before(async () => {
  await ensureSchema();
  devices = new DevicesService(testClient(), clock);
  scales = new ScaleService(testClient(), clock);
});
after(async () => closeTestClient());

async function scaleAt(station: string) {
  const r = await devices.create({ kind: 'scale', station, name: 'Floor scale', config: { category: 'lab' } }, admin);
  return devices.authenticate((await devices.pair(r.pairing.code)).token);
}

test('a scale with no calibration on file is not stopped (opt-in)', async () => {
  const st = `FA9 ${randomUUID().slice(0, 6)}`;
  const s = await scaleAt(st);
  assert.equal(await scaleUnfitReason(testClient(), s.deviceId, now), null);
  const rd = await scales.record(s, { raw: 'S S 10.00 g' });
  const w = await scales.resolveWeight({ mg: 10000, weightSource: 'scale', scaleReadingId: rd.scaleReadingId }, st);
  assert.equal(w.weightSource, 'scale');
});

test('calibrated, but no check-weight today: refused and says why; a passing check-weight clears it', async () => {
  const st = `FA9 ${randomUUID().slice(0, 6)}`;
  const s = await scaleAt(st);
  await recordCalibration(testClient(), s.deviceId, { dueDate: '2027-06-30', certificateRef: 'CAL-1234' }, admin, now);
  const rd = await scales.record(s, { raw: 'S S 10.00 g' });
  await assert.rejects(() => scales.resolveWeight({ mg: 10000, weightSource: 'scale', scaleReadingId: rd.scaleReadingId }, st), /check-weight/i);
  // Off by more than one division (lab: 10 mg): a failed check, still refused.
  const bad = await recordCheckWeight(testClient(), s.deviceId, { checkWeightMg: 100000, readMg: 103000 }, admin, now);
  assert.equal(bad.passed, false);
  assert.match((await scaleUnfitReason(testClient(), s.deviceId, now))!, /failed/i);
  now = new Date('2026-12-19T05:05:00Z'); // re-checked five minutes later: the latest check today counts
  const good = await recordCheckWeight(testClient(), s.deviceId, { checkWeightMg: 100000, readMg: 100010 }, admin, now);
  assert.equal(good.passed, true);
  const rd2 = await scales.record(s, { raw: 'S S 10.00 g' });
  const w = await scales.resolveWeight({ mg: 10000, weightSource: 'scale', scaleReadingId: rd2.scaleReadingId }, st);
  assert.equal(w.weightSource, 'scale');
  // The next India day needs a fresh check-weight (00:30 IST on the 20th).
  now = new Date('2026-12-19T19:00:00Z');
  try {
    assert.match((await scaleUnfitReason(testClient(), s.deviceId, now))!, /check-weight/i);
  } finally {
    now = new Date('2026-12-19T05:00:00Z');
  }
  const list = await listCalibrations(testClient(), s.deviceId);
  assert.equal(list.items.length, 3);
});

test('an overdue calibration is refused with its due date, even after a passing check-weight', async () => {
  const st = `FA9 ${randomUUID().slice(0, 6)}`;
  const s = await scaleAt(st);
  await recordCalibration(testClient(), s.deviceId, { dueDate: '2026-12-18', certificateRef: 'CAL-OLD' }, admin, now);
  await recordCheckWeight(testClient(), s.deviceId, { checkWeightMg: 100000, readMg: 100000 }, admin, now);
  assert.match((await scaleUnfitReason(testClient(), s.deviceId, now))!, /calibration was due on 2026-12-18/i);
});

test('inputs are checked: due date, certificate, whole milligrams', async () => {
  const st = `FA9 ${randomUUID().slice(0, 6)}`;
  const s = await scaleAt(st);
  await assert.rejects(() => recordCalibration(testClient(), s.deviceId, { dueDate: 'soon', certificateRef: 'X' }, admin, now), /calibration is due/i);
  await assert.rejects(() => recordCalibration(testClient(), s.deviceId, { dueDate: '2027-01-01', certificateRef: ' ' }, admin, now), /certificate/i);
  await assert.rejects(() => recordCheckWeight(testClient(), s.deviceId, { checkWeightMg: 1.5, readMg: 2 }, admin, now), /milligrams/i);
  await assert.rejects(() => recordCalibration(testClient(), randomUUID(), { dueDate: '2027-01-01', certificateRef: 'X' }, admin, now), /scale/i);
});
