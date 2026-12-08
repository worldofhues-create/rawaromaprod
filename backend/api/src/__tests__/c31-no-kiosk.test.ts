/**
 * C31 (d) — every station screen works from a normal signed-in browser, with no paired kiosk.
 *
 * A kiosk is a convenience (a tablet that opens on one screen, its station's printer and scale), never
 * a requirement: when the tablet dies, the same person signs in on any browser and carries on.
 *   1. The server: every route a station screen calls is authorised by the person's session (a
 *      permission, or open to any signed-in person) and never by a device token. The only routes that
 *      take a device token are the device feeds themselves (a printer pulling jobs, a scale or a probe
 *      posting a reading, a TV asking for its board), which a person's browser never calls.
 *   2. The browser: every place a station screen reads the kiosk pairing (`ra.kiosk`) falls back to a
 *      station name when there is none, and the kiosk helper answers null on an unpaired browser.
 * The station flows themselves run with no device in c25d-blend-rack.test.ts, c31-labels-owed.test.ts
 * and the floor tests: a principal and no device anywhere.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { Reflector } from '@nestjs/core';
import { PATH_METADATA } from '@nestjs/common/constants.js';
import { META_ANY_AUTHENTICATED, META_PERMISSIONS, META_PUBLIC } from '../../../backend-kernel/src/decorators/metadata.keys.js';
import { FloorController } from '../floor/floor.controller.js';
import { StationQueueController } from '../floor/station-queue.controller.js';
import { BlendController } from '../floor-ops/blend.controller.js';
import { LabelsOwedController } from '../floor-ops/labels-owed.controller.js';
import { PackingController } from '../floor-ops/packing.controller.js';
import { LogisticsController } from '../floor-ops/logistics.controller.js';
import { MacerationController } from '../floor-ops/maceration.controller.js';
import { ScaleController } from '../floor-ops/scale.controller.js';
import { TemperatureController } from '../floor-ops/temperature.controller.js';
import { PrintController } from '../floor-ops/print.controller.js';
import { ProdfloorController } from '../prodfloor/prodfloor.controller.js';
import { FactoryReturnsController } from '../floor-ops/factory-returns.controller.js';

const reflector = new Reflector();
const read = (p: string) => readFileSync(new URL('../../../../' + p, import.meta.url), 'utf8');

/** The device feeds: a device calls these with its token; no station screen does. */
const DEVICE_FEEDS = new Set(['ScaleController.record']);

const STATION_CONTROLLERS: Record<string, Function> = {
  FloorController, StationQueueController, BlendController, LabelsOwedController, PackingController, LogisticsController,
  MacerationController, ScaleController, TemperatureController, PrintController, ProdfloorController, FactoryReturnsController,
};

test('every station route is authorised by the signed-in person, never by a paired device', () => {
  let routes = 0;
  for (const [name, ctrl] of Object.entries(STATION_CONTROLLERS)) {
    const proto = ctrl.prototype as Record<string, unknown>;
    for (const m of Object.getOwnPropertyNames(proto)) {
      const fn = proto[m];
      if (m === 'constructor' || typeof fn !== 'function') continue;
      if (reflector.get(PATH_METADATA, fn) === undefined) continue; // not a route
      const id = `${name}.${m}`;
      if (DEVICE_FEEDS.has(id)) continue;
      routes++;
      assert.notEqual(reflector.getAllAndOverride(META_PUBLIC, [fn, ctrl]), true, `${id} is a station route and must not be public (device-token) only`);
      const perms = reflector.getAllAndOverride<string[]>(META_PERMISSIONS, [fn, ctrl]);
      const anyAuth = reflector.getAllAndOverride<string>(META_ANY_AUTHENTICATED, [fn, ctrl]);
      assert.ok((perms && perms.length) || anyAuth, `${id}: authorised by the person's session`);
    }
  }
  assert.ok(routes > 40, `the station routes were found (${routes})`);
  // and the controllers that serve the screens never read a device token
  for (const f of ['backend/api/src/floor/floor.controller.ts', 'backend/api/src/floor/station-queue.controller.ts', 'backend/api/src/floor-ops/blend.controller.ts',
    'backend/api/src/floor-ops/labels-owed.controller.ts', 'backend/api/src/floor-ops/packing.controller.ts', 'backend/api/src/floor-ops/logistics.controller.ts',
    'backend/api/src/floor-ops/maceration.controller.ts', 'backend/api/src/prodfloor/prodfloor.controller.ts', 'backend/api/src/floor-ops/factory-returns.controller.ts']) {
    assert.doesNotMatch(read(f), /x-device-token/, `${f} reads no device token`);
  }
});

test('the browser: every read of the kiosk pairing falls back to a station name, and an unpaired browser has no kiosk', () => {
  for (const f of ['web/ws-floor.js', 'web/ws-floor-ops.js', 'web/ws-floorb.js']) {
    const src = read(f);
    const reads = [...src.matchAll(/localStorage\.getItem\('ra\.kiosk'\)/g)];
    for (const r of reads) {
      const after = src.slice(r.index!, r.index! + 700);
      assert.match(after, /\(k(q)? && k(q)?\.station\) \|\| '|k && k\.station \?|k && k\.station && k\.screen \? k : null/, `${f}: a kiosk read at ${r.index} falls back when there is no pairing`);
    }
  }
  // the helper every ws-floor-ops screen uses, run on an empty browser
  const ops = read('web/ws-floor-ops.js');
  const kioskSrc = /function kiosk\(\) \{[^\n]*\}/.exec(ops)![0];
  const stationSrc = /function station\(kind, dflt\) \{[\s\S]*?\n  \}/.exec(ops)![0];
  const box: Record<string, unknown> = { localStorage: { getItem: () => null } };
  runInNewContext(`${kioskSrc}\nfunction stationKey(k){return 'ra.floor.station.'+k}\n${stationSrc}\nout = { k: kiosk(), s: station('packing', 'Packing 1') };`, box);
  assert.deepEqual(JSON.parse(JSON.stringify(box.out)), { k: null, s: 'Packing 1' }, 'no pairing: no kiosk, and the station screen names its default station');
  // the label fallback: with no printer and no print rights the label still prints in the browser
  const floor = read('web/ws-floor.js');
  assert.match(floor, /if \(!job\) printLabel\(Object\.assign\(\{\}, l, \{ _browser: true \}\)\)/, 'a refused print job falls back to the browser label');
});
