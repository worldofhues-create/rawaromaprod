/**
 * FA-15 — who RAC OS says is in, as the floor reads it.
 *
 * RAC OS People sends `staff.attendance.changed` (importer.service.ts records it in bridge.staff_attendance):
 * a check-in (`present`), a check-out (`checked_out`), approved leave (`leave`, one mark per day), and one day
 * `absent`. A person's attendance for a day is their LATEST mark for it (by `at`). Before this the factory
 * never heard who was in: it could suggest a mixer who was on leave or had gone home, and a batch could be
 * left with nobody.
 *
 *   awayToday            the floor's "not available" reads it: suggestMixer skips such a mixer, and
 *                        mixerAvailable reports them unavailable, so assignMixer and autoAssignMixer's own
 *                        existing rule (a batch is handed on only when its mixer is no longer available)
 *                        applies. Nothing reassigns a batch on its own.
 *   flagAwayMixers       raises one floor alert per open batch still held by a person away today, for the
 *                        supervisors who assign mixers. From the importer when a mark lands, and from the
 *                        worker's minute sweep (leave sent days ahead takes effect on its day with no new
 *                        event). Deduplicated per batch, day and status.
 *
 * NO MARK IS NOT ABSENCE. A person RAC OS has said nothing about today is treated exactly as before (RAC OS
 * may not be sending yet: its sender is off until this receiver ships, and only people with a staff account
 * are sent). The day is India's (Asia/Kolkata), the day RAC OS dates its marks in.
 */
import { sql, type SQL } from 'drizzle-orm';
import { recordProduceAlert, type BridgeEmitTx } from '@core/backend-kernel';

/** Today, India: RAC OS's `date`. */
export const INDIA_TODAY_SQL = `(now() at time zone 'Asia/Kolkata')::date`;

/** The people who assign mixers (production:floor_job:write) hear that a batch's mixer is away. */
export const MIXER_AWAY_ROLES = ['production', 'compounding'] as const;

/**
 * The postgres.js predicate "user `userIdExpr` is away today": their account's RAC OS identity has a latest
 * mark today that is not `present`. Plain SQL text for the floor's tagged-template queries (no parameters).
 */
export function awayTodaySql(userIdExpr: string): string {
  return `exists (
    select 1 from iam.user_master au
     where au.user_id::text = ${userIdExpr}::text and au.alembic_subject is not null
       and coalesce((select sa.status from bridge.staff_attendance sa
                      where sa.staff_id = au.alembic_subject and sa.day = ${INDIA_TODAY_SQL}
                      order by sa.at desc, sa.recorded_at desc limit 1), 'present') <> 'present')`;
}

const WORDS: Record<string, string> = { checked_out: 'checked out', leave: 'on leave', absent: 'absent' };

/** Alerts each open batch held by someone away today (one RAC OS identity, or everyone). Returns alerts raised. */
export async function flagAwayMixers(tx: BridgeEmitTx, staffId?: string): Promise<number> {
  const one: SQL = staffId ? sql`and u.alembic_subject = ${staffId}` : sql``;
  const rows = (await tx.execute(sql`
    with marks as (
      select distinct on (staff_id) staff_id, status
        from bridge.staff_attendance where day = ${sql.raw(INDIA_TODAY_SQL)}
       order by staff_id, at desc, recorded_at desc)
    select f.floor_job_id::text as id, f.job_no, u.user_name, m.status, ${sql.raw(INDIA_TODAY_SQL)}::text as day
      from marks m
      join iam.user_master u on u.alembic_subject = m.staff_id
      join production.floor_job f on f.mixer_assigned_to = u.user_id::text and f.stage <> 'DONE'
     where m.status <> 'present' ${one}
     order by f.job_no`)) as unknown as Array<{ id: string; job_no: string; user_name: string | null; status: string; day: string }>;
  let raised = 0;
  for (const j of rows) {
    const words = WORDS[j.status] ?? 'away';
    if (await recordProduceAlert(tx, {
      kind: 'mixer_away', severity: 'high',
      title: `Reassign ${j.job_no}: its mixer is ${words}`,
      detail: `${j.user_name ?? 'The assigned mixer'} is ${words} today (RAW OS attendance), and ${j.job_no} is still assigned to them. Assign another mixer.`,
      roles: [...MIXER_AWAY_ROLES], refType: 'floor_job', refId: j.id,
      dedupeKey: `mixer_away:${j.id}:${j.day}:${j.status}`,
    })) raised += 1;
  }
  return raised;
}
