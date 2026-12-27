/**
 * FA-15b — the end-of-shift handover: what the next shift takes over, on one page, from what RawProd
 * already holds. Nothing new is recorded here; it is a read.
 *
 * Before this the outgoing shift's open work lived on separate screens or nowhere: a batch half mixed
 * (Mix), a reading held over the pick (the verify screen's alert), a stopped line (the job), a mixer gone
 * home (a floor alert), a label that never printed (Labels owed), a problem raised at a station (the
 * factory desk). The next shift found them by walking the floor.
 *
 *   running   open jobs whose work has started at their current stage: lines picked (Pick), lines
 *             verified (Verify), mix steps done (Mix); and blends on the rack not yet ended
 *   held      a job that cannot move until a person acts, each reason in words: its line is stopped,
 *             a reading over the pick waits for a supervisor (STOCK2-1), no station can take it (E090),
 *             its assigned mixer is away today by RAW OS attendance (FA-15), or the floor.queue rule
 *             holds it. A held job is listed once, here, with how far it got. Stations out of service,
 *             with their reason
 *   waiting   open jobs not started at their stage, in the floor queue's order, with what they wait on
 *   labels    labels owed (C31, LabelsOwedService)
 *   notes     problems raised at a station (production.floor_problem) not yet resolved, as written
 *   handoverNotes  FA-15c: the outgoing supervisor's own notes (production.shift_handover_note) of the
 *             last two days, newest first, with who wrote them, when and for which shift. The one thing
 *             this page records: written under the supervisor's write permission, append-only
 *
 * Job numbers, station codes, people and reasons only: never a material name, share or weight.
 */
import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import type { Sql } from 'postgres';
import { PG_CLIENT, indiaDay, type AuthPrincipal } from '@core/backend-kernel';
import { FloorQueueService } from './floor-queue.service.js';
import { INDIA_TODAY_SQL } from './mixer-attendance.js';
import { LabelsOwedService } from '../floor-ops/labels-owed.service.js';

const STAGE_ORDER: Record<string, number> = { PICK: 0, VERIFY: 1, MIX: 2 };
const STAGE_NAME: Record<string, string> = { PICK: 'Pick', VERIFY: 'Verify', MIX: 'Mix' };
const AWAY: Record<string, string> = { checked_out: 'checked out', leave: 'on leave', absent: 'absent' };
const PROBLEM: Record<string, string> = {
  WRONG_IDENTITY: 'Wrong identity', SHORT_QUANTITY: 'Short quantity', CONTAINER_DAMAGED: 'Container damaged',
  SCALE_NOT_READING: 'Scale not reading', LABEL_WILL_NOT_SCAN: 'Label will not scan', OTHER: 'Other',
};

interface JobRow {
  id: string; job_no: string; stage: string; order_ref: string | null; tote: string | null; station: string | null; held_reason: string | null;
  lines: number; picked: number; verified: number; over_held: number[] | null; steps: number; steps_done: number;
  picker: string | null; verifier: string | null; mixer: string | null; mixer_away: string | null;
  stop: string | null; since: string;
}

export interface HandoverPerson { role: 'Picked by' | 'Verified by' | 'Mixer'; name: string | null }
export interface HandoverJob { floorJobId: string; jobNo: string; stage: string; station: string | null; orderRef: string | null; tote: string | null; progress: string; people: HandoverPerson[] }

function progress(j: JobRow): string {
  if (j.stage === 'PICK') return `Picked ${j.picked} of ${j.lines} lines`;
  if (j.stage === 'VERIFY') return `Verified ${j.verified} of ${j.lines} lines`;
  return j.steps ? `Step ${j.steps_done} of ${j.steps} done` : 'No mix step done yet';
}
/** FA-15c: a supervisor's note to the next shift, as the handover shows it. */
export interface HandoverNote { id: string; day: string; shift: string; text: string; writtenBy: string; writtenAt: string }
const NOTE_MAX = 2000;
const SHIFT_MAX = 40;

const started = (j: JobRow) =>
  j.stage === 'PICK' ? j.picked > 0 : j.stage === 'VERIFY' ? j.verified > 0 || (j.over_held?.length ?? 0) > 0 : j.steps_done > 0;

@Injectable()
export class ShiftHandoverService {
  constructor(
    @Inject(PG_CLIENT) private readonly sql: Sql,
    private readonly queue: FloorQueueService,
  ) {}

  /** FA-15c: the outgoing supervisor's note. Append-only: a correction is another note. */
  async addNote(b: { shift?: unknown; text?: unknown }, p: AuthPrincipal): Promise<HandoverNote> {
    const shift = typeof b?.shift === 'string' ? b.shift.trim() : '';
    const text = typeof b?.text === 'string' ? b.text.trim() : '';
    if (!shift || shift.length > SHIFT_MAX) throw new BadRequestException(`Say which shift is handing over, e.g. Night: at most ${SHIFT_MAX} characters.`);
    if (text.length < 3) throw new BadRequestException('Write the note for the next shift: what they must know or do first.');
    if (text.length > NOTE_MAX) throw new BadRequestException(`A handover note is at most ${NOTE_MAX} characters; this one is ${text.length}. Keep the detail on the screen it belongs to.`);
    const [r] = await this.sql<NoteRow[]>`
      insert into production.shift_handover_note (day, shift, note, written_by)
      values (${this.sql.unsafe(INDIA_TODAY_SQL)}, ${shift}, ${text}, ${p.userId})
      returning shift_handover_note_id::text as id, day::text as day, shift, note, written_by, written_dt,
                (select u.user_name from iam.user_master u where u.user_id::text = written_by) as by`;
    return noteOut(r!);
  }

  private async recentNotes(): Promise<HandoverNote[]> {
    const rows = await this.sql<NoteRow[]>`
      select n.shift_handover_note_id::text as id, n.day::text as day, n.shift, n.note, n.written_by, n.written_dt,
             (select u.user_name from iam.user_master u where u.user_id::text = n.written_by) as by
        from production.shift_handover_note n
       where n.written_dt > now() - interval '48 hours'
       order by n.written_dt desc, n.shift_handover_note_id desc
       limit 50`;
    return rows.map(noteOut);
  }

  async handover() {
    const rows = await this.sql<JobRow[]>`
      select j.floor_job_id::text as id, j.job_no, j.stage, j.order_ref, j.tote, s.station_code as station, j.station_held_reason as held_reason,
             (select count(*)::int from production.floor_line l where l.floor_job_id = j.floor_job_id) as lines,
             (select count(*)::int from production.floor_line l where l.floor_job_id = j.floor_job_id and l.picked_dt is not null) as picked,
             (select count(*)::int from production.floor_line l where l.floor_job_id = j.floor_job_id and l.actual_mg is not null) as verified,
             (select array_agg(l.seq order by l.seq) from production.floor_line l where l.floor_job_id = j.floor_job_id and l.actual_mg is null and l.over_mg is not null) as over_held,
             (select count(*)::int from production.floor_mix_step m where m.floor_job_id = j.floor_job_id) as steps,
             (select count(*)::int from production.floor_mix_step m where m.floor_job_id = j.floor_job_id and m.done_dt is not null) as steps_done,
             (select u.user_name from iam.user_master u where u.user_id::text = j.picked_by) as picker,
             (select u.user_name from iam.user_master u where u.user_id::text = j.verified_by) as verifier,
             (select coalesce(u.user_name, 'The assigned mixer') from iam.user_master u where u.user_id::text = j.mixer_assigned_to) as mixer,
             (select sa.status from iam.user_master u join bridge.staff_attendance sa on sa.staff_id = u.alembic_subject
               where u.user_id::text = j.mixer_assigned_to and sa.day = ${this.sql.unsafe(INDIA_TODAY_SQL)}
               order by sa.at desc, sa.recorded_at desc limit 1) as mixer_away,
             (select st.detail from production.floor_line_stop st where st.floor_job_id = j.floor_job_id and st.cleared_dt is null limit 1) as stop,
             j.created_dt::text as since
        from production.floor_job j
        left join production.floor_station s on s.floor_station_id = j.floor_station_id
       where j.stage <> 'DONE'
       order by j.created_dt, j.job_no
       limit 500`;
    const q = await this.queue.queue(null);
    const ranked = new Map(q.items.map((i) => [i.floorJobId, i]));

    const card = (j: JobRow): HandoverJob => {
      const people: HandoverPerson[] = [];
      if (j.picker) people.push({ role: 'Picked by', name: j.picker });
      if (j.verifier) people.push({ role: 'Verified by', name: j.verifier });
      if (j.mixer) people.push({ role: 'Mixer', name: j.mixer });
      return { floorJobId: j.id, jobNo: j.job_no, stage: j.stage, station: j.station, orderRef: j.order_ref, tote: j.tote, progress: progress(j), people };
    };

    const running: Array<HandoverJob & { kind: 'JOB' }> = [];
    const held: Array<HandoverJob & { reasons: string[] }> = [];
    const waiting: Array<HandoverJob & { position: number | null; ready: boolean; waitingOn: string[]; why: string }> = [];
    for (const j of rows) {
      const r = ranked.get(j.id);
      const reasons: string[] = [];
      if (j.stop) reasons.push(`Line stopped: ${j.stop} A supervisor who did not scan it resumes the line.`);
      for (const seq of j.over_held ?? []) reasons.push(`Line ${seq}: a reading over the pick waits for a supervisor to record why.`);
      if (j.held_reason) reasons.push(j.held_reason);
      if (j.mixer && j.mixer_away && j.mixer_away !== 'present') {
        reasons.push(`Its mixer, ${j.mixer}, is ${AWAY[j.mixer_away] ?? 'away'} today (RAW OS attendance). Assign another mixer.`);
      }
      if (r?.priority === 'HOLD') reasons.push(r.why);
      if (reasons.length) { held.push({ ...card(j), reasons }); continue; }
      if (started(j)) { running.push({ kind: 'JOB', ...card(j) }); continue; }
      waiting.push({ ...card(j), position: r?.position ?? null, ready: r?.ready ?? true, waitingOn: r?.waitingOn ?? [], why: r?.why ?? '' });
    }
    // Furthest along first: a batch at Mix is the one the next shift must not let stall.
    const byStage = (a: HandoverJob, b: HandoverJob) => (STAGE_ORDER[b.stage] ?? 9) - (STAGE_ORDER[a.stage] ?? 9) || a.jobNo.localeCompare(b.jobNo);
    running.sort(byStage);
    held.sort(byStage);
    waiting.sort((a, b) => (a.position ?? 1e9) - (b.position ?? 1e9) || a.jobNo.localeCompare(b.jobNo));

    const blends = (await this.sql<{ id: string; station: string; machine: string | null; since: string; by: string | null; batch_no: string | null; job_no: string | null }[]>`
      select b.floor_blend_id::text as id, b.station, (select d.config->>'code' from platform.device_master d where d.device_id = b.machine_id) as machine, b.started_at::text as since,
             (select u.user_name from iam.user_master u where u.user_id::text = b.started_by) as by, j.batch_no, j.job_no
        from production.floor_blend b left join production.floor_job j on j.floor_job_id = b.floor_job_id
       where b.ended_at is null order by b.started_at`).map((b) => ({ floorBlendId: b.id, station: b.station, machine: b.machine, since: b.since, startedBy: b.by, batchNo: b.batch_no, jobNo: b.job_no }));

    const stationsOut = (await this.sql<{ code: string; stage: string; reason: string | null; since: string | null }[]>`
      select station_code as code, stage, status_reason as reason, status_dt::text as since from production.floor_station
       where status = 'UNAVAILABLE' order by stage, station_code`).map((s) => ({ code: s.code, stage: s.stage, stageName: STAGE_NAME[s.stage] ?? s.stage, reason: s.reason, since: s.since }));

    const notes = (await this.sql<{ id: string; station: string; job_no: string | null; kind: string; note: string | null; by: string | null; raised_by: string; since: string }[]>`
      select p.floor_problem_id::text as id, p.station, j.job_no, p.kind, p.note, p.raised_by, p.raised_dt::text as since,
             (select u.user_name from iam.user_master u where u.user_id::text = p.raised_by) as by
        from production.floor_problem p left join production.floor_job j on j.floor_job_id = p.floor_job_id
       where p.resolved_dt is null order by p.raised_dt desc limit 200`).map((p) => ({ floorProblemId: p.id, station: p.station, jobNo: p.job_no, kind: PROBLEM[p.kind] ?? p.kind, note: p.note, raisedBy: p.by ?? p.raised_by, since: p.since }));

    const labelsOwed = await new LabelsOwedService(this.sql).list();
    const handoverNotes = await this.recentNotes();

    return {
      day: indiaDay(),
      at: new Date().toISOString(),
      counts: { running: running.length + blends.length, held: held.length, stationsOut: stationsOut.length, waiting: waiting.length, labelsOwed: labelsOwed.length, notes: notes.length, handoverNotes: handoverNotes.length },
      handoverNotes, running, blends, held, stationsOut, waiting, labelsOwed, notes,
    };
  }
}

interface NoteRow { id: string; day: string; shift: string; note: string; written_by: string; written_dt: Date | string; by: string | null }
function noteOut(r: NoteRow): HandoverNote {
  return { id: r.id, day: r.day, shift: r.shift, text: r.note, writtenBy: r.by ?? 'a person with no name on their account', writtenAt: new Date(r.written_dt).toISOString() };
}
