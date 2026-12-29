/**
 * FLOOR-FAULTS-1: the raw-lot label read the shop's alias (masterdata.rm_alias) and not the floor code, so a
 * drum of YELLOW-0001 went on the rack as "Code —" with no colour, while the kiosk sent the picker to look for
 * a yellow drum. Every label prints the floor code, the colour NAME and its letter ("Floor colours" says so);
 * a material with no floor code says "no floor code yet", never the alias and never an invented code.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import 'reflect-metadata';
import { ensureSchema, testClient, principal, closeTestClient } from '../../../test-support/db.js';
import { LotTraceService } from '../prodfloor/lot-trace.service.js';
import { FloorCodeService } from '../floor/floor-code.service.js';
import { PrintService } from '../floor-ops/print.service.js';
import { DevicesService } from '../floor-ops/devices.service.js';

before(ensureSchema);
after(closeTestClient);

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const letters = () => [...randomUUID().replace(/[^a-f]/g, '')].slice(0, 6).join('') + 'q';

async function drum(coded: boolean) {
  const s = testClient();
  const [u] = await s`select uom_id::text as id from platform.uom_master where uom_code = 'KG' limit 1`;
  const kg = u?.id ?? String((await s`insert into platform.uom_master (uom_code, uom_name, status) values ('KG', 'Kilogram', 'ACTIVE') returning uom_id::text as id`)[0]!.id);
  const mat = randomUUID(), rm = randomUUID(), bin = randomUUID(), binCode = 'B-' + bin.slice(0, 6).toUpperCase();
  await s`insert into masterdata.material (material_id, material_code, material_name, status) values (${mat}, ${'M-' + mat.slice(0, 8)}, 'Secret aldehyde', 'ACTIVE')`;
  // The shop's own alias for the material, on file whether or not the floor has filed it.
  await s`insert into masterdata.rm_alias (rm_alias_id, material_id, alias_name, alias_type, status) values (${randomUUID()}, ${mat}, ${'RM-' + mat.slice(0, 6).toUpperCase()}, 'FLOOR', 'ACTIVE')`;
  const codes = new FloorCodeService(s);
  let floor: { code: string; colourName: string; initial: string } | null = null;
  if (coded) {
    const colour = 'Teal' + letters(), family = 'fam_' + mat.slice(0, 8);
    await codes.setFamily({ familyCode: family, familyName: 'Family ' + family, colourName: colour, colourHex: '#00897B' }, principal());
    floor = await codes.assignCode(mat, family, principal());
  }
  await s`insert into inventory.rm_batch_master (rm_batch_id, batch_number, material_id, received_qty, uom_id, status, expiry_date) values (${rm}, ${'RMB-' + rm.slice(0, 8)}, ${mat}, 5, ${kg}, 'ACTIVE', '2099-01-01')`;
  await s`insert into quality.qc_inspections (qc_inspection_id, rm_batch_id, overall_result) values (${randomUUID()}, ${rm}, 'ACCEPT')`;
  await s`insert into inventory.inventory_batch (inventory_batch_id, rm_batch_id, material_id, quantity_on_hand, status) values (${randomUUID()}, ${rm}, ${mat}, 5, 'ACTIVE')`;
  await s`insert into location.storage_location_master (storage_location_id, storage_location_code, status) values (${bin}, ${binCode}, 'ACTIVE')`;
  const lots = new LotTraceService(s, codes, new PrintService(s, new DevicesService(s)));
  const label = await lots.putawayLabel(rm, { storageLocationId: binCode, station: `FF-${rm.slice(0, 4)}` }, principal());
  const [j] = await s`select template from platform.print_job where print_job_id = ${label.printJobId}::uuid`;
  const tpl = (typeof j!.template === 'string' ? JSON.parse(j!.template) : j!.template) as { elements: { t: string; s?: string }[] };
  return { floor, label, texts: tpl.elements.filter((e) => e.t === 'text').map((e) => String(e.s)) };
}

/** web/ws-floorb.js printLabel(p) as the browser runs it: what it writes into the label window. */
function windowLabel(p: Record<string, unknown>): string {
  const src = readFileSync(join(root, 'web/ws-floorb.js'), 'utf8');
  const from = src.indexOf('function printLabel(p) {'), to = src.indexOf('window.RA.registerViews', from);
  let html = '';
  const esc = (v: unknown) => String(v ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
  const w = { document: { write: (h: string) => { html += h; }, close() {} }, focus() {}, print() {} };
  vm.runInNewContext(`${src.slice(from, to)}; printLabel(p);`, { p, esc, toast() {}, scanCodes: () => '[codes]', setTimeout() {}, window: { open: () => w, RaLabel: { brandHtml: () => '' } } });
  return html.replace(/<style>.*?<\/style>/s, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
}

test('a coded material: both prints carry the floor code, the colour name and its letter', async () => {
  const { floor, label, texts } = await drum(true);
  assert.equal(label.floorCode, floor!.code);
  assert.equal(label.colourName, floor!.colourName);
  assert.equal(label.initial, floor!.initial);
  assert.ok(texts.includes(floor!.code), texts.join(' | '));
  assert.ok(texts.some((t) => t === `Colour: ${floor!.colourName} (${floor!.initial})`), texts.join(' | '));
  assert.ok(!texts.some((t) => /RM-[0-9A-F]{6}\b/.test(t)), 'the shop alias is not the floor code');
  const html = windowLabel(label as Record<string, unknown>);
  assert.ok(html.includes(`Code ${floor!.code}`) && html.includes(`${floor!.colourName} (${floor!.initial})`), html);
});

test('a material nobody filed: the label says so, and never prints the alias as a code', async () => {
  const { label, texts } = await drum(false);
  assert.equal(label.floorCode, null);
  assert.ok(texts.includes('no floor code yet'), texts.join(' | '));
  assert.ok(!texts.some((t) => /^Colour:/.test(t)), texts.join(' | '));
  const html = windowLabel(label as Record<string, unknown>);
  assert.match(html, /Code no floor code yet/);
  assert.ok(!/Code —|RM-[0-9A-F]{6}\b/.test(html), html);
});
