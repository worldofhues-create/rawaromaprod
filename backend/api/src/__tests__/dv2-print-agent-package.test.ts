/**
 * DV-2 (gap-audit rawprod.md, review-full.md CONFIRMED): the print agent had to be run "from a checkout
 * of the repository (it loads ../../web/label-render.js)", with no installer, no update and no version
 * handshake, so every PC next to a printer had to be re-pulled whenever a label template changed, and
 * nobody could see which PCs were behind.
 *
 * Now agent.mjs is the one file a PC needs: it downloads the label renderer from the console it is
 * paired with (the same files the browser prints with), keeps a copy for an offline restart, checks for
 * a new one while it runs, reports its own and the renderer's version in every heartbeat, and installs
 * itself as a service. The devices list shows both versions.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import 'reflect-metadata';
import { ensureSchema, testClient, closeTestClient, principal } from '../../../test-support/db.js';
import { DevicesService } from '../floor-ops/devices.service.js';
// @ts-expect-error plain ESM, no types
import * as agent from '../../../../tools/print-agent/agent.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const web = join(root, 'web');
let devices: DevicesService;
const person = principal({ userId: randomUUID(), permissions: ['platform:print_job:write'] });

/** The console's static files, as nginx serves them; `served` records what was asked for. */
function staticFetch(served: string[], over: Record<string, string | null> = {}) {
  return async (url: string) => {
    const name = new URL(url).pathname.replace(/^\//, '');
    served.push(name);
    const body = name in over ? over[name]! : (existsSync(join(web, name)) ? readFileSync(join(web, name), 'utf8') : null);
    if (body === null) return { ok: false, status: 404, text: async () => 'not found' };
    return { ok: true, status: 200, text: async () => body };
  };
}

before(async () => { await ensureSchema(); devices = new DevicesService(testClient()); });
after(async () => closeTestClient());

test('the renderer comes from the paired console, not a repository checkout, and renders a label', async () => {
  const served: string[] = [];
  const cache = mkdtempSync(join(tmpdir(), 'dv2-'));
  const r = await agent.fetchRenderer({ api: 'https://factory.test' }, { fetchImpl: staticFetch(served), cacheDir: cache });
  assert.deepEqual(served, agent.RENDERER_FILES);
  assert.match(r.version, /^[0-9a-f]{16}$/);
  const out = r.renderer.render(r.renderer.build({ title: 'T', code: 'CTN-1' }, '100x50'), 'zpl');
  assert.match(out.body, /\^XA/);
  // an offline restart uses the copy it kept, with the same version
  const again = agent.loadCachedRenderer(cache);
  assert.equal(again.version, r.version);
  assert.ok(again.renderer.render);
});

test('a changed renderer on the console is a new version; a missing file refuses rather than half-loading', async () => {
  const cache = mkdtempSync(join(tmpdir(), 'dv2-'));
  const a = await agent.fetchRenderer({ api: 'https://factory.test' }, { fetchImpl: staticFetch([]), cacheDir: cache });
  const changed = readFileSync(join(web, 'label-render.js'), 'utf8') + '\n// a new template\n';
  const b = await agent.fetchRenderer({ api: 'https://factory.test' }, { fetchImpl: staticFetch([], { 'label-render.js': changed }), cacheDir: cache });
  assert.notEqual(a.version, b.version);
  await assert.rejects(() => agent.fetchRenderer({ api: 'https://factory.test' }, { fetchImpl: staticFetch([], { 'brand-marks.js': null }), cacheDir: mkdtempSync(join(tmpdir(), 'dv2-')) }), /brand-marks\.js/);
});

test('the heartbeat reports the agent and renderer versions; the devices list shows them', async () => {
  const st = `Pack ${randomUUID().slice(0, 6)}`;
  const r = await devices.create({ kind: 'label_printer', station: st, name: 'Zebra DV2', config: { language: 'zpl' } }, person);
  const paired = await devices.pair(r.pairing.code, { agent: 'rawprod-print-agent' });
  const dev = await devices.authenticate(paired.token);
  assert.deepEqual(agent.heartbeatBody('0123456789abcdef'), { agentVersion: agent.AGENT_VERSION, rendererVersion: '0123456789abcdef' });
  await devices.heartbeat(dev, agent.heartbeatBody('0123456789abcdef'));
  const row = (await devices.list()).find((d) => d.deviceId === dev.deviceId)!;
  assert.equal(row.agentVersion, agent.AGENT_VERSION);
  assert.equal(row.rendererVersion, '0123456789abcdef');
  // junk is not stored, and a heartbeat with no body still counts as one
  await devices.heartbeat(dev, { agentVersion: 'x'.repeat(500), rendererVersion: '<script>' });
  const row2 = (await devices.list()).find((d) => d.deviceId === dev.deviceId)!;
  assert.equal(row2.agentVersion, agent.AGENT_VERSION);
  assert.equal(row2.rendererVersion, '0123456789abcdef');
  await devices.heartbeat(dev);
});

test('install-service writes a service unit that runs the one file; the screen shows versions', () => {
  const unit = agent.systemdUnit('/opt/rawprod/agent.mjs', '/usr/bin/node');
  assert.match(unit, /ExecStart=\/usr\/bin\/node \/opt\/rawprod\/agent\.mjs run/);
  assert.match(unit, /Restart=always/);
  const src = readFileSync(join(root, 'tools/print-agent/agent.mjs'), 'utf8');
  assert.doesNotMatch(src, /Run it from a checkout of the repository/);
  assert.match(readFileSync(join(root, 'web/ws-floor-ops.js'), 'utf8'), /x\.agentVersion/);
  const ctl = readFileSync(join(root, 'backend/api/src/floor-ops/devices.controller.ts'), 'utf8');
  assert.match(ctl, /heartbeat\(@Headers\('x-device-token'\) token: string, @Body\(\) b/);
});
