/**
 * FA-7: the weighing tolerance as rule data, not one environment value.
 *
 * Before this, every floor line and every secure-mixing reading took `WEIGHING_TOLERANCE_PCT` (default
 * 1 %), one number for the whole plant, set where only a deploy can change it. A potent material at
 * 2 g that needs 0.5 %, or a viscous one that cannot be dosed inside 1 %, had no way to say so.
 *
 * The policy `weighing.tolerance` (platform.policy, the Rules screen) answers `{ pct }` per material:
 *   - its rules match `material_family` (the floor-code family), `material_code` (the floor code) or
 *     `material` (the material id), on the usual scope ladder;
 *   - an admin may override one material (record_type `material`), with a reason, audited;
 *   - `{ pct: null }` means "the plant setting", which is what v1 ships as its OTHERWISE, so nothing
 *     changes on the floor until a person publishes a rule.
 * No value is invented: the owner supplies the tolerances. A value outside (0, 10] % is refused at
 * publish and, if one reaches the database some other way, the weighing HOLDS (409) rather than
 * guessing a window, the same failure direction as the factory rules.
 *
 * Pure parts (`weighingToleranceProblems`, `resolveWeighingTolerance`) have no I/O. The readers take the
 * caller's client so the value is read in the caller's transaction.
 */
import { ConflictException } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { evaluateRules, type PolicyBody } from './policy-engine.js';
import type { BridgeEmitTx } from './bridge-emit.js';

export const WEIGHING_TOLERANCE = 'weighing.tolerance' as const;

/** The plant setting (the OTHERWISE when the rule says `{ pct: null }`): 0 to 10 %, default 1 %. */
export function plantTolerancePct(): number {
  const v = Number(process.env.WEIGHING_TOLERANCE_PCT);
  return Number.isFinite(v) && v >= 0 && v <= 10 ? v : 1;
}

/** Why a `weighing.tolerance` value cannot be used ([] = usable). The Rules screen shows these. */
export function weighingToleranceProblems(v: unknown): string[] {
  const o = (v ?? undefined) as { pct?: unknown } | undefined;
  if (!o || typeof o !== 'object' || Array.isArray(o) || !('pct' in o)) return ['A tolerance is { "pct": number } or { "pct": null } for the plant setting.'];
  if (o.pct === null) return [];
  if (typeof o.pct !== 'number' || !Number.isFinite(o.pct) || o.pct <= 0 || o.pct > 10) return ['pct must be a percentage above 0 and at most 10, or null for the plant setting.'];
  // ppm is an integer on the floor line: a finer figure would be rounded, so it is refused instead.
  if (Math.round(o.pct * 10_000) !== o.pct * 10_000) return ['pct has at most four decimal places.'];
  return [];
}

/** Every value a body can produce, checked ([] = publishable). */
export function weighingToleranceBodyProblems(body: PolicyBody): string[] {
  const out: string[] = [];
  (body.rules ?? []).forEach((r, i) => weighingToleranceProblems(r.then).forEach((p) => out.push(`Rule ${i + 1}: ${p}`)));
  if (body.hasDefault) weighingToleranceProblems(body.defaultValue).forEach((p) => out.push(`Otherwise: ${p}`));
  return out;
}

export interface ToleranceCtx {
  materialId: string;
  /** The floor-code family (masterdata.floor_code.family_code), when the material has one. */
  materialFamily?: string | null;
  /** The floor code as printed (e.g. "Amber 12"), when known. */
  materialCode?: string | null;
}

export interface ToleranceResolved {
  pct: number;
  ppm: number;
  source: 'override' | 'rule' | 'plant';
  /** 0 = no version of the rule on this database (the plant setting applied). */
  version: number;
  explain: string;
}

/** Pure: the tolerance for one material from the version in force and any one-material override. */
export function resolveWeighingTolerance(
  current: { version: number; body: PolicyBody } | null,
  override: { value: unknown; reason: string } | null,
  ctx: ToleranceCtx,
  plantPct: number,
): ToleranceResolved {
  const version = current?.version ?? 0;
  const pick = (value: unknown, source: 'override' | 'rule', explain: string): ToleranceResolved => {
    const problems = weighingToleranceProblems(value);
    if (problems.length) throw new ConflictException(`The ${WEIGHING_TOLERANCE} rule (v${version}) gives a value that cannot be used, so this weighing is held: ${problems.join(' ')} Ask an admin to fix it on the Rules screen.`);
    const pct = (value as { pct: number | null }).pct;
    if (pct === null) return { pct: plantPct, ppm: Math.round(plantPct * 10_000), source: 'plant', version, explain: `${explain}: the plant setting` };
    return { pct, ppm: Math.round(pct * 10_000), source, version, explain };
  };
  if (override) return pick(override.value, 'override', `Overridden for this material: ${override.reason}`);
  if (!current) return { pct: plantPct, ppm: Math.round(plantPct * 10_000), source: 'plant', version: 0, explain: `No version of ${WEIGHING_TOLERANCE}: the plant setting` };
  const e = evaluateRules(current.body, {
    record_type: 'material', record_id: ctx.materialId, material: ctx.materialId,
    material_family: ctx.materialFamily ?? null, material_code: ctx.materialCode ?? null,
  });
  if (!e.resolved) throw new ConflictException(`Policy ${WEIGHING_TOLERANCE} v${version} has no rule for this material and no default: hold and ask (${e.explain}).`);
  return pick(e.value, 'rule', e.explain);
}

const parse = (v: unknown) => (typeof v === 'string' ? JSON.parse(v) : v);

/** Read and resolve inside a Drizzle transaction (the cluster's weighing path). */
export async function weighingToleranceFor(tx: BridgeEmitTx, ctx: ToleranceCtx): Promise<ToleranceResolved> {
  const [v] = Array.from((await tx.execute(sql`
    select version, body::text as body from platform.policy_version
     where policy_key = ${WEIGHING_TOLERANCE} and created_dt <= now() order by version desc limit 1`)) as unknown as { version: number; body: string }[]);
  const [o] = Array.from((await tx.execute(sql`
    select value::text as value, reason from platform.policy_override
     where policy_key = ${WEIGHING_TOLERANCE} and record_type = 'material' and record_id = ${ctx.materialId}
       and created_dt <= now() and (revoked_dt is null or revoked_dt > now())
     order by created_dt desc limit 1`)) as unknown as { value: string; reason: string }[]);
  return resolveWeighingTolerance(
    v ? { version: Number(v.version), body: parse(v.body) as PolicyBody } : null,
    o ? { value: parse(o.value), reason: o.reason } : null,
    ctx, plantTolerancePct(),
  );
}
