/**
 * FA-15c — the outgoing supervisor's handover note, on a real Postgres.
 *
 * FA-15b put what the floor already holds on one page (Floor > Shift handover), and said what it did not
 * do: a note in the supervisor's own words ("MIX-2 smells of the last batch, clean before the next one")
 * had nowhere to go but a WhatsApp message or a sheet of paper. Now:
 *
 *   POST /v1/floor/handover/notes   the supervisor's write permission (production:floor_job:write, the one
 *                                   that takes a station out and resumes a stopped line); no new role
 *   GET  /v1/floor/handover         the notes of the last two days, newest first, with who wrote them,
 *                                   when and for which shift, under the handover's own read
 *
 * production.shift_handover_note is append-only: a note is corrected by writing another, never edited or
 * deleted, so the next shift reads what was actually handed over.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureSchema, testClient, closeTestClient } from '../../../test-support/db.js';
import { PolicyService } from '../policy/policy.service.js';
import { FloorCodeService } from '../floor/floor-code.service.js';
import { FloorQueueService } from '../floor/floor-queue.service.js';
import { ShiftHandoverService } from '../floor/shift-handover.service.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const uid = () => crypto.randomUUID();
const tag = () => uid().slice(0, 6).toUpperCase();
const sql = () => testClient();
let handover: ShiftHandoverService;

before(async () => {
  await ensureSchema();
  const queue = new FloorQueueService(sql() as never, new PolicyService(sql() as never), new FloorCodeService(sql() as never));
  handover = new ShiftHandoverService(sql() as never, queue);
});
after(closeTestClient);

async function supervisor() {
  const id = uid(), name = `Supervisor ${tag()}`;
  await sql()`insert into iam.user_master (user_id, user_name, is_active, status) values (${id}, ${name}, true, 'ACTIVE')`;
  return { p: { userId: id, portal: 'factory', roles: ['production'], permissions: ['production:floor_job:write'], permVersion: 1 } as never, name };
}

test('FA-15c: a supervisor writes a handover note and the next shift reads it, with who, when and which shift', async () => {
  const s = await supervisor();
  const text = `MIX-2 smells of the last batch; clean it before the next one. ${tag()}`;
  const saved = await handover.addNote({ shift: '  Night  ', text: `  ${text}  ` }, s.p);
  assert.equal(saved.shift, 'Night');
  assert.equal(saved.text, text);
  assert.equal(saved.writtenBy, s.name);

  const later = `Second note ${tag()}`;
  await handover.addNote({ shift: 'Night', text: later }, s.p);

  const h = await handover.handover();
  const mine = h.handoverNotes.filter((n) => n.writtenBy === s.name);
  assert.deepEqual(mine.map((n) => n.text), [later, text], 'newest first');
  assert.equal(mine[1]!.shift, 'Night');
  assert.match(mine[1]!.day, /^\d{4}-\d{2}-\d{2}$/, 'the India day it was written on');
  assert.ok(!Number.isNaN(Date.parse(mine[1]!.writtenAt)));
  assert.ok(h.counts.handoverNotes >= 2);

  // older than two days: not handed over
  const old = `Last week ${tag()}`;
  await sql()`insert into production.shift_handover_note (day, shift, note, written_by, written_dt)
              values ((now() - interval '5 days')::date, 'Morning', ${old}, ${uid()}, now() - interval '5 days')`;
  assert.ok(!(await handover.handover()).handoverNotes.some((n) => n.text === old), 'a note from last week is not on today\'s handover');
});

test('FA-15c: an empty, too short or too long note, or a missing shift, is refused in words', async () => {
  const s = await supervisor();
  await assert.rejects(handover.addNote({ shift: 'Night', text: '  ' }, s.p), /Write the note/);
  await assert.rejects(handover.addNote({ shift: 'Night', text: 'ok' }, s.p), /Write the note/);
  await assert.rejects(handover.addNote({ shift: 'Night', text: 'x'.repeat(2001) }, s.p), /at most 2000 characters/);
  await assert.rejects(handover.addNote({ shift: '', text: 'A real note for the next shift.' }, s.p), /Say which shift/);
  await assert.rejects(handover.addNote({ shift: 'N'.repeat(41), text: 'A real note for the next shift.' }, s.p), /Say which shift/);
});

test('FA-15c: a handover note is append-only: never edited, never deleted', async () => {
  const s = await supervisor();
  const n = await handover.addNote({ shift: 'Morning', text: `Append-only check ${tag()}` }, s.p);
  await assert.rejects(sql()`update production.shift_handover_note set note = 'changed' where shift_handover_note_id = ${n.id}`, /append-only/);
  await assert.rejects(sql()`delete from production.shift_handover_note where shift_handover_note_id = ${n.id}`, /append-only/);
});

test('FA-15c: the route takes the supervisor write permission, the migration grants no update or delete, and the screen writes and shows notes', async () => {
  const c = readFileSync(join(ROOT, 'backend/api/src/floor/station-queue.controller.ts'), 'utf8');
  assert.match(c, /@Permissions\('production:floor_job:write'\)\s+@Post\('v1\/floor\/handover\/notes'\)/);
  const up = readFileSync(join(ROOT, 'scripts/migrations/2026-12-20-fa15c-handover-note.sql'), 'utf8');
  assert.match(up, /create table if not exists production\.shift_handover_note/);
  assert.match(up, /grant select, insert on production\.shift_handover_note to %I/);
  assert.doesNotMatch(up, /grant[^;]*(update|delete)[^;]*shift_handover_note/i);
  const down = readFileSync(join(ROOT, 'scripts/migrations/rollback/2026-12-20-fa15c-handover-note.down.sql'), 'utf8');
  assert.match(down, /drop table if exists production\.shift_handover_note/);

  const w = readFileSync(join(ROOT, 'web/ws-floor.js'), 'utf8');
  assert.match(w, /call\('\/v1\/floor\/handover\/notes', \{ method: 'POST'/);
  assert.match(w, /'Handover notes'/);
  assert.match(w, /Write a handover note/);
  assert.doesNotMatch(w, /RAC OS|Alembic/);
  const { assertCacheAtLeast } = await import('./sw-cache.js');
  assertCacheAtLeast(readFileSync(join(ROOT, 'web/sw.js'), 'utf8'), 'ra-shell', 173);
});
