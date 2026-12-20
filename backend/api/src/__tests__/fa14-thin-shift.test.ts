/**
 * FA-14 — a shift planned too thin is said before the batch is stuck, not at mix time.
 *
 * Separation of duties is fixed (nobody verifies a pick they made, nobody mixes a job they picked or
 * verified), so a job needs three different people, and each station needs the people a supervisor says
 * it needs. Before this the floor said nothing until a mixer could not be found for a batch already
 * verified (floor-station.service.ts suggestMixer). Now the station board carries the day's staffing:
 *
 *   - each station's minimum people is a SETTING a supervisor enters (Stations screen, "Set minimum");
 *     not set means no claim is made for it, and the board says "minimum not set";
 *   - a stage whose available stations need more people than are eligible today is planned too thin;
 *   - eligible = active, holds the stage's role (picker, verifier, mixer), and not marked away today by
 *     RAW OS attendance (no mark is not absence, exactly as the mixer rule reads it);
 *   - with open jobs on the floor and fewer than three different eligible people who can cover pick,
 *     verify and mix, no job can finish, whatever the minimums say.
 *
 * The pure rule (shift-staffing.ts) is tested on its own; the board is tested on a real Postgres,
 * relative to whoever else is in the shared test database.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { ensureSchema, testClient, principal, closeTestClient } from '../../../test-support/db.js';
import { PolicyService } from '../policy/policy.service.js';
import { FloorCodeService } from '../floor/floor-code.service.js';
import { FloorQueueService } from '../floor/floor-queue.service.js';
import { StationQueueService } from '../floor/station-queue.service.js';
import { shiftStaffing, type StaffStation } from '../floor/shift-staffing.js';

const uid = () => crypto.randomUUID();
const tag = () => uid().slice(0, 6).toUpperCase();
const sql = () => testClient();
let board: StationQueueService;
const supervisor = principal({ roles: ['production_supervisor'], userId: uid(), permissions: ['production:floor_job:write'] });
const mine: string[] = [];

before(async () => {
  await ensureSchema();
  const queue = new FloorQueueService(sql() as never, new PolicyService(sql() as never), new FloorCodeService(sql() as never));
  board = new StationQueueService(sql() as never, queue);
});
after(async () => {
  for (const id of mine) await board.setUnavailable(id, { reason: 'test run finished' }, supervisor).catch(() => undefined);
  await closeTestClient();
});

const st = (code: string, stage: StaffStation['stage'], minPeople: number | null, status: StaffStation['status'] = 'AVAILABLE'): StaffStation => ({ code, stage, status, minPeople });

/* ── the pure rule ───────────────────────────────────────────────────────────────────── */

test('FA-14: a minimum not set makes no claim, and the board says "minimum not set"', () => {
  const s = shiftStaffing([st('MIX-1', 'MIX', null)], { PICK: [], VERIFY: [], MIX: [] }, 0);
  assert.equal(s.thin, false);
  const mix = s.stages.find((x) => x.stage === 'MIX')!;
  assert.equal(mix.needed, null);
  assert.deepEqual(mix.minimumNotSet, ['MIX-1']);
  assert.match(s.notes.join(' '), /minimum not set/i);
  assert.match(s.notes.join(' '), /MIX-1/);
});

test('FA-14: a stage whose available stations need more people than are eligible today is too thin', () => {
  const s = shiftStaffing(
    [st('MIX-1', 'MIX', 2), st('MIX-2', 'MIX', 1), st('MIX-3', 'MIX', 4, 'UNAVAILABLE')],
    { PICK: ['a'], VERIFY: ['b'], MIX: ['c', 'd'] }, 0,
  );
  const mix = s.stages.find((x) => x.stage === 'MIX')!;
  assert.equal(mix.needed, 3, 'an unavailable station needs nobody');
  assert.equal(mix.eligible, 2);
  assert.equal(mix.short, 1);
  assert.equal(s.thin, true);
  assert.match(s.warnings.join(' '), /Mix is planned too thin/);
  assert.match(s.warnings.join(' '), /3 people/);
});

test('FA-14: enough people in each stage is not thin', () => {
  const s = shiftStaffing([st('PICK-1', 'PICK', 1), st('VER-1', 'VERIFY', 1), st('MIX-1', 'MIX', 1)], { PICK: ['a'], VERIFY: ['b'], MIX: ['c'] }, 4);
  assert.equal(s.thin, false);
  assert.deepEqual(s.warnings, []);
});

test('FA-14: one person holding two roles is not two people at once', () => {
  const s = shiftStaffing([st('PICK-1', 'PICK', 1), st('VER-1', 'VERIFY', 1), st('MIX-1', 'MIX', 1)], { PICK: ['a'], VERIFY: ['a'], MIX: ['b'] }, 0);
  assert.equal(s.thin, true);
  assert.match(s.warnings.join(' '), /need at least 3 people at once/);
  assert.match(s.warnings.join(' '), /2 different people/);
});

test('FA-14: with jobs open, fewer than three different people for pick, verify and mix means no job can finish', () => {
  const thin = shiftStaffing([], { PICK: ['a'], VERIFY: ['b'], MIX: ['a', 'b'] }, 2);
  assert.equal(thin.thin, true);
  assert.match(thin.warnings.join(' '), /three different people/);
  const none = shiftStaffing([], { PICK: ['a'], VERIFY: ['b'], MIX: [] }, 1);
  assert.match(none.warnings.join(' '), /Nobody eligible today holds the mixer role/);
  const ok = shiftStaffing([], { PICK: ['a', 'b'], VERIFY: ['a', 'b'], MIX: ['a', 'b', 'c'] }, 2);
  assert.equal(ok.thin, false, 'a picks, b verifies, c mixes');
  const idle = shiftStaffing([], { PICK: [], VERIFY: [], MIX: [] }, 0);
  assert.equal(idle.thin, false, 'no open job, no claim from separation of duties');
});

/* ── the board, on a real Postgres ───────────────────────────────────────────────────── */

async function mixerRole(): Promise<string> {
  await sql()`insert into iam.role_master (role_code, role_name, status) values ('mixer', 'Mixer', 'ACTIVE') on conflict (role_code) do nothing`;
  return (await sql()`select role_id::text from iam.role_master where role_code = 'mixer'`)[0]!.role_id as string;
}
async function mixerPerson(): Promise<{ userId: string; subject: string }> {
  const userId = uid(), subject = `staff-${uid()}`;
  await sql()`insert into iam.user_master (user_id, user_name, is_active, status, alembic_subject) values (${userId}, ${'Mixer ' + tag()}, true, 'ACTIVE', ${subject})`;
  await sql()`insert into iam.user_role_mapping (user_id, role_id, status) values (${userId}, ${await mixerRole()}, 'ACTIVE')`;
  return { userId, subject };
}
const mixStage = async () => (await board.board()).staffing.stages.find((s: { stage: string }) => s.stage === 'MIX')!;

test('FA-14: a supervisor sets a station\'s minimum people; the board warns when the mixers eligible today are fewer', async () => {
  const code = `MIX-FA14-${tag()}`;
  const added = await board.addStation({ code, stage: 'MIX', capabilities: [] }, supervisor);
  mine.push(added.station.floorStationId);
  assert.equal(added.station.minPeople, null, 'a new station has no minimum until a supervisor sets one');
  let mix = await mixStage();
  assert.ok(mix.minimumNotSet.includes(code), 'the board says the minimum is not set');

  await assert.rejects(board.setMinPeople(added.station.floorStationId, { minPeople: 0 }, supervisor), /at least 1/);
  await assert.rejects(board.setMinPeople(added.station.floorStationId, { minPeople: 'two' }, supervisor), /whole number/);

  const before = mix.eligible as number;
  const res = await board.setMinPeople(added.station.floorStationId, { minPeople: before + 1 }, supervisor);
  assert.equal(res.station.minPeople, before + 1);
  mix = await mixStage();
  assert.ok(!mix.minimumNotSet.includes(code));
  assert.ok(mix.short >= 1, 'more people needed than mixers eligible today');
  assert.match((await board.board()).staffing.warnings.join(' '), /Mix is planned too thin/);

  // One more mixer in today closes this station's gap (and only that much).
  const p = await mixerPerson();
  const after1 = await mixStage();
  assert.equal(after1.eligible, before + 1);
  assert.equal(after1.short, mix.short - 1);

  // RAW OS marks them on leave today: not eligible, exactly as the mixer rule reads it.
  await sql()`insert into bridge.staff_attendance (staff_id, day, status, at, inbound_event_id)
              values (${p.subject}, (now() at time zone 'Asia/Kolkata')::date, 'leave', now(), ${uid()})`;
  assert.equal((await mixStage()).eligible, before);

  // Cleared: back to "not set", no claim.
  const cleared = await board.setMinPeople(added.station.floorStationId, { minPeople: null }, supervisor);
  assert.equal(cleared.station.minPeople, null);
  assert.ok((await mixStage()).minimumNotSet.includes(code));
});

test('FA-14: a station can be added with its minimum people', async () => {
  const code = `PICK-FA14-${tag()}`;
  const added = await board.addStation({ code, stage: 'PICK', capabilities: [], minPeople: 2 }, supervisor);
  mine.push(added.station.floorStationId);
  assert.equal(added.station.minPeople, 2);
});

/* ── the Stations screen: where the minimum is entered and the warning is read ────────── */

test('FA-14: the Stations screen shows the staffing card, "Minimum not set", and Set minimum sends the setting', async () => {
  const { readFileSync } = await import('node:fs');
  const { join, dirname } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const { assertCacheAtLeast } = await import('./sw-cache.js');
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
  const w = readFileSync(join(root, 'web/ws-floor.js'), 'utf8');
  assert.match(w, /Staffing today/);
  assert.match(w, /Minimum not set/);
  assert.match(w, /\/min-people', \{ method: 'PUT'/);
  assert.match(w, /People it needs \(optional\)/, 'the minimum can be given when a station is added');
  assert.match(w, /RAW OS attendance/);
  assert.doesNotMatch(w, /RAC OS|Alembic/);
  assertCacheAtLeast(readFileSync(join(root, 'web/sw.js'), 'utf8'), 'ra-shell', 171);
});
