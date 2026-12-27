/**
 * How long a batch turns in the blending machine, as rule data.
 *
 * The policy `blend.minutes` (platform.policy, the Rules screen) answers a whole number of minutes, or null
 * for "no set time", which is what v1 ships: no figure is invented, the plant enters its own. Rules may
 * match `product_code`, `machine` (the machine's code) or `batch_kg`.
 *
 * A missing or unusable value is "no set time", never a hold: the minutes are advice to the person at the
 * machine, and a mis-typed rule must not stop the floor. Publishing one is refused instead
 * (blendMinutesBodyProblems, called by PolicyService.publish).
 */
import type { Sql, TransactionSql } from 'postgres';
import { evaluateRules, type PolicyBody } from './policy-engine.js';

export const BLEND_MINUTES = 'blend.minutes' as const;
/** One week: past this a figure is a typing slip, not a blend. */
export const MAX_BLEND_MINUTES = 10_080;

/** Why a `blend.minutes` value cannot be used ([] = usable). The Rules screen shows these. '' is an empty field. */
export function blendMinutesProblems(v: unknown): string[] {
  if (v === null || v === '') return [];
  if (typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= MAX_BLEND_MINUTES) return [];
  return [`Blending time is a whole number of minutes from 1 to ${MAX_BLEND_MINUTES}, or empty for no set time.`];
}

/** Every value a body can produce, checked ([] = publishable). */
export function blendMinutesBodyProblems(body: PolicyBody): string[] {
  const out: string[] = [];
  (body.rules ?? []).forEach((r, i) => blendMinutesProblems(r.then).forEach((p) => out.push(`Rule ${i + 1}: ${p}`)));
  if (body.hasDefault) blendMinutesProblems(body.defaultValue).forEach((p) => out.push(`Otherwise: ${p}`));
  return out;
}

export interface BlendMinutesCtx { productCode: string | null; machine: string; batchKg: number | null }
export interface BlendMinutesResolved { minutes: number | null; version: number | null }

/** Pure: the minutes for one blend from the version in force. */
export function resolveBlendMinutes(current: { version: number; body: PolicyBody } | null, ctx: BlendMinutesCtx): BlendMinutesResolved {
  if (!current) return { minutes: null, version: null };
  const e = evaluateRules(current.body, { product_code: ctx.productCode, machine: ctx.machine, batch_kg: ctx.batchKg });
  const v = e.resolved ? e.value : null;
  return { minutes: typeof v === 'number' && !blendMinutesProblems(v).length ? v : null, version: current.version };
}

/** Read and resolve with the caller's client, so a start reads it in its own transaction. */
export async function blendMinutesFor(sql: Sql | TransactionSql, ctx: BlendMinutesCtx): Promise<BlendMinutesResolved> {
  const [v] = await sql<{ version: number; body: string }[]>`
    select version, body::text as body from platform.policy_version
     where policy_key = ${BLEND_MINUTES} and created_dt <= now() order by version desc limit 1`;
  return resolveBlendMinutes(v ? { version: Number(v.version), body: JSON.parse(v.body) as PolicyBody } : null, ctx);
}
