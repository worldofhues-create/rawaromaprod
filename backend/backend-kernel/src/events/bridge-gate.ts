/**
 * BR-3, BR-4, BR-5: bridge types RAC OS has BUILT a receiver for (alembic lane/p1-f 2b3797613) but has not
 * yet DEPLOYED. RAC OS refuses a type it does not know as permanent (400), so a row queued for one of these
 * before RAC OS production accepts it parks on the integrations screen -- and, worse, holds every later
 * event for the same aggregate behind it (relay.service.ts sends an aggregate strictly in order), so one
 * ProductionRequirementBlocked would stall that requirement's ProductionScheduled. Hence the gate is at
 * EMIT time, not at send time: nothing is queued while a type is off.
 *
 * OFF by default. Turned on per type, or all at once, by the environment of the process that emits
 * (api and worker):
 *
 *   RAWPROD_BRIDGE_SEND=ProductionRequirementBlocked,ProductionRequirementUnblocked   (a list)
 *   RAWPROD_BRIDGE_SEND=all                                                           (every type below)
 *
 * The release that follows RAC OS's deploy takes the types off BRIDGE_TYPES_AWAITING_RAC_OS, which turns
 * them on with no setting, and deletes the variable. A type not on the list is always on: this gate
 * never stops a type RAC OS production already accepts. Read at each call, so a test or a restart with a
 * new environment needs nothing else.
 */
export const BRIDGE_SEND_ENV = 'RAWPROD_BRIDGE_SEND';

export const BRIDGE_TYPES_AWAITING_RAC_OS: readonly string[] = [
  'ProductionRequirementBlocked',
  'ProductionRequirementUnblocked',
  'ProductionEtaChanged',
  'procurement.debit_note.raised',
  'procurement.vendor_credit.qc_rejected',
  'production.station.reached', // FOUR-STATIONS: RAC OS lane/four-stations (migration 2300)
];

/** Whether a bridge event of `type` may be queued now. */
export function bridgeSendOn(type: string, env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  if (!BRIDGE_TYPES_AWAITING_RAC_OS.includes(type)) return true;
  const on = (env[BRIDGE_SEND_ENV] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  return on.includes('all') || on.includes(type);
}

/**
 * Station `blend` of `production.station.reached`, a VALUE RAW OS has to learn, not a type. A RAW OS that already
 * accepts the type but knows only the first four stations refuses `blend` for good, so it has a name of its own:
 *
 *   RAWPROD_BRIDGE_SEND=production.station.reached,production.station.reached:blend
 *
 * `all` and the type alone do NOT turn it on: production may already run with either, and this release must
 * not start sending a station the other side cannot read. Blends that ended while it was off are sent once on.
 */
export const BLEND_STATION_SEND = 'production.station.reached:blend';

/** Whether the `blend` station may be queued now (the type itself must be on too: bridgeSendOn). */
export function blendStationSendOn(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return (env[BRIDGE_SEND_ENV] ?? '').split(',').map((s) => s.trim()).includes(BLEND_STATION_SEND);
}

/** Whether any awaiting type is on (lets a sweep that only feeds gated types skip its work entirely). */
export function anyBridgeSendOn(types: readonly string[], env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return types.some((t) => bridgeSendOn(t, env));
}
