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

/* ── FLOOR-KIOSK (27 Dec 2026): the time the worker is asked for, and the slow-down after it ─────────────
 * The Blend screen asks "How much time?" with a figure already chosen: the machine's own minutes (Devices)
 * when it has them, else the `blend.minutes` rule, else this. The owner's word: "15 mins default at high rpm,
 * then gradually depressing to stop". What the worker starts with is what is kept as the blend's planned minutes. */
export const DEFAULT_BLEND_MINUTES = 15;

/** A whole number of minutes a person may ask for, or null when the value is not one. */
export function askedBlendMinutes(v: unknown): number | null {
  const n = typeof v === 'string' && /^\d{1,5}$/.test(v.trim()) ? Number(v.trim()) : v;
  return typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= MAX_BLEND_MINUTES ? n : null;
}

/**
 * After the high-speed minutes the worker turns the machine down step by step to a stop. The owner gave no
 * schedule and no speeds, so the screen never prints a figure for the speed: it says "Slower" once a step and
 * then "Stop". How many steps and how long each lasts is the policy `blend.slowdown` (Rules screen):
 * {"steps": 3, "minutes_each": 1}. An unusable value falls back to the default: the steps are advice at the
 * machine and must not stop the floor.
 */
export const BLEND_SLOWDOWN = 'blend.slowdown' as const;
export interface BlendSlowdown { steps: number; minutesEach: number }
export const DEFAULT_BLEND_SLOWDOWN: BlendSlowdown = { steps: 3, minutesEach: 1 };

function slowdownOf(v: unknown): BlendSlowdown | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>, steps = o.steps, each = o.minutes_each;
  if (typeof steps !== 'number' || !Number.isInteger(steps) || steps < 0 || steps > 10) return null;
  if (typeof each !== 'number' || !Number.isInteger(each) || each < 1 || each > 60) return null;
  return { steps, minutesEach: each };
}
export function blendSlowdownProblems(v: unknown): string[] {
  return slowdownOf(v) ? [] : ['The slow-down is {"steps": 0 to 10, "minutes_each": 1 to 60}, both whole numbers. For example {"steps": 3, "minutes_each": 1}.'];
}
export function blendSlowdownBodyProblems(body: PolicyBody): string[] {
  const out: string[] = [];
  (body.rules ?? []).forEach((r, i) => blendSlowdownProblems(r.then).forEach((p) => out.push(`Rule ${i + 1}: ${p}`)));
  if (body.hasDefault) blendSlowdownProblems(body.defaultValue).forEach((p) => out.push(`Otherwise: ${p}`));
  return out;
}
export function resolveBlendSlowdown(current: { body: PolicyBody } | null, ctx: { machine: string | null }): BlendSlowdown {
  if (!current) return DEFAULT_BLEND_SLOWDOWN;
  const e = evaluateRules(current.body, { machine: ctx.machine });
  return (e.resolved ? slowdownOf(e.value) : null) ?? DEFAULT_BLEND_SLOWDOWN;
}
export async function blendSlowdownFor(sql: Sql | TransactionSql, ctx: { machine: string | null }): Promise<BlendSlowdown> {
  const [v] = await sql<{ body: string }[]>`
    select body::text as body from platform.policy_version
     where policy_key = ${BLEND_SLOWDOWN} and created_dt <= now() order by version desc limit 1`;
  return resolveBlendSlowdown(v ? { body: JSON.parse(v.body) as PolicyBody } : null, ctx);
}
