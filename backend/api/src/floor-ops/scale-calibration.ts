/**
 * FA-9: scale calibration and the daily check-weight.
 *
 * A scale that reads 3 g heavy after a knock used to be trusted like any other: nothing recorded its
 * calibration or a check-weight, and any fresh stable reading was accepted. Now each scale may hold:
 *   CALIBRATION   the external calibration, with its certificate reference and the date it is next due;
 *   CHECK_WEIGHT  the daily check: a known test weight put on the scale and what the scale read.
 *
 * scaleUnfitReason() is the one rule, used by packing (ScaleService.resolveWeight) and by the floor's
 * verify (FloorStationService): a scale with a calibration on file is refused as a "scale" source when
 * that calibration is past due, or when its latest check-weight today (India day) is missing or failed.
 * A scale with NO calibration on file is not stopped: the rule is opt-in per scale, so a deploy does not
 * halt the floor before anyone has entered a calibration. Entering the first one switches it on.
 *
 * A check-weight passes when the reading is within one division of the test weight (the scale's own
 * resolution, scaleResolutionMg: 10 mg on a lab or QC scale, 100 mg on a floor scale). That is the
 * finest difference the scale can show; it is not an invented tolerance. Both figures are integer mg.
 */
import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { AuthPrincipal } from '@core/backend-kernel';
import type { Sql } from 'postgres';
import { scaleResolutionMg } from './scale.service.js';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

async function scaleDevice(sql: Sql, deviceId: string) {
  if (!/^[0-9a-f-]{36}$/i.test(deviceId)) throw new NotFoundException('That scale was not found.');
  const [d] = await sql`select device_id, config from platform.device_master where device_id = ${deviceId}::uuid and kind = 'scale'`;
  if (!d) throw new NotFoundException('That scale was not found.');
  return d;
}

function wholeMg(v: unknown, what: string): number {
  if (!Number.isSafeInteger(v) || (v as number) <= 0) throw new BadRequestException(`${what} is a whole number of milligrams above 0.`);
  return v as number;
}

function shape(r: Record<string, unknown>) {
  return {
    calibrationId: String(r.scale_calibration_id), deviceId: String(r.device_id), kind: String(r.kind) as 'CALIBRATION' | 'CHECK_WEIGHT',
    dueDate: (r.due_date as string | null) ?? null, certificateRef: (r.certificate_ref as string | null) ?? null,
    checkWeightMg: r.check_weight_mg == null ? null : Number(r.check_weight_mg), readMg: r.read_mg == null ? null : Number(r.read_mg),
    passed: r.passed as boolean, recordedBy: String(r.recorded_by), recordedAt: new Date(r.recorded_at as string).toISOString(),
  };
}

export async function recordCalibration(sql: Sql, deviceId: string, body: { dueDate?: unknown; certificateRef?: unknown }, principal: AuthPrincipal, at: Date) {
  await scaleDevice(sql, deviceId);
  const due = typeof body.dueDate === 'string' ? body.dueDate : '';
  if (!DATE_RE.test(due) || Number.isNaN(Date.parse(`${due}T00:00:00Z`))) throw new BadRequestException('Give the date the next calibration is due (YYYY-MM-DD).');
  const cert = typeof body.certificateRef === 'string' ? body.certificateRef.trim() : '';
  if (!cert) throw new BadRequestException('Give the calibration certificate number.');
  const [r] = await sql`insert into platform.scale_calibration (device_id, kind, due_date, certificate_ref, passed, recorded_by, recorded_at)
      values (${deviceId}::uuid, 'CALIBRATION', ${due}::date, ${cert}, true, ${principal.userId}, ${at.toISOString()}::timestamptz)
      returning *, due_date::text as due_date`;
  return shape(r!);
}

export async function recordCheckWeight(sql: Sql, deviceId: string, body: { checkWeightMg?: unknown; readMg?: unknown }, principal: AuthPrincipal, at: Date) {
  const d = await scaleDevice(sql, deviceId);
  const nominal = wholeMg(body.checkWeightMg, 'The test weight');
  const read = wholeMg(body.readMg, 'What the scale read');
  const passed = Math.abs(read - nominal) <= scaleResolutionMg((d.config ?? {}) as Record<string, unknown>);
  const [r] = await sql`insert into platform.scale_calibration (device_id, kind, check_weight_mg, read_mg, passed, recorded_by, recorded_at)
      values (${deviceId}::uuid, 'CHECK_WEIGHT', ${nominal}, ${read}, ${passed}, ${principal.userId}, ${at.toISOString()}::timestamptz)
      returning *, due_date::text as due_date`;
  return shape(r!);
}

export async function listCalibrations(sql: Sql, deviceId: string) {
  await scaleDevice(sql, deviceId);
  const rows = await sql`select *, due_date::text as due_date from platform.scale_calibration where device_id = ${deviceId}::uuid
      order by recorded_at desc, scale_calibration_id desc limit 60`;
  return { items: rows.map((r) => shape(r)) };
}

/** Null when the scale may be used as a "scale" source at `at`; else the reason, in words for the floor. */
export async function scaleUnfitReason(sql: Sql, deviceId: string, at: Date): Promise<string | null> {
  const atIso = at.toISOString();
  const [s] = await sql`
    select (select due_date::text from platform.scale_calibration
             where device_id = ${deviceId}::uuid and kind = 'CALIBRATION' order by recorded_at desc limit 1) as due_date,
           (${atIso}::timestamptz at time zone 'Asia/Kolkata')::date::text as today,
           (select passed from platform.scale_calibration
             where device_id = ${deviceId}::uuid and kind = 'CHECK_WEIGHT'
               and (recorded_at at time zone 'Asia/Kolkata')::date = (${atIso}::timestamptz at time zone 'Asia/Kolkata')::date
               and recorded_at <= ${atIso}::timestamptz
             order by recorded_at desc limit 1) as checked_ok`;
  if (!s || s.due_date == null) return null;
  if (String(s.due_date) < String(s.today)) return `This scale's calibration was due on ${s.due_date}. Have it calibrated and record the new certificate before weighing on it.`;
  if (s.checked_ok == null) return 'This scale has no check-weight today. Put the test weight on it and record what it reads.';
  if (s.checked_ok === false) return "This scale failed today's check-weight. Have it checked, then record a passing check-weight.";
  return null;
}
