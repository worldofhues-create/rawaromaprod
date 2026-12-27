/**
 * DevicesService (lane pf-c, plan section 2) — the device registry: label printers (through the
 * print agent), TV displays, kiosk tablets and scales, each bound to ONE station.
 *
 *   create        Admin -> Platform -> Devices -> Add device. Returns a 6-digit code (and the page
 *                 draws it as a QR) valid for 10 minutes. Only the code's sha-256 is stored.
 *   pair          the device sends the code and receives its station-scoped token, once. Pairing
 *                 again (a new code) revokes the old token. The token is NOT a user login: a
 *                 paired kiosk shows its station's screen, and a person still signs in to act.
 *   authenticate  token -> device; a revoked token or device is refused at once.
 *   heartbeat     every 60 s; marks the device seen and clears its offline alert.
 *   sweepOffline  a device silent for OFFLINE_AFTER_MS is marked offline and raises an alert at
 *                 its station (the worker runs this; the TV and the station screens show it).
 *   revoke        instant: the device, its tokens and any open code stop working.
 *
 * Wrong pairing codes are throttled (a 6-digit code is only safe because there are few tries).
 */
import { BadRequestException, ConflictException, HttpException, HttpStatus, Inject, Injectable, NotFoundException, Optional, UnauthorizedException } from '@nestjs/common';
import { PG_CLIENT, askedBlendMinutes, type AuthPrincipal } from '@core/backend-kernel';
import { uuidv7 } from '@core/data-kernel';
import type { Sql } from 'postgres';
import { clearAlert, openAlerts, raiseAlert } from './floor-alerts.js';
import { FLOOR_CLOCK } from './floor.tokens.js';
import { scaleConfig } from './scale.service.js';
import { iso, newDeviceToken, sha256, sixDigitCode, systemClock, text, type Clock } from './floor-util.js';

// FLOOR-TEMP-1: temp_sensor -- a thermometer / data logger that pairs like a scale and posts readings
// for the one zone its config names (POST /v1/device-agent/temperature-readings).
export { DEVICE_KINDS } from './devices.types.js';
export type { DeviceKind, PairedDevice } from './devices.types.js';
import { DEVICE_KINDS, type DeviceKind, type PairedDevice } from './devices.types.js';
/** SCAN-4: what a scanner can be recorded as reading (the BarcodeDetector names, so one vocabulary). */
export const SYMBOLOGIES = ['qr_code', 'code_128', 'code_39', 'code_93', 'ean_13', 'ean_8', 'upc_a', 'upc_e', 'itf', 'codabar', 'data_matrix', 'pdf417', 'aztec'] as const;
/** A wedge / Bluetooth scanner types into the station's screen: nothing to pair, no heartbeat. */
const UNPAIRED: readonly string[] = ['scanner', 'blending_machine'];
/** The code on the machine's own label. Kept short and opaque so it prints as a barcode and can be typed. */
const MACHINE_CODE = /^[A-Z0-9][A-Z0-9-]{1,19}$/;
function scannerConfig(config: Record<string, unknown>): Record<string, unknown> {
  const s = config.symbologies;
  if (!Array.isArray(s) || !s.length) throw new BadRequestException(`A scanner needs its symbologies: one or more of ${SYMBOLOGIES.join(', ')}.`);
  const bad = s.filter((x) => !(SYMBOLOGIES as readonly string[]).includes(String(x)));
  if (bad.length) throw new BadRequestException(`Unknown symbology ${bad.join(', ')}. Use ${SYMBOLOGIES.join(', ')}.`);
  return { ...config, symbologies: [...new Set(s.map(String))] };
}
export const PAIRING_TTL_MS = 10 * 60 * 1000;
/** Heartbeat is every 60 s; two missed beats make a device offline. */
// FLOOR-FIX-6: plan §1.4, offline after 60 s without a heartbeat (was 2 min). Senders beat every
// 15-20 s so one late beat on a slow network does not flap a device offline.
export const OFFLINE_AFTER_MS = 60 * 1000;
/** Wrong codes allowed per minute, across all callers, before pairing pauses for the minute. */
export const PAIR_FAILS_PER_MINUTE = 20;

export interface PairingCode { code: string; expiresAt: string; validMinutes: number }


const KIND_WORD: Record<DeviceKind, string> = { label_printer: 'Printer', display: 'Display', kiosk: 'Kiosk', scale: 'Scale', scanner: 'Scanner', temp_sensor: 'Temperature sensor', blending_machine: 'Blending machine' };

@Injectable()
export class DevicesService {
  private failWindowStart = 0;
  private failCount = 0;

  constructor(
    @Inject(PG_CLIENT) private readonly sql: Sql,
    @Optional() @Inject(FLOOR_CLOCK) clock?: Clock,
  ) {
    this.clock = clock ?? systemClock;
  }
  private readonly clock: Clock;

  /** A scanner (SCAN-4) is recorded, not paired: pairing is null. Every other kind gets a code. */
  async create(body: { kind: 'scanner' } & Record<string, unknown>, principal: AuthPrincipal): Promise<{ device: ReturnType<DevicesService['shape']>; pairing: null }>;
  async create(body: Record<string, unknown>, principal: AuthPrincipal): Promise<{ device: ReturnType<DevicesService['shape']>; pairing: PairingCode }>;
  async create(body: Record<string, unknown>, principal: AuthPrincipal): Promise<{ device: ReturnType<DevicesService['shape']>; pairing: PairingCode | null }> {
    const kind = String(body.kind ?? '') as DeviceKind;
    if (!DEVICE_KINDS.includes(kind)) throw new BadRequestException(`kind must be one of ${DEVICE_KINDS.join(', ')}.`);
    const station = text(body, 'station', 80)!;
    const name = text(body, 'name', 120)!;
    const site = text(body, 'site', 80, false);
    let config = body.config && typeof body.config === 'object' && !Array.isArray(body.config) ? (body.config as Record<string, unknown>) : {};
    if (kind === 'scanner') config = scannerConfig(config);
    if (kind === 'scale') config = scaleConfig(config); // FLOOR-FIX-4: category precision default
    if (kind === 'temp_sensor') config = await this.sensorConfig(config);
    if (kind === 'blending_machine') config = await this.machineConfig(config);
    if (JSON.stringify(config).length > 4000) throw new BadRequestException('config is too large.');
    const deviceId = uuidv7();
    const unpaired = UNPAIRED.includes(kind);
    const now = this.clock();
    const [row] = await this.sql`
      insert into platform.device_master (device_id, kind, station, site, name, status, config, created_by, created_at, updated_at)
      values (${deviceId}::uuid, ${kind}, ${station}, ${site}, ${name}, ${unpaired ? 'active' : 'pending'}, ${JSON.stringify(config)}::text::jsonb, ${principal.userId}::uuid,
              ${now.toISOString()}::timestamptz, ${now.toISOString()}::timestamptz)
      returning *`;
    const pairing = unpaired ? null : await this.issueCode(deviceId, principal);
    return { device: this.shape(row!), pairing };
  }

  /** FLOOR-TEMP-1: a sensor serves exactly one zone, and a zone has at most one live sensor. */
  private async sensorConfig(config: Record<string, unknown>, self: string | null = null): Promise<Record<string, unknown>> {
    // By id, or by the zone code the Devices form types.
    const ref = String(config.zoneId ?? config.zoneCode ?? '').trim();
    if (!ref) throw new BadRequestException('A temperature sensor names the zone it reads (its zone code).');
    const [z] = /^[0-9a-f-]{36}$/i.test(ref)
      ? await this.sql`select zone_id::text, zone_code from quality.storage_zone where zone_id = ${ref}::uuid and status = 'ACTIVE'`
      : await this.sql`select zone_id::text, zone_code from quality.storage_zone where zone_code = ${ref.toUpperCase()} and status = 'ACTIVE'`;
    if (!z) throw new BadRequestException(`No zone ${ref} in use. Set the zone up on the Temperatures screen first.`);
    const zoneId = String(z.zone_id);
    const [other] = await this.sql`select name from platform.device_master where kind = 'temp_sensor' and status <> 'revoked' and config->>'zoneId' = ${zoneId} and device_id::text <> ${self ?? ''}`;
    if (other) throw new ConflictException(`Zone ${z.zone_code} already has a sensor (${other.name}). Revoke it first.`);
    return { zoneId };
  }

  /** A blending machine: the code on its label, the largest batch it takes, and whether it is in use. */
  private async machineConfig(config: Record<string, unknown>, self: string | null = null): Promise<Record<string, unknown>> {
    const code = String(config.code ?? '').trim().toUpperCase();
    if (!MACHINE_CODE.test(code)) throw new BadRequestException('Give the machine a code of 2 to 20 letters, numbers and dashes, for example BM-1. It goes on its label.');
    const maxBatchMg = config.maxBatchMg;
    if (typeof maxBatchMg !== 'number' || !Number.isSafeInteger(maxBatchMg) || maxBatchMg <= 0) throw new BadRequestException('Say the largest batch the machine takes, in kilograms.');
    const [other] = await this.sql`select name from platform.device_master where kind = 'blending_machine' and status <> 'revoked' and upper(config->>'code') = ${code} and device_id::text <> ${self ?? ''}`;
    if (other) throw new ConflictException(`${code} is already the code of another machine (${other.name}). Use a different one.`);
    // FLOOR-KIOSK: how long this machine blends, when the plant knows it. Optional: the Blend screen offers it
    // as the time already chosen, and the worker may change it there.
    const minutes = config.minutes === undefined || config.minutes === null || config.minutes === '' ? null : askedBlendMinutes(config.minutes);
    if (config.minutes !== undefined && config.minutes !== null && config.minutes !== '' && minutes === null) throw new BadRequestException('The blending time is a whole number of minutes, for example 15. Leave it empty if the machine has no time of its own.');
    return { code, maxBatchMg, outOfUse: config.outOfUse === true, ...(minutes === null ? {} : { minutes }) };
  }

  /** A fresh code for a device (re-pair, or the first code expired). Older open codes stop working. */
  async newPairingCode(deviceId: string, principal: AuthPrincipal) {
    const [dev] = await this.sql`select status, kind from platform.device_master where device_id = ${deviceId}::uuid`;
    if (!dev) throw new NotFoundException('That device was not found.');
    if (UNPAIRED.includes(String(dev.kind))) throw new ConflictException(dev.kind === 'scanner' ? 'A scanner is not paired: it types into the station screen it is plugged into.' : 'A blending machine is not paired: print its label and scan that at the Blend station.');
    if (dev.status === 'revoked') throw new ConflictException('That device was revoked. Add it again to pair it.');
    return this.issueCode(deviceId, principal);
  }

  private async issueCode(deviceId: string, principal: AuthPrincipal): Promise<PairingCode> {
    const now = this.clock();
    const expiresAt = new Date(now.getTime() + PAIRING_TTL_MS);
    await this.sql`update platform.device_pairing set used_at = ${now.toISOString()}::timestamptz where device_id = ${deviceId}::uuid and used_at is null`;
    // A collision with another device's OPEN code is astronomically rare but would make a code
    // ambiguous; the partial unique index refuses it, and we draw again.
    for (let i = 0; i < 5; i++) {
      const code = sixDigitCode();
      try {
        await this.sql`
          insert into platform.device_pairing (pairing_id, device_id, code_hash, expires_at, created_by, created_at)
          values (${uuidv7()}::uuid, ${deviceId}::uuid, ${sha256(code)}, ${expiresAt.toISOString()}::timestamptz, ${principal.userId}::uuid, ${now.toISOString()}::timestamptz)`;
        return { code, expiresAt: expiresAt.toISOString(), validMinutes: PAIRING_TTL_MS / 60000 };
      } catch (e) {
        if ((e as { code?: string }).code !== '23505') throw e;
      }
    }
    throw new ConflictException('Could not issue a pairing code. Try again.');
  }

  async pair(code: unknown, info?: Record<string, unknown>) {
    const c = typeof code === 'string' ? code.trim() : '';
    if (!/^\d{6}$/.test(c)) throw new BadRequestException('The pairing code is 6 digits.');
    this.checkThrottle();
    const now = this.clock();
    return this.sql.begin(async (tx) => {
      const [p] = await tx`
        select dp.pairing_id, dp.device_id, dp.expires_at > ${now.toISOString()}::timestamptz as fresh, dm.status
          from platform.device_pairing dp
          join platform.device_master dm on dm.device_id = dp.device_id
         where dp.code_hash = ${sha256(c)} and dp.used_at is null
         for update of dp`;
      if (!p || !p.fresh || p.status === 'revoked') {
        this.noteFailure();
        throw new UnauthorizedException('That pairing code is not valid. Codes last 10 minutes and work once; ask for a new one.');
      }
      await tx`update platform.device_pairing set used_at = ${now.toISOString()}::timestamptz where pairing_id = ${p.pairing_id}::uuid`;
      await tx`update platform.device_token set revoked_at = ${now.toISOString()}::timestamptz where device_id = ${p.device_id}::uuid and revoked_at is null`;
      const [dev] = await tx`
        update platform.device_master
           set status = 'active', paired_at = ${now.toISOString()}::timestamptz, last_seen_at = ${now.toISOString()}::timestamptz,
               updated_at = ${now.toISOString()}::timestamptz,
               config = config || ${JSON.stringify({ agent: info && typeof info === 'object' ? JSON.stringify(info).slice(0, 300) : null })}::text::jsonb
         where device_id = ${p.device_id}::uuid
         returning *`;
      const token = newDeviceToken();
      await tx`
        insert into platform.device_token (device_token_id, device_id, station, token_hash, created_at)
        values (${uuidv7()}::uuid, ${p.device_id}::uuid, ${dev!.station}, ${sha256(token)}, ${now.toISOString()}::timestamptz)`;
      return { token, device: this.paired(dev!) };
    });
  }

  async authenticate(token: unknown): Promise<PairedDevice> {
    const t = typeof token === 'string' ? token.trim() : '';
    if (!t.startsWith('rdt_')) throw new UnauthorizedException('This device is not paired.');
    const [row] = await this.sql`
      select dm.*, dt.device_token_id
        from platform.device_token dt
        join platform.device_master dm on dm.device_id = dt.device_id
       where dt.token_hash = ${sha256(t)} and dt.revoked_at is null and dm.status <> 'revoked'`;
    if (!row) throw new UnauthorizedException('This device token is not recognised or was revoked. Pair the device again.');
    await this.sql`update platform.device_token set last_used_at = ${this.clock().toISOString()}::timestamptz where device_token_id = ${row.device_token_id}::uuid`;
    return this.paired(row);
  }

  /** DV-2: the print agent reports its own version and its renderer's (a 16-hex hash) with every beat,
   *  so the devices list shows which PCs run an old agent or an old label template. Anything else that
   *  arrives in those fields is ignored, never stored; a beat with no body is still a beat. */
  async heartbeat(device: PairedDevice, body?: { agentVersion?: unknown; rendererVersion?: unknown }) {
    const now = this.clock();
    const av = typeof body?.agentVersion === 'string' && /^[0-9A-Za-z.+-]{1,40}$/.test(body.agentVersion) ? body.agentVersion : null;
    const rv = typeof body?.rendererVersion === 'string' && /^([0-9a-f]{16}|checkout)$/.test(body.rendererVersion) ? body.rendererVersion : null;
    const versions = { ...(av ? { agentVersion: av } : {}), ...(rv ? { rendererVersion: rv } : {}) };
    await this.sql`
      update platform.device_master
         set last_seen_at = ${now.toISOString()}::timestamptz,
             config = config || ${JSON.stringify(versions)}::text::jsonb,
             status = case when status = 'offline' then 'active' else status end,
             updated_at = ${now.toISOString()}::timestamptz
       where device_id = ${device.deviceId}::uuid and status <> 'revoked'`;
    await clearAlert(this.sql, `device_offline:${device.deviceId}`, now);
    return { ok: true, at: now.toISOString(), nextInSeconds: 60 };
  }

  async sweepOffline() {
    const now = this.clock();
    const cutoff = new Date(now.getTime() - OFFLINE_AFTER_MS).toISOString();
    const gone = await this.sql`
      update platform.device_master
         set status = 'offline', updated_at = ${now.toISOString()}::timestamptz
       where status = 'active' and kind <> all(${UNPAIRED as string[]}::text[]) and coalesce(last_seen_at, paired_at) < ${cutoff}::timestamptz
       returning device_id, kind, station, name`;
    const stillOff = await this.sql`select device_id, kind, station, name from platform.device_master where status = 'offline'`;
    for (const d of stillOff) {
      await raiseAlert(this.sql, {
        kind: 'device_offline',
        station: String(d.station),
        subjectType: 'device',
        subjectId: String(d.device_id),
        title: `${KIND_WORD[d.kind as DeviceKind] ?? 'Device'} offline: ${d.name}`,
        body: d.kind === 'label_printer'
          ? 'Labels for this station are queued. Use browser print, or check the printer and the print agent.'
          : 'No heartbeat for over 2 minutes. Check its power and network.',
        dedupeKey: `device_offline:${d.device_id}`,
      }, now);
    }
    return { offline: gone.map((g) => String(g.device_id)) };
  }

  /**
   * Revoke needs a reason (3-500 characters), kept on the device row so the registry, the audit
   * trail and RAC OS (which asks over the signed bridge) all read the same words. A second revoke
   * of an already revoked device changes nothing and answers with the device as it stands: the
   * first revoke's time, person and reason are the record, and a retried request must not
   * overwrite them.
   */
  async revoke(deviceId: string, principal: AuthPrincipal, body: Record<string, unknown> = {}) {
    const reason = text(body, 'reason', 500)!;
    if (reason.length < 3) throw new BadRequestException('reason must be at least 3 characters.');
    const now = this.clock().toISOString();
    return this.sql.begin(async (tx) => {
      const [was] = await tx`select * from platform.device_master where device_id = ${deviceId}::uuid for update`;
      if (!was) throw new NotFoundException('That device was not found.');
      if (was.status === 'revoked') return this.shape(was);
      if (was.kind === 'blending_machine') {
        const [held] = await tx`select j.batch_no from production.floor_blend b left join production.floor_job j on j.floor_job_id = b.floor_job_id where b.machine_id = ${deviceId}::uuid and b.ended_at is null`;
        if (held) throw new ConflictException(`${was.name} is holding ${held.batch_no ?? 'a batch'}. End that blend first.`);
      }
      const [dev] = await tx`
        update platform.device_master set status = 'revoked', revoked_at = ${now}::timestamptz, revoked_by = ${principal.userId}::uuid,
               revoked_reason = ${reason}, updated_at = ${now}::timestamptz
         where device_id = ${deviceId}::uuid returning *`;
      await tx`update platform.device_token set revoked_at = ${now}::timestamptz where device_id = ${deviceId}::uuid and revoked_at is null`;
      await tx`update platform.device_pairing set used_at = ${now}::timestamptz where device_id = ${deviceId}::uuid and used_at is null`;
      await tx`update platform.floor_alert set cleared_at = ${now}::timestamptz where dedupe_key = ${'device_offline:' + deviceId} and cleared_at is null`;
      return this.shape(dev!);
    });
  }

  async update(deviceId: string, body: Record<string, unknown>) {
    const name = text(body, 'name', 120, false);
    const station = text(body, 'station', 80, false);
    let config = body.config && typeof body.config === 'object' && !Array.isArray(body.config) ? (body.config as Record<string, unknown>) : null;
    if (config) {
      const [k] = await this.sql`select kind from platform.device_master where device_id = ${deviceId}::uuid`;
      if (k?.kind === 'scanner') config = scannerConfig(config);
      if (k?.kind === 'scale') config = scaleConfig(config); // FLOOR-FIX-4: an admin's per-device override
      if (k?.kind === 'blending_machine') config = await this.machineConfig(config, deviceId);
      if (k?.kind === 'temp_sensor') config = await this.sensorConfig(config, deviceId);
    }
    const [dev] = await this.sql`
      update platform.device_master
         set name = coalesce(${name}, name), station = coalesce(${station}, station),
             config = case when ${config ? 'y' : 'n'} = 'y' then ${JSON.stringify(config ?? {})}::text::jsonb else config end,
             updated_at = ${this.clock().toISOString()}::timestamptz
       where device_id = ${deviceId}::uuid and status <> 'revoked'
       returning *`;
    if (!dev) throw new NotFoundException('That device was not found or was revoked.');
    // A device moved to another station keeps no token for the old one.
    if (station) await this.sql`update platform.device_token set station = ${station} where device_id = ${deviceId}::uuid and revoked_at is null`;
    return this.shape(dev);
  }

  async list() {
    const rows = await this.sql`select * from platform.device_master order by station, kind, name`;
    return rows.map((r) => this.shape(r));
  }

  alerts(station?: string | null) {
    return openAlerts(this.sql, station);
  }

  shape(r: Record<string, unknown>) {
    const cfgOf = (x: Record<string, unknown>) => ((typeof x.config === 'string' ? JSON.parse(x.config) : x.config) ?? {}) as Record<string, unknown>;
    const lastSeen = iso(r.last_seen_at);
    const online = UNPAIRED.includes(String(r.kind)) ? r.status === 'active'
      : r.status === 'active' && !!lastSeen && this.clock().getTime() - new Date(lastSeen).getTime() <= OFFLINE_AFTER_MS;
    return {
      deviceId: String(r.device_id),
      kind: r.kind as DeviceKind,
      station: String(r.station),
      site: (r.site as string | null) ?? null,
      name: String(r.name),
      status: String(r.status),
      online,
      config: (typeof r.config === 'string' ? JSON.parse(r.config) : r.config) as Record<string, unknown>,
      // DV-2: what the print agent last reported (null until an agent that reports it has beaten).
      agentVersion: (cfgOf(r).agentVersion as string | undefined) ?? null,
      rendererVersion: (cfgOf(r).rendererVersion as string | undefined) ?? null,
      lastSeenAt: lastSeen,
      pairedAt: iso(r.paired_at),
      revokedAt: iso(r.revoked_at),
      revokedBy: (r.revoked_by as string | null) ?? null,
      revokedReason: (r.revoked_reason as string | null) ?? null,
      createdAt: iso(r.created_at),
    };
  }

  private paired(r: Record<string, unknown>): PairedDevice {
    const s = this.shape(r);
    return { deviceId: s.deviceId, kind: s.kind, station: s.station, name: s.name, config: s.config };
  }

  private checkThrottle() {
    const t = this.clock().getTime();
    if (t - this.failWindowStart > 60_000) { this.failWindowStart = t; this.failCount = 0; }
    if (this.failCount >= PAIR_FAILS_PER_MINUTE) {
      throw new HttpException('Too many wrong pairing codes. Wait a minute and try again.', HttpStatus.TOO_MANY_REQUESTS);
    }
  }
  private noteFailure() {
    this.failCount++;
  }
}
