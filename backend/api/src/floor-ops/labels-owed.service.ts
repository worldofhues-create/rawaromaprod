/**
 * C31 (a) — labels owed. A label that could not print stays on a list at the station until it does.
 *
 * Derived, never stored, from the label records that already exist:
 *   platform.print_job              `browser` (no printer paired, print not confirmed), `failed`
 *                                   (retrying) or `parked` (gave up): owed.
 *   production.floor_label          a PICKED / VERIFIED / MIXED label the floor printed;
 *   production.floor_portion_label  a portion label printed at Verify: owed until a print job for the
 *                                   same code has printed, or the person at the station confirmed
 *                                   the browser print (platform.label_confirm).
 * A later printed job or confirmation for the same label kind and code clears it: that is what a
 * reprint does. Writing the code by hand keeps the container labelled, and the debt stays open.
 *
 * The list carries codes and job numbers only, never a material name.
 */
import { BadRequestException, ConflictException, Inject, Injectable } from '@nestjs/common';
import { PG_CLIENT, type AuthPrincipal } from '@core/backend-kernel';
import { uuidv7 } from '@core/data-kernel';
import type { Sql } from 'postgres';

/** How far back a label is still chased. Older ones are for the Print queue, not the floor list. */
export const OWED_DAYS = 14;
/** The browser job is written a moment after the floor's own label row: allow for that gap. */
const SAME_LABEL_SLACK = "interval '2 minutes'";

export type OwedCause = 'NO_PRINTER' | 'PRINT_FAILED' | 'NOT_CONFIRMED';

export interface OwedLabel {
  labelKind: string;
  /** The code on the label: what to write by hand, and what the next station scans. */
  handCode: string;
  station: string;
  cause: OwedCause;
  since: string;
  printJobId: string | null;
  jobNo: string | null;
  detail: string | null;
}

@Injectable()
export class LabelsOwedService {
  constructor(@Inject(PG_CLIENT) private readonly sql: Sql) {}

  async list(q: { station?: string | null } = {}): Promise<OwedLabel[]> {
    const slack = this.sql.unsafe(SAME_LABEL_SLACK);
    const rows = await this.sql<{ label_kind: string; ref: string; station: string; cause: OwedCause; since: string; print_job_id: string | null; job_no: string | null; detail: string | null }[]>`
      with lbl as (
        select p.label_kind, coalesce(p.template->'src'->>'code', p.subject_ref) as ref, p.station,
               case p.status when 'browser' then 'NO_PRINTER' else 'PRINT_FAILED' end as cause,
               p.created_at as since, p.print_job_id::text, null::text as job_no, p.last_error as detail
          from platform.print_job p
         where p.status in ('browser', 'failed', 'parked') and p.subject_ref is not null
           and p.created_at > now() - make_interval(days => ${OWED_DAYS})
        union all
        select 'floor_' || lower(fl.kind),
               case when fl.kind = 'MIXED' and j.batch_no is not null then j.batch_no else coalesce(j.tote, j.job_no) end,
               'Floor', 'NOT_CONFIRMED', fl.printed_dt, null, j.job_no, null
          from production.floor_label fl join production.floor_job j on j.floor_job_id = fl.floor_job_id
         where fl.printed_dt > now() - make_interval(days => ${OWED_DAYS})
        union all
        select 'floor_portion', j.job_no || '-L' || l.seq, 'Floor', 'NOT_CONFIRMED', pl.printed_dt, null, j.job_no, null
          from production.floor_portion_label pl
          join production.floor_line l on l.floor_line_id = pl.floor_line_id
          join production.floor_job j on j.floor_job_id = l.floor_job_id
         where pl.printed_dt > now() - make_interval(days => ${OWED_DAYS})
      ), latest as (
        -- one entry per label: the newest record of it (a print job outranks the floor row it printed)
        select distinct on (label_kind, upper(ref)) * from lbl where ref is not null
         order by label_kind, upper(ref), since desc, print_job_id nulls last
      )
      -- What clears an entry comes after it. The slack is only for a floor row, whose own print job is written a
      -- moment later; for a print job none: a confirmation or a printed job from a minute BEFORE a reprint is
      -- the earlier label, and must not clear the reprint (it would sit at "browser" with nobody asked).
      select l.label_kind, l.ref, l.station, l.cause, l.since::text, l.print_job_id, l.job_no, l.detail
        from latest l
       where not exists (select 1 from platform.print_job d
                          where d.label_kind = l.label_kind and upper(coalesce(d.template->'src'->>'code', d.subject_ref)) = upper(l.ref)
                            and d.status = 'printed' and coalesce(d.printed_at, d.created_at) >= l.since - (case when l.print_job_id is null then ${slack} else interval '0' end))
         and not exists (select 1 from platform.label_confirm c
                          where c.label_kind = l.label_kind and upper(c.subject_ref) = upper(l.ref) and c.confirmed_at >= l.since - (case when l.print_job_id is null then ${slack} else interval '0' end))
         ${q.station ? this.sql`and l.station = ${q.station}` : this.sql``}
       order by l.since`;
    return rows.map((r) => ({
      labelKind: r.label_kind, handCode: r.ref, station: r.station, cause: r.cause, since: r.since,
      printJobId: r.print_job_id, jobNo: r.job_no, detail: r.detail,
    }));
  }

  /**
   * The person at the station says the browser print came out. Only a label that is owed can be
   * confirmed; a print job behind it is marked printed (as the Print queue's "printed in the browser").
   */
  async confirm(body: { labelKind?: unknown; code?: unknown }, p: AuthPrincipal) {
    const kind = typeof body?.labelKind === 'string' ? body.labelKind.trim().slice(0, 30) : '';
    const code = typeof body?.code === 'string' ? body.code.trim().slice(0, 120) : '';
    if (!kind || !code) throw new BadRequestException('labelKind and code are required.');
    const owed = (await this.list()).find((o) => o.labelKind === kind && o.handCode.toUpperCase() === code.toUpperCase());
    if (!owed) throw new ConflictException(`No ${kind} label ${code} is owed: it has printed, or it was never printed here.`);
    return this.sql.begin(async (tx) => {
      if (owed.printJobId) {
        // Every unprinted job of this label kind under this code, not only the newest: one action can print
        // several (a shipment's dispatch documents all carry the shipment number), and the person answered
        // for what came out of that action. Only jobs up to the one on the list; a later one is a new label.
        const done = await tx<{ id: string }[]>`
          update platform.print_job set status = 'printed', printed_at = now(), updated_at = now(),
                 last_error = case when status = 'browser' then null else coalesce(last_error, '') || ' (printed in the browser)' end
           where label_kind = ${kind} and upper(coalesce(template->'src'->>'code', subject_ref)) = upper(${owed.handCode})
             and status in ('browser', 'failed', 'parked') and created_at <= ${owed.since}::timestamptz
             and created_at > now() - make_interval(days => ${OWED_DAYS})
          returning print_job_id::text as id`;
        const keys = done.map((d) => 'print_parked:' + d.id);
        if (keys.length) await tx`update platform.floor_alert set cleared_at = now() where dedupe_key = any(${keys}::text[]) and cleared_at is null`;
      }
      const [r] = await tx<{ at: string }[]>`
        insert into platform.label_confirm (label_confirm_id, label_kind, subject_ref, confirmed_by)
        values (${uuidv7()}, ${kind}, ${owed.handCode}, ${p.userId}) returning confirmed_at::text as at`;
      return { labelKind: kind, code: owed.handCode, confirmedAt: r!.at, confirmedBy: p.userId };
    });
  }
}
