/**
 * KIOSK: the floor kiosk (web/kiosk.js, web/ws-floor.js) and the blending time it asks for.
 *
 *   - words: every sentence exists in English and Hindi, is short, and never carries a dash, a speed
 *     figure or an internal name;
 *   - the colour button: readable ink on every ground, a border on a pale one, and "No colour" when
 *     none is on file (never a made-up colour);
 *   - "How much time?": what the worker asks for is the planned time, with or without a machine; the
 *     machine's own minutes (Devices) are offered before the rule's and before 15; ending before the
 *     time still asks why;
 *   - the slow-down: 3 steps of 1 minute until a person publishes `blend.slowdown` on the Rules screen.
 */
import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID as uid } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import 'reflect-metadata';
import {
  BLEND_MINUTES, BLEND_SLOWDOWN, DEFAULT_BLEND_MINUTES, DEFAULT_BLEND_SLOWDOWN,
  askedBlendMinutes, blendSlowdownProblems, resolveBlendSlowdown,
} from '@core/backend-kernel';
import { ensureSchema, testClient, principal, closeTestClient } from '../../../test-support/db.js';
import { BlendService } from '../floor-ops/blend.service.js';
import { PrintService } from '../floor-ops/print.service.js';
import { DevicesService } from '../floor-ops/devices.service.js';
import { PolicyService } from '../policy/policy.service.js';

const web = (f: string) => readFileSync(new URL(`../../../../web/${f}`, import.meta.url), 'utf8');
const sb: Record<string, unknown> = {};
runInNewContext(web('kiosk.js'), sb);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const K = sb.RaKiosk as any;

test('words: every sentence is in English and Hindi, short, with no dash, speed figure or internal name', () => {
  const en = K.WORDS.en as Record<string, string>, hi = K.WORDS.hi as Record<string, string>;
  assert.deepEqual(Object.keys(hi).sort(), Object.keys(en).sort(), 'the same keys in both languages');
  for (const [lang, words] of [['en', en], ['hi', hi]] as const) {
    for (const [k, v] of Object.entries(words)) {
      assert.ok(v.trim().length > 0, `${lang}.${k} is empty`);
      assert.doesNotMatch(v, /[—–]/, `${lang}.${k} has a dash`);
      assert.doesNotMatch(v, /\brpm\b|\bAlembic\b|\bRAC\b|\bRawProd\b/i, `${lang}.${k}`);
    }
  }
  // The step sentences (not the help text, which is the long form behind the Help button).
  for (const [k, v] of Object.entries(en)) {
    if (/^(h[A-Z]|src|askSign|noScale|typeNumber)/.test(k)) continue; // help text and what the screen says back
    assert.ok(v.split(/\s+/).length <= 8, `en.${k} is longer than a step sentence: "${v}"`);
  }
  assert.equal(K.t('of', { a: 2, b: 6 }), '2 of 6');
  assert.equal(K.setLang('hi'), 'hi');
  assert.notEqual(K.t('back'), 'Back');
  assert.equal(K.setLang('xx'), 'en', 'an unknown language is English');
});

test('the colour button: readable ink on every ground, a border on a pale one', () => {
  for (const hex of ['#FFFFFF', '#000000', '#FFEB3B', '#E53935', '#1E88E5', '#43A047', '#8E24AA', '#FB8C00', '#795548', '#9E9E9E', '#F8BBD0', '#0D47A1', '#777']) {
    const c = K.inkOn(hex);
    // Large bold text needs 3:1 (WCAG 1.4.3). The better of the two inks never falls under 4.4:1: a mid grey is the
    // worst ground there is, and no ink does better on it.
    assert.ok(c.contrast >= 4.4, `${hex} with ${c.ink} is ${c.contrast.toFixed(2)}:1`);
  }
  assert.equal(K.inkOn('#FFFFFF').pale, true);
  assert.equal(K.inkOn('#FFFDE7').pale, true);
  assert.equal(K.inkOn('#E53935').pale, false);
  assert.equal(K.inkOn('red'), null, 'a colour that is not a hex code is no colour');
  assert.equal(K.inkOn(''), null);

  const yellow = K.colourBtn({ colourName: 'Yellow', colourHex: '#FFEB3B', initial: 'Y', floorCode: 'Y-014' }, 'A-01-03') as string;
  assert.match(yellow, /background:#FFEB3B;color:#0B0B0D/);
  for (const part of ['Yellow', 'Y-014', 'A-01-03', 'Rack']) assert.ok(yellow.includes(part), part);
  assert.match(K.colourBtn({ colourName: 'White', colourHex: '#FFFFFF', floorCode: 'W-001' }, 'A-01') as string, /class="kx-col pale"/);
});

test('no colour on file: a plain "No colour" button, never a made-up colour; no rack on file is said in words', () => {
  for (const line of [{ floorCode: 'X-001' }, { colourName: 'Teal', colourHex: null, floorCode: 'X-001' }, { colourName: '', colourHex: '#00897B', floorCode: 'X-001' }, { colourName: 'Teal', colourHex: 'teal', floorCode: 'X-001' }]) {
    const b = K.colourBtn(line, null) as string;
    assert.match(b, /class="kx-col none"/);
    assert.doesNotMatch(b, /background:/);
    assert.ok(b.includes('No colour') && b.includes('X-001') && b.includes('No rack on file'));
    assert.doesNotMatch(b, /[—–]/);
  }
  assert.ok(!(K.colourBtn({ colourName: '<b>', colourHex: '#FFF', floorCode: '"x' }, '<i>') as string).includes('<i>'), 'what the server sent is escaped');
});

test('the kiosk is in the shell and the offline copy; the 3D works is fetched late and never precached', () => {
  const html = web('index.html'), sw = web('sw.js'), k = web('kiosk.js');
  assert.ok(html.includes('<script src="/kiosk.js"></script>') && html.includes('href="/kiosk.css"'));
  assert.ok(html.indexOf('/kiosk.js') < html.indexOf('/ws-floor.js'), 'kiosk.js loads before the floor screens that use it');
  assert.ok(!html.includes('dollhouse'), 'the 3D file is not in the shell');
  const precache = sw.slice(sw.indexOf('['), sw.indexOf(']', sw.indexOf("'/kiosk.css'")));
  assert.ok(precache.includes("'/kiosk.js'") && precache.includes("'/kiosk.css'"));
  assert.ok(!precache.includes('dollhouse'), 'the 3D file is not precached');
  assert.ok(k.includes("loadScript('/dollhouse/lab.min.js')"));
  for (const f of ['kiosk.js', 'kiosk.css']) assert.doesNotMatch(web(f), /<select[\s>]/, `${f} has a browser dropdown`);
  // the blend screen never prints or asks for a speed figure
  for (const f of ['ws-floor.js', 'kiosk.js']) {
    const code = web(f).split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
    assert.doesNotMatch(code, /(^|[^-\w])rpm\b(?!-)/im, `${f} names a speed figure`); // fl-rpm-* ids are "reprint MIXED"
  }
});

test('minutes a person may ask for, and the slow-down rule', () => {
  assert.equal(DEFAULT_BLEND_MINUTES, 15);
  assert.equal(askedBlendMinutes(15), 15);
  assert.equal(askedBlendMinutes('20'), 20);
  for (const bad of [0, -5, 1.5, '1.5', 'abc', '', null, undefined, {}, 100_000]) assert.equal(askedBlendMinutes(bad), null, String(bad));
  assert.deepEqual(DEFAULT_BLEND_SLOWDOWN, { steps: 3, minutesEach: 1 });
  assert.deepEqual(blendSlowdownProblems({ steps: 0, minutes_each: 1 }), [], 'no slow-down is a valid rule');
  for (const bad of [null, 3, { steps: 3 }, { steps: 11, minutes_each: 1 }, { steps: 3, minutes_each: 0 }, { steps: 1.5, minutes_each: 1 }, { steps: '3', minutes_each: 1 }]) {
    assert.equal(blendSlowdownProblems(bad).length, 1, JSON.stringify(bad));
  }
  assert.deepEqual(resolveBlendSlowdown(null, { machine: null }), DEFAULT_BLEND_SLOWDOWN);
  assert.deepEqual(resolveBlendSlowdown({ body: { rules: [], hasDefault: true, defaultValue: { steps: 2, minutes_each: 2 } } }, { machine: null }), { steps: 2, minutesEach: 2 });
  assert.deepEqual(resolveBlendSlowdown({ body: { rules: [], hasDefault: true, defaultValue: 'fast' } }, { machine: null }), DEFAULT_BLEND_SLOWDOWN, 'an unusable value never stops the floor');
});

/* ── the server keeps what was asked ───────────────────────────────────────────────────────── */
const sql = () => testClient();
const tag = () => uid().slice(0, 6).toUpperCase();
const admin = principal({ roles: ['admin'], userId: uid() });
const mixer = principal({ roles: ['mixer'], userId: uid(), permissions: [] });
let blend: BlendService, devices: DevicesService, policies: PolicyService;
const retire = () => sql()`update platform.device_master set status = 'revoked' where kind = 'blending_machine' and status <> 'revoked'`;
before(async () => {
  await ensureSchema();
  devices = new DevicesService(sql());
  policies = new PolicyService(sql());
  blend = new BlendService(sql(), new PrintService(sql(), devices));
  await retire();
});
afterEach(retire);
after(closeTestClient);

async function mixed() {
  const oil = uid(), batchNo = `B-KX-${tag()}`, order = uid();
  await sql()`insert into platform.uom_master (uom_id, uom_code, uom_name, status) values (${uid()}, 'g', 'gram', 'ACTIVE') on conflict do nothing`;
  const g = (await sql()`select uom_id::text from platform.uom_master where uom_code = 'g'`)[0]!.uom_id as string;
  await sql()`insert into production.production_order (production_order_id, formula_version_id, order_qty, uom_id, status) values (${order}, ${null}, 1, ${g}, 'INPROGRESS')`;
  await sql()`insert into production.oil_batch_master (oil_batch_id, batch_number, uom_id, status) values (${oil}, ${batchNo}, ${g}, 'ACTIVE')`;
  await sql()`insert into production.floor_job (floor_job_id, job_no, production_order_id, material_pick_list_id, stage, batch_no, oil_batch_id, mixed_dt, input_mg, output_mg, output_by, output_dt)
              values (${uid()}, ${'JK' + tag()}, ${order}, ${uid()}, 'DONE', ${batchNo}, ${oil}, now(), 10000000, 10000000, 'x', now())`;
  return { oil, batchNo };
}
const machine = async (minutes?: unknown) => {
  const code = `BM-${tag()}`;
  await devices.create({ kind: 'blending_machine', station: 'Blending', name: `Blender ${code}`, config: { code, maxBatchMg: 25_000_000, ...(minutes === undefined ? {} : { minutes }) } }, admin);
  return { code };
};

test('no machine on file: the minutes asked for are the planned time, and ending before them asks why', async () => {
  const q = await blend.station();
  assert.equal(q.defaultMinutes, 15, 'with no rule the screen offers 15');
  assert.deepEqual(q.slowdown, { steps: 3, minutesEach: 1 });
  const b = await mixed();
  const s = await blend.start({ code: b.batchNo, source: 'wedge', minutes: 20 }, mixer);
  assert.equal(s.plannedMinutes, 20);
  assert.equal(new Date(s.dueAt!).getTime() - new Date(s.startedAt).getTime(), 20 * 60_000);
  const [row] = await sql()`select planned_minutes, planned_rule_version from production.floor_blend where oil_batch_id = ${b.oil}`;
  assert.equal(row!.planned_minutes, 20);
  assert.equal(row!.planned_rule_version, null, 'a time the worker chose is not the rule\'s');
  await assert.rejects(() => blend.end(b.oil, {}, mixer), /minutes are left|reason/);
  assert.equal((await blend.end(b.oil, { reason: 'the oil was clear already' }, mixer)).endedEarly, true);

  const c = await mixed();
  for (const bad of [0, -1, 2.5, 'soon', 100_000]) await assert.rejects(() => blend.start({ code: c.batchNo, source: 'wedge', minutes: bad as number }, mixer), /minutes/i, String(bad));
  const none = await blend.start({ code: c.batchNo, source: 'wedge' }, mixer);
  assert.equal(none.plannedMinutes, null, 'a start that names no time is as it was');
});

test('a machine with its own minutes on Devices offers them before the rule and before 15', async () => {
  await assert.rejects(() => machine(0), /minutes/i);
  await assert.rejects(() => machine(1.5), /minutes/i);
  const own = await machine(25), plain = await machine(), b = await mixed();
  assert.equal((await blend.check(b.batchNo, own.code)).defaultMinutes, 25);
  assert.equal((await blend.check(b.batchNo, plain.code)).defaultMinutes, 15);
  const st = await blend.station();
  assert.equal(st.machines.find((m) => m.code === own.code)!.minutes, 25);
  assert.equal(st.machines.find((m) => m.code === plain.code)!.minutes ?? null, null);

  const publish = (v: unknown) => policies.publish(BLEND_MINUTES, { rules: [], hasDefault: true, defaultValue: v }, 'test', admin);
  await publish(30);
  try {
    assert.equal((await blend.check(b.batchNo, plain.code)).defaultMinutes, 30, 'the rule before 15');
    assert.equal((await blend.check(b.batchNo, own.code)).defaultMinutes, 25, 'the machine before the rule');
    const s = await blend.start({ code: b.batchNo, source: 'wedge', machine: own.code, machineSource: 'wedge', minutes: 25 }, mixer);
    assert.equal(s.plannedMinutes, 25);
  } finally { await publish(null); }
});

test('the slow-down is a rule a person publishes; a bad one is refused and it takes no single-record override', async () => {
  const publish = (v: unknown) => policies.publish(BLEND_SLOWDOWN, { rules: [], hasDefault: true, defaultValue: v }, 'test', admin);
  await assert.rejects(() => publish({ steps: 99, minutes_each: 1 }), /slow-down/);
  await assert.rejects(() => publish(3), /slow-down/);
  await assert.rejects(() => policies.override(BLEND_SLOWDOWN, 'batch', uid(), { steps: 1, minutes_each: 1 }, 'why not', admin), /no single-record/);
  await publish({ steps: 2, minutes_each: 2 });
  try {
    assert.deepEqual((await blend.station()).slowdown, { steps: 2, minutesEach: 2 });
  } finally { await publish({ steps: 3, minutes_each: 1 }); }
  assert.deepEqual((await blend.station()).slowdown, { steps: 3, minutesEach: 1 });
});
