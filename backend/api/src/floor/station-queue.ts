/**
 * E090, E283: jobs queue per STATION, within their stage.
 *
 * Before this the floor queued by stage only (PICK, VERIFY, MIX), so when a mixing vessel broke there
 * was nothing to replan: no job was "at" it, and nowhere was there another vessel to move it to. A
 * station is now a row (production.floor_station): one stage, what it can do, available or not, and
 * every open job is queued at one of them.
 *
 *   The system gives the next step   placeJob puts a job on the eligible station of its stage with
 *                                    the fewest open jobs (then by code), and says why. Eligible =
 *                                    available, the job's stage, and every capability the job needs.
 *   Nothing is dropped               no eligible station: the job is HELD (floor_station_id null)
 *                                    with a reason a supervisor can act on, and goes to the first
 *                                    eligible station that is added or comes back.
 *   Steps are kept                   a move changes floor_station_id and nothing else: the lines,
 *                                    the picks, the readings and the mixing steps done stay done.
 *   Everything is audited            every placement, move, hold, override and status change is a
 *                                    floor_station_event row (append-only), naming who or what
 *                                    decided and why.
 *   No stations, no change           a stage with no station configured keeps queueing by stage.
 *
 * Locks. A placement takes a transaction-scoped advisory lock per STAGE after the job's own row lock,
 * so two placements in one stage count each other's jobs (no double "fewest queued" answer), and a
 * station status change in that stage cannot interleave with a placement. Every caller takes them in
 * that order (job row, then stage), and a status change takes the stage lock without holding any
 * job, so they cannot deadlock.
 *
 * No material, code, share or quantity is read or returned here: stations see job numbers only.
 */
import type { Sql, TransactionSql } from 'postgres';
import { uuidv7 } from '@core/data-kernel';

export const STATION_STAGES = ['PICK', 'VERIFY', 'MIX'] as const;
export type StationStage = (typeof STATION_STAGES)[number];
export const STAGE_WORD: Record<StationStage, string> = { PICK: 'pick', VERIFY: 'verify', MIX: 'mix' };

export type StationEventKind = 'STATION_ADDED' | 'STATION_UNAVAILABLE' | 'STATION_AVAILABLE' | 'JOB_QUEUED' | 'JOB_MOVED' | 'JOB_HELD' | 'JOB_OVERRIDE' | 'JOB_NEEDS';

export interface StationRow {
  floor_station_id: string;
  station_code: string;
  name: string;
  stage: StationStage;
  capabilities: string[];
  status: 'AVAILABLE' | 'UNAVAILABLE';
  status_reason: string | null;
  /** FA-14: the people this station needs, a supervisor's setting; null = minimum not set. */
  min_people?: number | null;
}
export interface StationLoad extends StationRow { queued: number }

type Tx = Sql | TransactionSql;

export const isStage = (v: unknown): v is StationStage => typeof v === 'string' && (STATION_STAGES as readonly string[]).includes(v);

/** A capability as stored: trimmed, lower case, single spaces become underscores. */
export function capability(v: unknown): string | null {
  const s = String(v ?? '').trim().toLowerCase().replace(/\s+/g, '_');
  return /^[a-z0-9][a-z0-9_.-]{0,39}$/.test(s) ? s : null;
}

/** What the job needs of a station at `stage` (station_needs is { STAGE: [capability, …] }). */
export function needsFor(needs: unknown, stage: string): string[] {
  const v = needs && typeof needs === 'object' ? (needs as Record<string, unknown>)[stage] : null;
  return Array.isArray(v) ? [...new Set(v.map(capability).filter((x): x is string => !!x))].sort() : [];
}

/** Why a station cannot take a job with these needs, or null when it can. */
export function cannotTake(s: StationRow, stage: string, needs: string[]): string | null {
  if (s.stage !== stage) return `${s.station_code} is a ${STAGE_WORD[s.stage]} station.`;
  if (s.status !== 'AVAILABLE') return `${s.station_code} is unavailable: ${s.status_reason ?? 'no reason on file'}.`;
  const lacks = needs.filter((n) => !s.capabilities.includes(n));
  if (lacks.length) return `${s.station_code} cannot do ${lacks.join(' or ')}, which this job needs.`;
  return null;
}

export type Choice =
  | { mode: 'STAGE' }
  | { mode: 'STATION'; station: StationLoad; why: string }
  | { mode: 'HELD'; reason: string };

/**
 * Pure: the system's choice for one job. Fewest open jobs, then station code, among the eligible.
 * `stations` are every station of the job's stage; none at all means the stage queues by stage.
 */
export function chooseStation(stations: StationLoad[], stage: StationStage, needs: string[], jobNo: string): Choice {
  if (!stations.length) return { mode: 'STAGE' };
  const ok = stations.filter((s) => cannotTake(s, stage, needs) === null)
    .sort((a, b) => a.queued - b.queued || a.station_code.localeCompare(b.station_code));
  const fit = needs.length ? `, can do ${needs.join(' and ')}` : '';
  if (ok.length) {
    const s = ok[0]!;
    const others = ok.length > 1 ? `; ${ok.length - 1} other eligible station${ok.length === 2 ? '' : 's'} had as many or more` : '';
    return { mode: 'STATION', station: s, why: `${s.station_code} is available${fit}, and has the fewest jobs waiting (${s.queued})${others}.` };
  }
  const word = STAGE_WORD[stage];
  const why = stations.map((s) => cannotTake(s, stage, needs)!).join(' ');
  const head = stations.some((s) => s.status === 'AVAILABLE')
    ? `No available ${word} station can do ${needs.join(' and ')}.`
    : `No ${word} station is available.`;
  return { mode: 'HELD', reason: `${head} ${why} ${jobNo} is held: nothing on it is lost, and it goes to the first eligible ${word} station that is added or comes back.` };
}

/** Every station of a stage with its open jobs counted (the job being placed is not counted). */
export async function stageLoad(tx: Tx, stage: StationStage, exceptJobId: string | null): Promise<StationLoad[]> {
  const rows = await tx<(StationRow & { queued: number })[]>`
    select s.floor_station_id::text, s.station_code, s.name, s.stage, s.capabilities, s.status, s.status_reason, s.min_people,
           (select count(*)::int from production.floor_job q
             where q.floor_station_id = s.floor_station_id and q.stage = s.stage
               ${exceptJobId ? tx`and q.floor_job_id <> ${exceptJobId}::uuid` : tx``}) as queued
      from production.floor_station s where s.stage = ${stage} order by s.station_code`;
  return rows.map((r) => ({ ...r, capabilities: r.capabilities ?? [] }));
}

/** The stage's advisory lock, held to the end of the caller's transaction. */
export async function lockStage(tx: TransactionSql, stage: StationStage): Promise<void> {
  await tx`select pg_advisory_xact_lock(hashtext(${'floor_station:' + stage}))`;
}

export async function stationEvent(tx: Tx, e: {
  kind: StationEventKind; stationId?: string | null; jobId?: string | null; stage?: string | null; from?: string | null; to?: string | null;
  suggested?: string | null; reason: string; bySystem: boolean; actor: string | null;
}): Promise<void> {
  await tx`insert into production.floor_station_event (floor_station_event_id, kind, floor_station_id, floor_job_id, stage, from_station_id, to_station_id, suggested_station_id, reason, by_system, actor)
    values (${uuidv7()}, ${e.kind}, ${e.stationId ?? null}, ${e.jobId ?? null}, ${e.stage ?? null}, ${e.from ?? null}, ${e.to ?? null}, ${e.suggested ?? null},
            ${e.reason.slice(0, 2000)}, ${e.bySystem}, ${e.actor})`;
}

export interface Placement {
  floorJobId: string;
  jobNo: string;
  stage: string;
  /** STAGE: this stage has no stations; STATION: queued at one; HELD: none eligible; KEPT: already right. */
  result: 'STAGE' | 'STATION' | 'HELD' | 'KEPT';
  station: { floorStationId: string; code: string; name: string } | null;
  fromStationId: string | null;
  why: string;
}

/**
 * The system's next step for one job in its current stage: queue it at the best eligible station,
 * or hold it with the reason. The caller holds the job's row lock (lockJob / FOR UPDATE) and its
 * transaction. `cause` prefixes the audit reason ("MIX-1 is unavailable: …").
 * `keepIfEligible`: a job already at an eligible station stays there (a supervisor's override is not
 * undone by the next replan).
 */
export async function placeJob(tx: TransactionSql, jobId: string, actor: string | null, opts: { cause?: string; keepIfEligible?: boolean } = {}): Promise<Placement> {
  const [j] = await tx<{ job_no: string; stage: string; floor_station_id: string | null; station_needs: unknown; station_held_reason: string | null }[]>`
    select job_no, stage, floor_station_id::text, station_needs, station_held_reason from production.floor_job where floor_job_id = ${jobId} for update`;
  if (!j) throw new Error(`placeJob: no floor job ${jobId}`);
  const base = { floorJobId: jobId, jobNo: j.job_no, stage: j.stage, fromStationId: j.floor_station_id };
  if (!isStage(j.stage)) return { ...base, result: 'KEPT', station: null, why: `${j.job_no} is finished.` };
  const stage = j.stage;
  await lockStage(tx, stage);
  const stations = await stageLoad(tx, stage, jobId);
  const needs = needsFor(j.station_needs, stage);
  const current = j.floor_station_id ? stations.find((s) => s.floor_station_id === j.floor_station_id) ?? null : null;
  if (opts.keepIfEligible && current && cannotTake(current, stage, needs) === null) {
    return { ...base, result: 'KEPT', station: { floorStationId: current.floor_station_id, code: current.station_code, name: current.name }, why: `${j.job_no} stays at ${current.station_code}.` };
  }
  const choice = chooseStation(stations, stage, needs, j.job_no);
  const prefix = opts.cause ? `${opts.cause} ` : '';
  if (choice.mode === 'STAGE') {
    // No stations in this stage: queued by stage, as before. A pointer left from another stage goes.
    if (j.floor_station_id || j.station_held_reason) await tx`update production.floor_job set floor_station_id = null, station_held_reason = null where floor_job_id = ${jobId}`;
    return { ...base, result: 'STAGE', station: null, why: `No ${STAGE_WORD[stage]} station is set up, so ${j.job_no} queues for the ${STAGE_WORD[stage]} stage.` };
  }
  if (choice.mode === 'HELD') {
    if (j.floor_station_id !== null || j.station_held_reason !== choice.reason) {
      await tx`update production.floor_job set floor_station_id = null, station_held_reason = ${choice.reason} where floor_job_id = ${jobId}`;
      await stationEvent(tx, { kind: 'JOB_HELD', stationId: j.floor_station_id, jobId, stage, from: j.floor_station_id, reason: prefix + choice.reason, bySystem: true, actor });
    }
    return { ...base, result: 'HELD', station: null, why: choice.reason };
  }
  const s = choice.station;
  const station = { floorStationId: s.floor_station_id, code: s.station_code, name: s.name };
  if (j.floor_station_id === s.floor_station_id && !j.station_held_reason) return { ...base, result: 'KEPT', station, why: `${j.job_no} stays at ${s.station_code}.` };
  await tx`update production.floor_job set floor_station_id = ${s.floor_station_id}, station_held_reason = null where floor_job_id = ${jobId}`;
  const moved = j.floor_station_id !== null && j.floor_station_id !== s.floor_station_id && current !== null;
  await stationEvent(tx, {
    kind: moved ? 'JOB_MOVED' : 'JOB_QUEUED', stationId: s.floor_station_id, jobId, stage, from: current ? j.floor_station_id : null, to: s.floor_station_id,
    suggested: s.floor_station_id, reason: prefix + choice.why, bySystem: true, actor,
  });
  return { ...base, result: 'STATION', station, why: choice.why };
}
