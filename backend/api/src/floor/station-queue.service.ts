/**
 * E090, E283: the supervisor's side of the station queue (station-queue.ts holds the rule).
 *
 *   addStation       a station in one stage, with what it can do. Jobs of that stage that are held,
 *                    or queued by stage because no station existed, are placed on it at once.
 *   setUnavailable   a reason is required. The station is marked first, in its own transaction; then
 *                    each job queued at it is replanned in its own transaction: moved to an eligible
 *                    station of the same stage and capability, steps kept, or held with the reason.
 *                    Marking an unavailable station again re-runs the replan for anything still on it
 *                    (so a replan cut short by a restart is finished by the next call), with no second
 *                    status row.
 *   setAvailable     back in service; held jobs of its stage are placed, oldest first.
 *   overrideStation  a person moves a job to another station of its stage, with a reason. The station
 *                    must be available and able to do what the job needs: an override is a choice
 *                    among eligible stations, never a way round them. The system's own choice is
 *                    recorded beside it.
 *   setNeeds         what a job needs of a station at a stage; a job at that stage is re-placed when
 *                    its station can no longer do it.
 *   jobStation       the job's station, the system's suggestion, every station of the stage with why
 *                    it can or cannot take the job, and the job's station history.
 *   board            production station by station: each station with its status, reason and queue
 *                    in the floor queue's own order, the held jobs of each stage, and the jobs of a
 *                    stage with no stations. FA-14: and the day's staffing (shift-staffing.ts), so a
 *                    floor planned too thin is said before a batch is stuck at mix.
 *   setMinPeople     FA-14: the people a station needs, a supervisor's setting (null = not set).
 *
 * Job numbers, station codes and reasons only: no material, floor code, weight or share.
 */
import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { Sql } from 'postgres';
import { PG_CLIENT, type AuthPrincipal } from '@core/backend-kernel';
import { uuidv7 } from '@core/data-kernel';
import { FloorQueueService } from './floor-queue.service.js';
import { awayTodaySql } from './mixer-attendance.js';
import { STAGE_ROLE, shiftStaffing, type Eligible } from './shift-staffing.js';
import {
  STAGE_WORD, STATION_STAGES, cannotTake, capability, chooseStation, isStage, lockStage, needsFor, placeJob, stageLoad, stationEvent,
  type Placement, type StationRow, type StationStage,
} from './station-queue.js';

const text = (v: unknown, max: number) => String(v ?? '').trim().slice(0, max);

function caps(v: unknown): string[] {
  if (v == null) return [];
  if (!Array.isArray(v)) throw new BadRequestException('Capabilities are a list, e.g. ["heated", "large_vessel"].');
  const out: string[] = [];
  for (const x of v) {
    const c = capability(x);
    if (!c) throw new BadRequestException(`"${String(x).slice(0, 40)}" is not a capability: letters, digits, _ . -, at most 40.`);
    out.push(c);
  }
  return [...new Set(out)].sort();
}

const view = (s: StationRow & { queued?: number }) => ({
  floorStationId: s.floor_station_id, code: s.station_code, name: s.name, stage: s.stage, capabilities: s.capabilities,
  status: s.status, reason: s.status_reason, minPeople: s.min_people ?? null, ...(s.queued !== undefined ? { queued: s.queued } : {}),
});

/** FA-14: a station's minimum people as entered: null/'' clears it (not set); else a whole number 1-50. */
function minPeopleOf(v: unknown): number | null {
  if (v === null || v === undefined || (typeof v === 'string' && v.trim() === '')) return null;
  const n = typeof v === 'number' ? v : Number(String(v).trim());
  if (!Number.isInteger(n)) throw new BadRequestException('The minimum people is a whole number, e.g. 2, or empty for not set.');
  if (n < 1 || n > 50) throw new BadRequestException('The minimum people is at least 1 and at most 50; leave it empty for not set.');
  return n;
}

@Injectable()
export class StationQueueService {
  constructor(
    @Inject(PG_CLIENT) private readonly sql: Sql,
    private readonly queue: FloorQueueService,
  ) {}

  private async station(id: string): Promise<StationRow> {
    const [s] = await this.sql<StationRow[]>`
      select floor_station_id::text, station_code, name, stage, capabilities, status, status_reason, min_people from production.floor_station where floor_station_id = ${id}`;
    if (!s) throw new NotFoundException('No such station.');
    return s;
  }

  /** One job's placement in its own transaction, job row first. */
  private placeOne(jobId: string, actor: string | null, opts: { cause?: string; keepIfEligible?: boolean }): Promise<Placement> {
    return this.sql.begin((tx) => placeJob(tx, jobId, actor, opts));
  }

  /** Jobs of a stage with no station: held, or queued by stage while it had none. Oldest first. */
  private async unplaced(stage: StationStage): Promise<string[]> {
    const rows = await this.sql<{ id: string }[]>`
      select fj.floor_job_id::text as id from production.floor_job fj
        left join production.floor_station s on s.floor_station_id = fj.floor_station_id
       where fj.stage = ${stage} and (fj.floor_station_id is null or s.stage is distinct from fj.stage)
       order by fj.expedite desc, fj.created_dt, fj.floor_job_id`;
    return rows.map((r) => r.id);
  }

  private async placeAll(ids: string[], actor: string, cause: string) {
    const placed: Placement[] = [];
    for (const id of ids) placed.push(await this.placeOne(id, actor, { cause }));
    return {
      queued: placed.filter((p) => p.result === 'STATION').map((p) => ({ floorJobId: p.floorJobId, jobNo: p.jobNo, station: p.station!.code, why: p.why })),
      held: placed.filter((p) => p.result === 'HELD').map((p) => ({ floorJobId: p.floorJobId, jobNo: p.jobNo, reason: p.why })),
    };
  }

  async list() {
    const out = [];
    for (const stage of STATION_STAGES) out.push(...(await stageLoad(this.sql, stage, null)).map(view));
    return { items: out };
  }

  async addStation(body: { code?: unknown; name?: unknown; stage?: unknown; capabilities?: unknown; minPeople?: unknown }, p: AuthPrincipal) {
    const code = text(body.code, 40).toUpperCase();
    if (!/^[A-Z0-9][A-Z0-9_.-]{0,39}$/.test(code)) throw new BadRequestException('Give the station a short code, e.g. MIX-2: letters, digits, _ . -.');
    const name = text(body.name, 120) || code;
    const stage = text(body.stage, 12).toUpperCase();
    if (!isStage(stage)) throw new BadRequestException('A station works one stage: PICK, VERIFY or MIX.');
    const capabilities = caps(body.capabilities);
    const minPeople = minPeopleOf(body.minPeople);
    const id = uuidv7();
    await this.sql.begin(async (tx) => {
      await lockStage(tx, stage);
      const [dup] = await tx`select 1 from production.floor_station where station_code = ${code}`;
      if (dup) throw new ConflictException(`There is already a station ${code}.`);
      await tx`insert into production.floor_station (floor_station_id, station_code, name, stage, capabilities, created_by, min_people, min_people_by, min_people_dt)
        values (${id}, ${code}, ${name}, ${stage}, ${capabilities}::text[], ${p.userId}, ${minPeople}, ${minPeople == null ? null : p.userId}, ${minPeople == null ? null : new Date().toISOString()}::timestamptz)`;
      await stationEvent(tx, { kind: 'STATION_ADDED', stationId: id, stage, reason: `${code} added to ${STAGE_WORD[stage]}${capabilities.length ? `, can do ${capabilities.join(', ')}` : ''}.`, bySystem: false, actor: p.userId });
    });
    const placed = await this.placeAll(await this.unplaced(stage), p.userId, `${code} was added.`);
    return { station: view(await this.station(id)), ...placed };
  }

  /** FA-14: how many people this station needs, entered by a supervisor. null/'' = minimum not set. */
  async setMinPeople(id: string, body: { minPeople?: unknown }, p: AuthPrincipal) {
    const minPeople = minPeopleOf(body.minPeople);
    await this.station(id);
    await this.sql`update production.floor_station set min_people = ${minPeople}, min_people_by = ${p.userId}, min_people_dt = clock_timestamp() where floor_station_id = ${id}`;
    return { station: view(await this.station(id)), staffing: await this.staffing() };
  }

  /** FA-14: today's staffing against the stations' minimums (shift-staffing.ts holds the rule). */
  async staffing() {
    const stations = await this.sql<{ code: string; stage: StationStage; status: 'AVAILABLE' | 'UNAVAILABLE'; min_people: number | null }[]>`
      select station_code as code, stage, status, min_people from production.floor_station order by station_code`;
    // Eligible: the same rule the mixer suggestion reads (active, holds the role, not marked away today).
    const people = await this.sql<{ role: string; id: string }[]>`
      select distinct lower(r.role_code) as role, u.user_id::text as id
        from iam.user_master u join iam.user_role_mapping urm on urm.user_id = u.user_id
        join iam.role_master r on r.role_id = urm.role_id
       where lower(r.role_code) in ${this.sql(Object.values(STAGE_ROLE))}
         and coalesce(u.is_active, true) and upper(coalesce(u.status, 'ACTIVE')) = 'ACTIVE'
         and coalesce(urm.status, 'ACTIVE') <> 'INACTIVE'
         and not ${this.sql.unsafe(awayTodaySql('u.user_id'))}`;
    const eligible: Eligible = { PICK: [], VERIFY: [], MIX: [] };
    for (const stage of STATION_STAGES) eligible[stage] = people.filter((x) => x.role === STAGE_ROLE[stage]).map((x) => x.id);
    const [open] = await this.sql<{ n: number }[]>`select count(*)::int as n from production.floor_job where stage <> 'DONE'`;
    return shiftStaffing(stations.map((s) => ({ code: s.code, stage: s.stage, status: s.status, minPeople: s.min_people })), eligible, open?.n ?? 0);
  }

  async setUnavailable(id: string, body: { reason?: unknown }, p: AuthPrincipal) {
    const reason = text(body.reason, 500);
    if (reason.length < 3) throw new BadRequestException('Say why the station is unavailable (what is wrong, and until when if you know).');
    const s = await this.station(id);
    let already = false;
    await this.sql.begin(async (tx) => {
      await lockStage(tx, s.stage);
      const [cur] = await tx<{ status: string }[]>`select status from production.floor_station where floor_station_id = ${id} for update`;
      if (cur!.status === 'UNAVAILABLE') { already = true; return; }
      await tx`update production.floor_station set status = 'UNAVAILABLE', status_reason = ${reason}, status_by = ${p.userId}, status_dt = clock_timestamp() where floor_station_id = ${id}`;
      await stationEvent(tx, { kind: 'STATION_UNAVAILABLE', stationId: id, stage: s.stage, reason, bySystem: false, actor: p.userId });
    });
    const now = await this.station(id);
    const jobs = await this.sql<{ id: string }[]>`
      select floor_job_id::text as id from production.floor_job where floor_station_id = ${id} and stage = ${s.stage}
       order by expedite desc, created_dt, floor_job_id`;
    const moved: Array<{ floorJobId: string; jobNo: string; to: string; why: string }> = [];
    const held: Array<{ floorJobId: string; jobNo: string; reason: string }> = [];
    for (const j of jobs) {
      const r = await this.placeOne(j.id, p.userId, { cause: `${s.station_code} is unavailable: ${now.status_reason}.` });
      if (r.result === 'STATION') moved.push({ floorJobId: r.floorJobId, jobNo: r.jobNo, to: r.station!.code, why: r.why });
      else if (r.result === 'HELD') held.push({ floorJobId: r.floorJobId, jobNo: r.jobNo, reason: r.why });
    }
    return { station: view(now), alreadyUnavailable: already, moved, held };
  }

  async setAvailable(id: string, body: { reason?: unknown }, p: AuthPrincipal) {
    const note = text(body.reason, 500);
    const s = await this.station(id);
    await this.sql.begin(async (tx) => {
      await lockStage(tx, s.stage);
      const [cur] = await tx<{ status: string }[]>`select status from production.floor_station where floor_station_id = ${id} for update`;
      if (cur!.status === 'AVAILABLE') throw new ConflictException(`${s.station_code} is already available.`);
      await tx`update production.floor_station set status = 'AVAILABLE', status_reason = null, status_by = ${p.userId}, status_dt = clock_timestamp() where floor_station_id = ${id}`;
      await stationEvent(tx, { kind: 'STATION_AVAILABLE', stationId: id, stage: s.stage, reason: note || `${s.station_code} is back in service.`, bySystem: false, actor: p.userId });
    });
    const placed = await this.placeAll(await this.unplaced(s.stage), p.userId, `${s.station_code} is available again.`);
    return { station: view(await this.station(id)), ...placed };
  }

  async overrideStation(jobId: string, body: { stationId?: unknown; reason?: unknown }, p: AuthPrincipal) {
    const reason = text(body.reason, 500);
    if (reason.length < 3) throw new BadRequestException('Say why this job goes to another station than the one the system chose.');
    const to = text(body.stationId, 36);
    if (!/^[0-9a-f-]{36}$/i.test(to)) throw new BadRequestException('Choose the station.');
    return this.sql.begin(async (tx) => {
      const [j] = await tx<{ job_no: string; stage: string; floor_station_id: string | null; station_needs: unknown }[]>`
        select job_no, stage, floor_station_id::text, station_needs from production.floor_job where floor_job_id = ${jobId} for update`;
      if (!j) throw new NotFoundException('No such floor job.');
      if (!isStage(j.stage)) throw new ConflictException(`${j.job_no} is finished.`);
      await lockStage(tx, j.stage);
      const stations = await stageLoad(tx, j.stage, jobId);
      const target = stations.find((s) => s.floor_station_id === to);
      if (!target) throw new ConflictException(`That station is not a ${STAGE_WORD[j.stage]} station, and ${j.job_no} is at ${STAGE_WORD[j.stage]}.`);
      const needs = needsFor(j.station_needs, j.stage);
      const no = cannotTake(target, j.stage, needs);
      if (no) throw new ConflictException(no);
      if (j.floor_station_id === to) throw new ConflictException(`${j.job_no} is already at ${target.station_code}.`);
      const sys = chooseStation(stations, j.stage, needs, j.job_no);
      const suggested = sys.mode === 'STATION' ? sys.station : null;
      await tx`update production.floor_job set floor_station_id = ${to}, station_held_reason = null where floor_job_id = ${jobId}`;
      const from = stations.find((s) => s.floor_station_id === j.floor_station_id) ?? null;
      await stationEvent(tx, {
        kind: 'JOB_OVERRIDE', stationId: to, jobId, stage: j.stage, from: from?.floor_station_id ?? null, to, suggested: suggested?.floor_station_id ?? null,
        reason: `${reason} (the system's choice was ${suggested ? suggested.station_code : 'none'})`, bySystem: false, actor: p.userId,
      });
      return { floorJobId: jobId, jobNo: j.job_no, stage: j.stage, station: target.station_code, from: from?.station_code ?? null, systemChoice: suggested?.station_code ?? null, reason };
    });
  }

  async setNeeds(jobId: string, body: { stage?: unknown; capabilities?: unknown }, p: AuthPrincipal) {
    const stage = text(body.stage, 12).toUpperCase();
    if (!isStage(stage)) throw new BadRequestException('Name the stage these needs are for: PICK, VERIFY or MIX.');
    const want = caps(body.capabilities);
    return this.sql.begin(async (tx) => {
      const [j] = await tx<{ job_no: string; stage: string; station_needs: Record<string, unknown> | null }[]>`
        select job_no, stage, station_needs from production.floor_job where floor_job_id = ${jobId} for update`;
      if (!j) throw new NotFoundException('No such floor job.');
      if (j.stage === 'DONE') throw new ConflictException(`${j.job_no} is finished.`);
      const next = { ...(j.station_needs ?? {}), [stage]: want };
      if (!want.length) delete (next as Record<string, unknown>)[stage];
      await tx`update production.floor_job set station_needs = ${JSON.stringify(next)}::text::jsonb where floor_job_id = ${jobId}`;
      await stationEvent(tx, { kind: 'JOB_NEEDS', jobId, stage, reason: want.length ? `At ${STAGE_WORD[stage]}, ${j.job_no} needs ${want.join(' and ')}.` : `At ${STAGE_WORD[stage]}, ${j.job_no} needs nothing in particular.`, bySystem: false, actor: p.userId });
      const placed = j.stage === stage ? await placeJob(tx, jobId, p.userId, { cause: `${j.job_no}'s needs changed.`, keepIfEligible: true }) : null;
      return { floorJobId: jobId, jobNo: j.job_no, stage, needs: want, placement: placed ? { result: placed.result, station: placed.station?.code ?? null, why: placed.why } : null };
    });
  }

  async jobStation(jobId: string) {
    const [j] = await this.sql<{ job_no: string; stage: string; floor_station_id: string | null; station_needs: unknown; station_held_reason: string | null }[]>`
      select job_no, stage, floor_station_id::text, station_needs, station_held_reason from production.floor_job where floor_job_id = ${jobId}`;
    if (!j) throw new NotFoundException('No such floor job.');
    const history = await this.sql<{ kind: string; at: string; reason: string; by_system: boolean; actor: string | null; person: string | null; from_code: string | null; to_code: string | null; stage: string | null }[]>`
      select e.kind, e.at::text, e.reason, e.by_system, e.actor, u.user_name as person, f.station_code as from_code, t.station_code as to_code, e.stage
        from production.floor_station_event e
        left join production.floor_station f on f.floor_station_id = e.from_station_id
        left join production.floor_station t on t.floor_station_id = e.to_station_id
        left join iam.user_master u on u.user_id::text = e.actor
       where e.floor_job_id = ${jobId} order by e.at, e.floor_station_event_id`;
    const events = history.map((h) => ({ kind: h.kind, at: h.at, stage: h.stage, from: h.from_code, to: h.to_code, reason: h.reason, decidedBy: h.by_system ? 'system' : 'person', actor: h.actor, actorName: h.person }));
    const needs = isStage(j.stage) ? needsFor(j.station_needs, j.stage) : [];
    if (!isStage(j.stage)) return { floorJobId: jobId, jobNo: j.job_no, stage: j.stage, station: null, held: null, needs, suggested: null, stations: [], history: events };
    const stations = await stageLoad(this.sql, j.stage, jobId);
    const sys = chooseStation(stations, j.stage, needs, j.job_no);
    const cur = stations.find((s) => s.floor_station_id === j.floor_station_id) ?? null;
    return {
      floorJobId: jobId, jobNo: j.job_no, stage: j.stage,
      station: cur ? view(cur) : null,
      held: j.station_held_reason,
      needs,
      suggested: sys.mode === 'STATION' ? { ...view(sys.station), why: sys.why } : null,
      stations: stations.map((s) => ({ ...view(s), cannot: cannotTake(s, j.stage, needs) })),
      history: events,
    };
  }

  /** Production, station by station, in the floor queue's own order. */
  async board() {
    const q = await this.queue.queue(null);
    const at = await this.sql<{ id: string; station: string | null; held: string | null }[]>`
      select floor_job_id::text as id, floor_station_id::text as station, station_held_reason as held from production.floor_job where stage <> 'DONE'`;
    const where = new Map(at.map((r) => [r.id, r]));
    const stages = [];
    for (const stage of STATION_STAGES) {
      const stations = await stageLoad(this.sql, stage, null);
      const items = q.items.filter((i) => i.stage === stage);
      const card = (i: (typeof items)[number]) => ({ floorJobId: i.floorJobId, jobNo: i.jobNo, orderRef: i.orderRef, ready: i.ready, waitingOn: i.waitingOn, priority: i.priority, why: i.why, stopped: i.stopped ?? null });
      const ids = new Set(stations.map((s) => s.floor_station_id));
      stages.push({
        stage,
        stations: stations.map((s) => {
          const mine = items.filter((i) => where.get(i.floorJobId)?.station === s.floor_station_id);
          const next = mine.find((i) => i.ready && i.priority !== 'HOLD' && !i.stopped) ?? null;
          return { ...view(s), next: next ? { floorJobId: next.floorJobId, jobNo: next.jobNo, why: next.why } : null, jobs: mine.map((i, n) => ({ position: n + 1, ...card(i) })) };
        }),
        held: items.filter((i) => where.get(i.floorJobId)?.held).map((i) => ({ ...card(i), reason: where.get(i.floorJobId)!.held })),
        /** a stage with no station set up queues by stage, as before */
        byStage: stations.length ? [] : items.map(card),
        unplaced: stations.length ? items.filter((i) => { const w = where.get(i.floorJobId); return !w?.held && !(w?.station && ids.has(w.station)); }).map(card) : [],
      });
    }
    return { stages, staffing: await this.staffing() };
  }
}
