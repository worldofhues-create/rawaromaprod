/**
 * FA-15b — the end-of-shift handover, on a real Postgres, from what RawProd already holds.
 *
 * Before this the next shift learnt what was open by walking the floor: a batch half mixed, a reading
 * held over the pick waiting for a supervisor, a stopped line, a mixer gone home, a label that never
 * printed and a problem raised at a station all lived on different screens or nowhere. The handover
 * (GET /v1/floor/handover, Floor > Shift handover) puts them on one page:
 *
 *   running   work started at its current stage (lines picked, lines verified, mix steps done), and
 *             blends on the rack not yet ended, with who is on it and how far it is
 *   held      what cannot move until a person acts: a stopped line, a reading held over the pick, no
 *             station can take it, its mixer is away today (RAW OS attendance), or the queue rule holds
 *             it; and stations out of service, with their reason
 *   waiting   open jobs not started at their stage, in the floor queue's order, with what they wait on
 *   labels    labels owed (the C31 list)
 *   notes     problems raised at a station and not yet resolved, with the note as written
 *
 * Job numbers, station codes, people and reasons only: never a material name, share or weight.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { ensureSchema, testClient, closeTestClient } from '../../../test-support/db.js';
import { PolicyService } from '../policy/policy.service.js';
import { FloorCodeService } from '../floor/floor-code.service.js';
import { FloorQueueService } from '../floor/floor-queue.service.js';
import { ShiftHandoverService } from '../floor/shift-handover.service.js';

const uid = () => crypto.randomUUID();
const tag = () => uid().slice(0, 6).toUpperCase();
const sql = () => testClient();
let handover: ShiftHandoverService;
const SECRET = 'Handover Test Secret Absolute';

before(async () => {
  await ensureSchema();
  const queue = new FloorQueueService(sql() as never, new PolicyService(sql() as never), new FloorCodeService(sql() as never));
  handover = new ShiftHandoverService(sql() as never, queue);
});
after(closeTestClient);

async function person(name: string, subject?: string): Promise<string> {
  const id = uid();
  await sql()`insert into iam.user_master (user_id, user_name, is_active, status, alembic_subject) values (${id}, ${name}, true, 'ACTIVE', ${subject ?? null})`;
  return id;
}

/** A floor job at `stage` with `lines` lines; picked / verified lines and done steps as asked. */
async function job(stage: string, o: { lines?: number; picked?: number; verified?: number; overHeld?: number; steps?: number; stepsDone?: number; mixer?: string; picker?: string; verifier?: string; heldReason?: string } = {}) {
  const id = uid(), jobNo = `J-HO-${tag()}`;
  const material = uid();
  await sql()`insert into masterdata.material (material_id, material_code, material_name, status) values (${material}, ${'M-' + tag()}, ${SECRET}, 'ACTIVE')`;
  await sql()`insert into production.floor_job (floor_job_id, job_no, production_order_id, material_pick_list_id, stage, picked_by, verified_by, mixer_assigned_to, station_held_reason)
              values (${id}, ${jobNo}, ${uid()}, ${uid()}, ${stage}, ${o.picker ?? null}, ${o.verifier ?? null}, ${o.mixer ?? null}, ${o.heldReason ?? null})`;
  const n = o.lines ?? 2;
  for (let seq = 1; seq <= n; seq++) {
    const picked = seq <= (o.picked ?? 0), verified = seq <= (o.verified ?? 0), over = !verified && seq <= (o.verified ?? 0) + (o.overHeld ?? 0);
    await sql()`insert into production.floor_line (floor_job_id, material_pick_list_item_id, material_id, seq, target_mg, picked_batch_id, picked_mg, picked_dt, actual_mg, verified_dt, over_mg)
                values (${id}, ${uid()}, ${material}, ${seq}, 1000, ${picked ? uid() : null}, ${picked ? 1000 : null}, ${picked ? new Date().toISOString() : null}::timestamptz,
                        ${verified ? 1000 : null}, ${verified ? new Date().toISOString() : null}::timestamptz, ${over ? 1500 : null})`;
  }
  for (let seq = 1; seq <= (o.steps ?? 0); seq++) {
    await sql()`insert into production.floor_mix_step (floor_job_id, seq, instruction, done_dt) values (${id}, ${seq}, ${'Stir ' + seq}, ${seq <= (o.stepsDone ?? 0) ? new Date().toISOString() : null}::timestamptz)`;
  }
  return { id, jobNo };
}

test('FA-15b: the handover lists what is running, held and waiting, the labels owed and the open notes', async () => {
  const picker = await person(`Picker ${tag()}`), verifier = await person(`Verifier ${tag()}`), mixer = await person(`Mixer ${tag()}`);
  const awaySubject = `staff-${uid()}`;
  const awayMixer = await person(`Gone Home ${tag()}`, awaySubject);
  await sql()`insert into bridge.staff_attendance (staff_id, day, status, at, inbound_event_id)
              values (${awaySubject}, (now() at time zone 'Asia/Kolkata')::date, 'checked_out', now(), ${uid()})`;

  const notStarted = await job('PICK', { lines: 2 });
  const picking = await job('PICK', { lines: 2, picked: 1 });
  const mixing = await job('MIX', { lines: 1, picked: 1, verified: 1, steps: 3, stepsDone: 1, mixer, picker, verifier });
  const overHeld = await job('VERIFY', { lines: 3, picked: 3, verified: 1, overHeld: 1, picker });
  const stopped = await job('PICK', { lines: 2, picked: 1 });
  await sql()`insert into production.floor_line_stop (floor_job_id, station, kind, scanned, detail, stopped_by) values (${stopped.id}, 'PICK', 'WRONG_MATERIAL', 'X', 'Wrong lot scanned at line 2: it is another material.', ${picker})`;
  const noStation = await job('MIX', { lines: 1, picked: 1, verified: 1, heldReason: 'No mix station is available. MIX-9 is unavailable: cleaning.' });
  const mixerAway = await job('MIX', { lines: 1, picked: 1, verified: 1, steps: 2, mixer: awayMixer });
  const finished = await job('DONE', { lines: 1, picked: 1, verified: 1 });
  const note = `Scale 2 drifts by 3 g after an hour ${tag()}`;
  await sql()`insert into production.floor_problem (floor_problem_id, station, floor_job_id, kind, note, raised_by) values (${uid()}, 'VERIFY-2', ${overHeld.id}, 'SCALE_NOT_READING', ${note}, ${verifier})`;
  const resolvedNote = `Already fixed ${tag()}`;
  await sql()`insert into production.floor_problem (floor_problem_id, station, kind, note, raised_by, resolved_by, resolved_dt) values (${uid()}, 'PICK-1', 'OTHER', ${resolvedNote}, ${picker}, ${verifier}, now())`;

  const h = await handover.handover();
  const ids = (xs: Array<{ floorJobId?: string | null }>) => xs.map((x) => x.floorJobId);

  // running: started at its stage, with how far and who
  const runMix = h.running.find((r) => r.floorJobId === mixing.id)!;
  assert.ok(runMix, 'a batch with a mix step done is running');
  assert.equal(runMix.progress, 'Step 1 of 3 done');
  assert.ok(runMix.people.some((p) => p.name?.startsWith('Mixer ') && p.role === 'Mixer'));
  const runPick = h.running.find((r) => r.floorJobId === picking.id)!;
  assert.equal(runPick.progress, 'Picked 1 of 2 lines');

  // waiting: not started at its stage
  assert.ok(ids(h.waiting).includes(notStarted.id), 'nothing picked yet: waiting');
  assert.ok(!ids(h.running).includes(notStarted.id));

  // held: each reason in words; a held job is listed once, under held
  const heldOf = (id: string) => h.held.find((x) => x.floorJobId === id);
  assert.match(heldOf(stopped.id)!.reasons.join(' '), /Line stopped: Wrong lot scanned at line 2/);
  assert.match(heldOf(overHeld.id)!.reasons.join(' '), /Line 2: a reading over the pick waits for a supervisor/);
  assert.match(heldOf(noStation.id)!.reasons.join(' '), /No mix station is available/);
  assert.match(heldOf(mixerAway.id)!.reasons.join(' '), /mixer, Gone Home .*, is checked out today \(RAW OS attendance\)/);
  for (const x of [stopped, overHeld, noStation, mixerAway]) {
    assert.ok(!ids(h.running).includes(x.id) && !ids(h.waiting).includes(x.id), `${x.jobNo} is under held only`);
  }
  assert.equal(heldOf(overHeld.id)!.progress, 'Verified 1 of 3 lines', 'a held job still says how far it got');

  // finished jobs are not handed over
  for (const list of [h.running, h.held, h.waiting]) assert.ok(!ids(list).includes(finished.id));

  // notes: open problems only, with the note as written
  const n = h.notes.find((x) => x.note === note)!;
  assert.ok(n, 'an open problem is on the handover');
  assert.equal(n.station, 'VERIFY-2');
  assert.equal(n.jobNo, overHeld.jobNo);
  assert.equal(n.kind, 'Scale not reading');
  assert.ok(n.raisedBy?.startsWith('Verifier '));
  assert.ok(!h.notes.some((x) => x.note === resolvedNote), 'a resolved problem is not handed over');

  assert.ok(Array.isArray(h.labelsOwed), 'the labels owed are on the handover');
  assert.equal(typeof h.counts.running, 'number');
  assert.ok(!JSON.stringify(h).includes(SECRET), 'no material name reaches the handover');
});

test('FA-15b: the Shift handover screen is on the floor nav and reads the handover route', async () => {
  const { readFileSync } = await import('node:fs');
  const { join, dirname } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const { assertCacheAtLeast } = await import('./sw-cache.js');
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
  const w = readFileSync(join(root, 'web/ws-floor.js'), 'utf8');
  assert.match(w, /floorhandover: \['floorhandover', 'Shift handover'/);
  assert.match(w, /__floorhandover__: viewHandover/);
  assert.match(w, /call\('\/v1\/floor\/handover'\)/);
  for (const word of ['Running', 'Held', 'Waiting', 'Labels owed', 'Notes from the floor']) assert.ok(w.includes(`'${word}'`), `the screen has a ${word} section`);
  assert.doesNotMatch(w, /RAC OS|Alembic/);
  assertCacheAtLeast(readFileSync(join(root, 'web/sw.js'), 'utf8'), 'ra-shell', 172);
  const c = readFileSync(join(root, 'backend/api/src/floor/station-queue.controller.ts'), 'utf8');
  assert.match(c, /@Permissions\('production:floor_queue:read'\)\s+@Get\('v1\/floor\/handover'\)/);
});
