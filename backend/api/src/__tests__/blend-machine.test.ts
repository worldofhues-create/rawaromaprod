/**
 * Machine blending on a real Postgres: a batch is blended IN a machine, and the record says which one.
 *
 *   - blending machines live in the device register (Devices): code, name, largest batch, in use or not;
 *   - with none on file, blending works as it did before (c25d-blend-rack.test.ts, unchanged);
 *   - with one on file, the start reads the machine's label: unknown, out of use, holding another batch and
 *     too small are refused; a typed code needs a reason;
 *   - a machine that last held a different oil asks "Cleaned since <batch>?" and keeps who confirmed;
 *   - the planned minutes come from the `blend.minutes` rule or are "not set"; ending early needs a reason;
 *   - the end is told to RAW OS as station `blend`, only behind its own switch.
 */
import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID as uid } from 'node:crypto';
import { readFileSync } from 'node:fs';
import 'reflect-metadata';
import { BLEND_MINUTES, BRIDGE_SEND_ENV, BLEND_STATION_SEND, blendMinutesProblems } from '@core/backend-kernel';
import { bridge } from '@core/contracts';
import postgres from 'postgres';
import { TEST_DATABASE_URL, ensureSchema, testClient, principal, closeTestClient } from '../../../test-support/db.js';
import { requirement } from '../../../test-support/produce-fixtures.js';
import { parseStationReached } from '../../../test-support/alembic-prom.js';
import { BlendService } from '../floor-ops/blend.service.js';
import { PrintService } from '../floor-ops/print.service.js';
import { DevicesService, DEVICE_KINDS } from '../floor-ops/devices.service.js';
import { PolicyService } from '../policy/policy.service.js';
import { FloorCodeService } from '../floor/floor-code.service.js';
import { FloorQueueService } from '../floor/floor-queue.service.js';
import { ShiftHandoverService } from '../floor/shift-handover.service.js';
import { StationFactSweepService } from '../produce/station-fact-sweep.service.js';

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
afterEach(async () => { await retire(); delete process.env[BRIDGE_SEND_ENV]; });
after(closeTestClient);

const machine = async (o: { code?: string; kg?: number } = {}) => {
  const code = o.code ?? `BM-${tag()}`;
  const r = await devices.create({ kind: 'blending_machine', station: 'Blending', name: `Blender ${code}`, config: { code, maxBatchMg: (o.kg ?? 25) * 1_000_000 } }, admin);
  return { id: r.device.deviceId, code, pairing: r.pairing, device: r.device };
};
async function gram(): Promise<string> {
  await sql()`insert into platform.uom_master (uom_id, uom_code, uom_name, status) values (${uid()}, 'g', 'gram', 'ACTIVE') on conflict do nothing`;
  return (await sql()`select uom_id::text from platform.uom_master where uom_code = 'g'`)[0]!.uom_id as string;
}
/** A batch off the mixer. `formula` groups batches of the same oil; `mg` null = never weighed. */
async function mixed(o: { formula?: string; mg?: number | null; order?: string } = {}) {
  const oil = uid(), batchNo = `B-BM-${tag()}`, order = o.order ?? uid(), g = await gram();
  if (!o.order) await sql()`insert into production.production_order (production_order_id, formula_version_id, order_qty, uom_id, status) values (${order}, ${o.formula ?? null}, 1, ${g}, 'INPROGRESS')`;
  await sql()`insert into production.oil_batch_master (oil_batch_id, batch_number, uom_id, status) values (${oil}, ${batchNo}, ${g}, 'ACTIVE')`;
  const mg = o.mg === undefined ? 10_000_000 : o.mg;
  await sql()`insert into production.floor_job (floor_job_id, job_no, production_order_id, material_pick_list_id, stage, batch_no, oil_batch_id, mixed_dt, input_mg, output_mg, output_by, output_dt)
              values (${uid()}, ${'JB' + tag()}, ${order}, ${uid()}, 'DONE', ${batchNo}, ${oil}, now(), ${mg}, ${mg}, ${mg === null ? null : 'x'}, ${mg === null ? null : sql()`now()`})`;
  return { oil, batchNo, order };
}
const start = (b: { batchNo: string }, m: { code: string } | null, extra: Record<string, unknown> = {}) =>
  blend.start({ code: b.batchNo, source: 'wedge', ...(m ? { machine: m.code, machineSource: 'wedge' } : {}), ...extra }, mixer);

test('Devices records a blending machine: code, largest batch, not paired; a code is used once', async () => {
  const m = await machine({ code: `bm-${tag()}` });
  assert.equal(m.pairing, null, 'a machine is recorded, not paired');
  assert.equal(m.device.config.code, m.code.toUpperCase());
  assert.equal(m.device.config.outOfUse, false);
  assert.equal(m.device.online, true);
  await assert.rejects(() => machine({ code: m.code }), /already .* machine/i);
  await assert.rejects(() => devices.create({ kind: 'blending_machine', station: 'Blending', name: 'x', config: { code: 'BM 1!', maxBatchMg: 1 } }, admin), /letters, numbers and dashes/);
  await assert.rejects(() => devices.create({ kind: 'blending_machine', station: 'Blending', name: 'x', config: { code: `BM-${tag()}` } }, admin), /largest batch/);
  await assert.rejects(() => devices.newPairingCode(m.id, admin), /not paired/);
});

test('no machine on file: blending starts and ends exactly as before', async () => {
  const b = await mixed();
  const q = await blend.station();
  assert.deepEqual(q.machines, []);
  const s = await start(b, null);
  assert.equal(s.machine, null);
  assert.equal(s.plannedMinutes, null);
  assert.equal((await blend.end(b.oil, {}, mixer)).label.labelKind, 'ready_for_qc');
});

test('a machine on file: its label is read; unknown, out of use, busy and too small are refused', async () => {
  const m = await machine({ kg: 20 }), small = await machine({ kg: 5 }), out = await machine();
  await devices.update(out.id, { config: { ...out.device.config, outOfUse: true } });
  const b = await mixed(), other = await mixed();
  await assert.rejects(() => start(b, null), /Scan the label on the blending machine/);
  await assert.rejects(() => start(b, { code: 'BM-NOPE' }), /No blending machine answers to BM-NOPE/);
  await assert.rejects(() => start(b, out), /out of use/);
  await assert.rejects(() => start(b, small), /weighs 10 kg.*takes up to 5 kg/);
  await assert.rejects(() => blend.start({ code: b.batchNo, source: 'wedge', machine: m.code, machineSource: 'typed' }, mixer), /typed machine code needs a reason/);
  await assert.rejects(() => start(b, m, { rpm: 0 }), /speed/i);
  const s = await start(b, { code: m.code.toLowerCase() }, { rpm: 450 });
  assert.equal(s.machine!.code, m.code);
  assert.equal(s.rpm, 450);
  await assert.rejects(() => start(other, m), new RegExp(`${m.code} is holding ${b.batchNo}`));
  await assert.rejects(() => devices.revoke(m.id, admin, { reason: 'sold it' }), new RegExp(b.batchNo));
  const q = (await blend.station());
  assert.equal(q.machines.find((x) => x.code === m.code)!.holding, b.batchNo);
  assert.equal(q.items.find((x) => x.batchNo === b.batchNo)!.blending!.machine!.code, m.code);
  const h = await new ShiftHandoverService(sql(), new FloorQueueService(sql(), policies, new FloorCodeService(sql()))).handover();
  assert.equal(h.blends.find((x: { batchNo: string | null }) => x.batchNo === b.batchNo)!.machine, m.code);
  await blend.end(b.oil, {}, mixer);
  const [row] = await sql()`select machine_id::text, machine_method, rpm from production.floor_blend where oil_batch_id = ${b.oil}`;
  assert.deepEqual([row!.machine_id, row!.machine_method, row!.rpm], [m.id, 'SCAN', 450]);
});

test('two starts at once on one machine: one wins', async () => {
  const m = await machine(), a = await mixed(), b = await mixed();
  const r = await Promise.allSettled([start(a, m), start(b, m)]);
  assert.deepEqual(r.map((x) => x.status).sort(), ['fulfilled', 'rejected']);
});

test('a batch that was never weighed is not blocked: the station is told its weight is not known', async () => {
  const m = await machine({ kg: 1 }), b = await mixed({ mg: null });
  assert.equal((await blend.check(b.batchNo, m.code)).weightKnown, false);
  assert.equal((await start(b, m)).machine!.code, m.code);
});

test('a different oil last: the start asks once "Cleaned since?" and keeps who confirmed; the same oil asks nothing', async () => {
  const m = await machine(), rose = uid();
  const a = await mixed({ formula: rose }), again = await mixed({ formula: rose }), musk = await mixed({ formula: uid() });
  assert.equal((await blend.check(a.batchNo, m.code)).cleanedSince, null, 'nothing was in it before');
  await start(a, m); await blend.end(a.oil, {}, mixer);
  assert.equal((await blend.check(again.batchNo, m.code)).cleanedSince, null, 'the same oil');
  await start(again, m); await blend.end(again.oil, {}, mixer);
  assert.equal((await blend.check(musk.batchNo, m.code)).cleanedSince, again.batchNo);
  await assert.rejects(() => start(musk, m), new RegExp(`Cleaned since ${again.batchNo}\\?`));
  await assert.rejects(() => start(musk, m, { cleaned: false }), /Clean .* before/);
  await start(musk, m, { cleaned: true });
  const [r] = await sql()`select cleaned_after_batch, cleaned_confirmed_by, cleaned_confirmed_at from production.floor_blend where oil_batch_id = ${musk.oil}`;
  assert.deepEqual([r!.cleaned_after_batch, r!.cleaned_confirmed_by], [again.batchNo, mixer.userId]);
  assert.ok(r!.cleaned_confirmed_at);
});

test('blending minutes: not set until a person publishes them; then ending early needs a reason', async () => {
  assert.deepEqual(blendMinutesProblems(null), []);
  assert.deepEqual(blendMinutesProblems(30), []);
  for (const bad of [0, -1, 1.5, '30', 100_000, {}]) assert.equal(blendMinutesProblems(bad).length, 1, String(bad));
  const m = await machine(), b = await mixed(), c = await mixed();
  assert.equal((await blend.check(b.batchNo, m.code)).plannedMinutes, null);
  const publish = (v: unknown) => policies.publish(BLEND_MINUTES, { rules: [], hasDefault: true, defaultValue: v }, 'test', admin);
  await assert.rejects(() => publish(2.5), /whole number of minutes/);
  await assert.rejects(() => policies.override(BLEND_MINUTES, 'batch', b.oil, 5, 'why not', admin), /no single-record/);
  await publish(30);
  try {
    const s = await start(b, m);
    assert.equal(s.plannedMinutes, 30);
    assert.equal(new Date(s.dueAt!).getTime() - new Date(s.startedAt).getTime(), 30 * 60_000);
    await publish(60);
    assert.equal((await blend.station()).items.find((x) => x.batchNo === b.batchNo)!.blending!.plannedMinutes, 30, 'a blend keeps the time it started with');
    await assert.rejects(() => blend.end(b.oil, {}, mixer), /30 of 30 minutes are left|minutes are left.*reason/);
    await assert.rejects(() => blend.end(b.oil, { reason: 'short' }, mixer), /reason/);
    const e = await blend.end(b.oil, { reason: 'clear after ten minutes' }, mixer);
    assert.equal(e.endedEarly, true);
    await start(c, m, { cleaned: true });
    await sql()`update production.floor_blend set started_at = now() - interval '61 minutes' where oil_batch_id = ${c.oil}`;
    assert.equal((await blend.end(c.oil, {}, mixer)).endedEarly, false);
    const [r] = await sql()`select early_reason from production.floor_blend where oil_batch_id = ${b.oil}`;
    assert.equal(r!.early_reason, 'clear after ten minutes');
  } finally { await publish(null); }
});

test('the READY FOR QC label carries the time in India, not the server\'s', async () => {
  // Production's database session is UTC, which put the label 5 h 30 min behind the clock on the wall.
  const utc = postgres(TEST_DATABASE_URL, { max: 1, prepare: false, connection: { TimeZone: 'UTC' } });
  const b = await mixed();
  await start(b, null);
  const e = await new BlendService(utc, new PrintService(utc, new DevicesService(utc))).end(b.oil, {}, mixer);
  await utc.end();
  assert.match(e.endedAt, /\+00$/);
  const at = new Date(new Date(e.endedAt).getTime() + 330 * 60_000).toISOString().slice(0, 16).replace('T', ' ');
  assert.deepEqual(e.label.template.src?.lines?.find(([k]) => k === 'Blended'), ['Blended', at]);
});

test('RAW OS is told the blend ended only when its own switch is on, not by `all` or the station type alone', async () => {
  const r = await requirement({ sku: `BL-${tag()}` });
  const b = await mixed();
  await sql()`update bridge.production_requirement set production_order_id = ${b.order} where alembic_requirement_id = ${r.id}`;
  await start(b, null); const e = await blend.end(b.oil, {}, mixer);
  const sweep = new StationFactSweepService(sql());
  const told = async () => (await sql()<{ p: string }[]>`select payload::text as p from bridge.outbox where type = 'production.station.reached' and aggregate_id = md5(${r.id}::text || ':blend')::uuid`).map((x) => JSON.parse(x.p) as Record<string, unknown>);
  for (const off of ['', 'all', 'production.station.reached', BLEND_STATION_SEND]) { process.env[BRIDGE_SEND_ENV] = off; await sweep.sweep(); assert.deepEqual(await told(), [], `off: ${off || 'unset'}`); }
  process.env[BRIDGE_SEND_ENV] = `production.station.reached,${BLEND_STATION_SEND}`;
  await sweep.sweep(); await sweep.sweep();
  const sent = await told();
  assert.equal(sent.length, 1, 'once');
  const wire = { station: sent[0]!.station, at: sent[0]!.at };
  assert.deepEqual(wire, { station: 'blend', at: new Date(e.endedAt).toISOString() });
  assert.deepEqual(bridge.checkStationReachedWire(wire as never), []);
  assert.ok(parseStationReached(wire).ok);
  assert.ok(!JSON.stringify(sent[0]).includes(b.batchNo));
});

test('the migration adds, its rollback removes, and both can be run again', async () => {
  const at = (p: string) => readFileSync(new URL(`../../../../scripts/migrations/${p}`, import.meta.url), 'utf8');
  const up = at('2026-12-27-blend-machine.sql'), down = at('rollback/2026-12-27-blend-machine.down.sql');
  assert.deepEqual([...up.matchAll(/kind in \(([^)]*)\)/g)][0]![1]!.split(',').map((x) => x.trim().replace(/'/g, '')).sort(), [...DEVICE_KINDS].sort());
  const cols = async (q: ReturnType<typeof sql>) => (await q`select count(*)::int as n from information_schema.columns where table_schema = 'production' and table_name = 'floor_blend' and column_name in ('machine_id', 'rpm', 'planned_minutes', 'early_reason')`)[0]!.n;
  await assert.rejects(sql().begin(async (tx) => {
    const q = tx as unknown as ReturnType<typeof sql>;
    await tx`create table if not exists public.schema_migrations (id text primary key, applied_at timestamptz default now())`;
    await tx.unsafe(up); assert.equal(await cols(q), 4);
    await tx.unsafe(down); assert.equal(await cols(q), 0);
    await tx.unsafe(up); await tx.unsafe(up); assert.equal(await cols(q), 4);
    throw new Error('undo');
  }), /undo/);
});
