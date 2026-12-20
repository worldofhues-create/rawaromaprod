/**
 * FA-14 — is today's floor planned too thin? Pure: the caller reads the stations and who is eligible.
 *
 * Separation of duties is fixed in floor-station.service.ts: nobody verifies a pick they made, nobody
 * mixes a job they picked or verified. So a night shift of one or two people cannot finish a job, and
 * before this nothing said so until a mixer could not be found for a batch already verified.
 *
 *   Minimum per station   a SETTING a supervisor enters (production.floor_station.min_people, on the
 *                         Stations screen). NOT SET makes no claim: the station is listed as "minimum
 *                         not set" and adds nothing to what the stage needs. We never guess a number.
 *   Stage too thin        the AVAILABLE stations of a stage need more people (sum of the minimums that
 *                         are set) than people eligible today for that stage's role.
 *   Floor too thin        the stations need more people at once than DIFFERENT people are eligible today
 *                         (one person holding two roles is still one person).
 *   No job can finish     with jobs open, there are not three different eligible people who can take
 *                         pick, verify and mix (Hall's condition on three roles). This is the fixed rule,
 *                         not a setting, so it holds whatever the minimums say.
 *
 * Eligible (read by the caller): an active account holding the stage's role, not marked away today by
 * RAW OS attendance. No mark is not absence (mixer-attendance.ts), so "eligible" is never "checked in".
 */
import type { StationStage } from './station-queue.js';

export const STAGE_ROLE: Record<StationStage, string> = { PICK: 'picker', VERIFY: 'verifier', MIX: 'mixer' };
const STAGE_NAME: Record<StationStage, string> = { PICK: 'Pick', VERIFY: 'Verify', MIX: 'Mix' };
const STAGES: StationStage[] = ['PICK', 'VERIFY', 'MIX'];

export interface StaffStation { code: string; stage: StationStage; status: 'AVAILABLE' | 'UNAVAILABLE'; minPeople: number | null }
/** User ids eligible today, per stage role. */
export type Eligible = Record<StationStage, string[]>;

export interface StageStaffing {
  stage: StationStage;
  role: string;
  /** available stations of the stage */
  stations: number;
  /** people the available stations need (minimums that are set), or null when none is set */
  needed: number | null;
  /** available stations whose minimum is not set: no claim is made for them */
  minimumNotSet: string[];
  eligible: number;
  /** people missing, 0 when enough (or when nothing is set) */
  short: number;
}

export interface Staffing {
  stages: StageStaffing[];
  /** people the stations need at once, or null when no minimum is set anywhere */
  needed: number | null;
  /** different people eligible today across the three roles */
  eligiblePeople: number;
  openJobs: number;
  thin: boolean;
  warnings: string[];
  notes: string[];
}

const people = (n: number) => `${n} ${n === 1 ? 'person' : 'people'}`;
const holders = (n: number, role: string) => `${n} ${n === 1 ? role : role + 's'}`;

/** Can three different people take pick, verify and mix? (Hall's condition, three roles.) */
function canCoverOneJob(e: Eligible): boolean {
  const P = new Set(e.PICK), V = new Set(e.VERIFY), M = new Set(e.MIX);
  const union = (...s: Set<string>[]) => new Set(s.flatMap((x) => [...x])).size;
  return P.size >= 1 && V.size >= 1 && M.size >= 1 && union(P, V) >= 2 && union(P, M) >= 2 && union(V, M) >= 2 && union(P, V, M) >= 3;
}

export function shiftStaffing(stations: StaffStation[], eligible: Eligible, openJobs: number): Staffing {
  const warnings: string[] = [];
  const notes: string[] = [];
  const stages: StageStaffing[] = STAGES.map((stage) => {
    const up = stations.filter((s) => s.stage === stage && s.status === 'AVAILABLE');
    const set = up.filter((s) => s.minPeople != null);
    const needed = set.length ? set.reduce((a, s) => a + (s.minPeople as number), 0) : null;
    const n = new Set(eligible[stage]).size;
    const short = needed != null && n < needed ? needed - n : 0;
    if (short) {
      warnings.push(`${STAGE_NAME[stage]} is planned too thin: its stations need at least ${people(needed!)} and ${holders(n, STAGE_ROLE[stage])} ${n === 1 ? 'is' : 'are'} eligible today.`);
    }
    const notSet = up.filter((s) => s.minPeople == null).map((s) => s.code);
    if (notSet.length) notes.push(`Minimum not set at ${notSet.join(', ')}: no staffing warning is given for ${notSet.length === 1 ? 'it' : 'them'}.`);
    return { stage, role: STAGE_ROLE[stage], stations: up.length, needed, minimumNotSet: notSet, eligible: n, short };
  });

  const anySet = stages.some((s) => s.needed != null);
  const needed = anySet ? stages.reduce((a, s) => a + (s.needed ?? 0), 0) : null;
  const eligiblePeople = new Set(STAGES.flatMap((s) => eligible[s])).size;
  if (needed != null && eligiblePeople < needed) {
    warnings.push(`The stations need at least ${people(needed)} at once and ${eligiblePeople} different ${eligiblePeople === 1 ? 'person is' : 'people are'} eligible today (one person cannot work two stations).`);
  }

  if (openJobs > 0 && !canCoverOneJob(eligible)) {
    const missing = STAGES.filter((s) => !eligible[s].length).map((s) => STAGE_ROLE[s]);
    warnings.push(missing.length
      ? `Nobody eligible today holds the ${missing.join(' or ')} role, so no job on the floor can finish.`
      : `A job needs three different people (nobody verifies a pick they made, nobody mixes a job they picked or verified), and only ${eligiblePeople} different ${eligiblePeople === 1 ? 'person holds' : 'people hold'} the picker, verifier and mixer roles today: no job on the floor can finish.`);
  }

  return { stages, needed, eligiblePeople, openJobs, thin: warnings.length > 0, warnings, notes };
}
