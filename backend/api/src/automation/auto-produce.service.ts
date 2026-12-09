/**
 * AutoProduceService — AUTO-PRODUCE (GAP-1; owner 10 Dec 2026: hands-free manufacturing). An accepted
 * ALEMBIC requirement becomes a production order, a pick list and a floor job by itself, but only where
 * the published `planning.auto_produce` rule says so. The rule is data the owner sets on the Rules
 * screen (system-led operations: rules as data): it names the products (`product_code`, `sku`) or
 * classes (`product_class`, the product's category code) it covers, and ships OFF (OTHERWISE false).
 *
 * What it removes is the planner's click and nothing else. Each step goes through the service a person
 * uses for it:
 *
 *   production order   ProducePlanService.planRequirement, the one-click "Produce next": the approved
 *                      formula from the Vault, the run sized in kg, raw lots RESERVED at planning, the
 *                      requirement linked and ProductionScheduled to it (the bridge hears what it always
 *                      heard). With `refuseShort`: a run whose raw lines cannot all be reserved is not
 *                      made at all (rolled back: no order, no hold, no event).
 *   pick list          PickingService.generatePickList, as the planner's button.
 *   floor job          FloorStationService.createJob, which re-checks codes, units and stock, and only
 *                      while the `production.batch.start` switch is on (the switch that guards the
 *                      person's route). Off: the order waits for a person to open the job.
 *
 * Picking, verification, mixing, QC and release stay with people and their checks, unchanged.
 *
 * Raw material short: nothing is produced. The requirement is blocked RAW_SHORT (Produce next shows it
 * in words), production is alerted, and the shortage is raised once as stock requirements + a DRAFT
 * purchase request (material-shortage.service.ts raiseShortageTx; never a purchase order). The sweep
 * tries the requirement again after AUTO_PRODUCE_RETRY_MS, when stock may have come.
 *
 * Every automatic step is written to platform.policy_decision as "by the system, policy
 * planning.auto_produce v<n> (<rule>): <step>", decided_by automation:auto-produce, against the
 * requirement. A person overrides it for one requirement with a reason (PolicyService.override, value
 * false), and can cancel a run the system made with a reason, as any run (PlanningService.cancelOrder).
 *
 * Reading the rule writes nothing: `evaluate`, not `decide`, so an OFF rule polled every minute leaves
 * no trail. Only a step actually taken is logged.
 */
import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import type { Sql } from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { sql as dsql } from 'drizzle-orm';
import { PG_CLIENT, FlagsService, recordProduceAlert, type AuthPrincipal } from '@core/backend-kernel';
import { PickingService, ProducePlanService, PlanBlockedException, RawShortException } from '@ra/cluster-production';
import { PolicyService, PolicyUnresolved, type PolicyResult } from '../policy/policy.service.js';
import { FloorStationService } from '../floor/floor-station.service.js';
import { raiseShortageTx } from './material-shortage.service.js';
import { runIdempotent } from './ledger.js';

export const AUTO_PRODUCE_POLICY = 'planning.auto_produce';
/** The actor on every row this rule writes (created_by, the decision log). A name, never a person's id. */
export const AUTO_PRODUCE_ACTOR = 'automation:auto-produce';
/** The switch the floor's own "open a job" route is guarded by (floor.controller.ts). */
const BATCH_START_FLAG = 'production.batch.start';
/** How often the sweep looks for accepted, unplanned requirements (ms). */
export const AUTO_PRODUCE_POLL_MS = Number(process.env.AUTO_PRODUCE_POLL_MS) || 60_000;
/** A requirement the sweep could not produce (raw short, formula not on file) is tried again after this (ms). */
export const AUTO_PRODUCE_RETRY_MS = Number(process.env.AUTO_PRODUCE_RETRY_MS) || 15 * 60_000;
const SWEEP_LIMIT = 200;
const RULE_CODE = 'auto_produce_raw_short';
const RAW_SHORT_ALERT_ROLES = ['production', 'procurement', 'owner'];

export type AutoProduceOutcome =
  | { requirementId: string; outcome: 'PRODUCED'; explain: string; productionOrderId: string; jobNo: string | null }
  | { requirementId: string; outcome: 'NOT_COVERED' | 'RAW_SHORT' | 'BLOCKED' | 'FAILED'; explain: string };

interface Candidate {
  id: string;
  mapped_sku: string;
  order_ref: string | null;
  qty_kg: string | null;
  pack_size: string | null;
  needed_by: string | null;
  product_id: string | null;
  product_code: string | null;
  product_class: string | null;
}

@Injectable()
export class AutoProduceService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AutoProduceService.name);
  private timer?: NodeJS.Timeout;
  private running = false;
  /** A requirement whose plan failed unexpectedly (not a recorded block) waits out the retry before the next try. */
  private readonly failedAt = new Map<string, number>();
  /** The system as a principal: the services it calls record `userId` as created_by / updated_by. */
  private readonly actor = { userId: AUTO_PRODUCE_ACTOR, roles: [], permissions: [], portal: 'ops' } as unknown as AuthPrincipal;

  constructor(
    @Inject(PG_CLIENT) private readonly sql: Sql,
    private readonly policy: PolicyService,
    private readonly plan: ProducePlanService,
    private readonly picking: PickingService,
    private readonly floor: FloorStationService,
    private readonly flags: FlagsService,
  ) {}

  onModuleInit(): void {
    this.timer = setInterval(() => void this.tick(), AUTO_PRODUCE_POLL_MS);
    if (this.timer.unref) this.timer.unref();
    this.logger.log(`AUTO-PRODUCE: checking ${AUTO_PRODUCE_POLICY} every ${AUTO_PRODUCE_POLL_MS}ms`);
  }
  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.sweep();
    } catch (err) {
      this.logger.warn(`auto-produce sweep failed: ${(err as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  /**
   * One pass: every accepted, unplanned, unheld requirement (a blocked one only once its retry time has
   * passed). Returns what happened to each the rule covers; one the rule does not cover is not reported.
   */
  async sweep(): Promise<AutoProduceOutcome[]> {
    const retry = new Date(Date.now() - AUTO_PRODUCE_RETRY_MS).toISOString();
    const rows = await this.candidates(this.sql`
      and (r.produce_block_reason is null or r.produce_blocked_at is null or r.produce_blocked_at < ${retry}::timestamptz)`);
    const out: AutoProduceOutcome[] = [];
    for (const c of rows) {
      const failed = this.failedAt.get(c.id);
      if (failed !== undefined && Date.now() - failed < AUTO_PRODUCE_RETRY_MS) continue;
      const o = await this.produce(c);
      if (o.outcome === 'FAILED') this.failedAt.set(c.id, Date.now()); else this.failedAt.delete(c.id);
      if (o.outcome !== 'NOT_COVERED') out.push(o);
    }
    return out;
  }

  /** One requirement, now (the sweep's step; also what a test or a person's "try again" calls). */
  async consider(requirementId: string): Promise<AutoProduceOutcome> {
    const [c] = await this.candidates(this.sql`and r.alembic_requirement_id = ${requirementId}::uuid`);
    if (!c) return { requirementId, outcome: 'NOT_COVERED', explain: 'Not an accepted, unplanned, unheld requirement.' };
    return this.produce(c);
  }

  private candidates(extra: ReturnType<Sql>) {
    return this.sql<Candidate[]>`
      select r.alembic_requirement_id::text as id, r.mapped_sku, r.order_ref, r.qty_kg::text, r.pack_size, r.needed_by::text,
             p.product_id::text, p.product_code, c.category_code as product_class
        from bridge.production_requirement r
        left join lateral (select s.product_id from packaging.product_sku s where s.sku_code = r.mapped_sku order by s.product_sku_id limit 1) s on true
        left join packaging.product_master p on p.product_id = s.product_id
        left join packaging.product_category_master c on c.product_category_id = p.product_category_id
       where r.lifecycle_status = 'ACCEPTED' and r.production_order_id is null and r.customer_hold_reason is null
         ${extra}
       order by r.needed_by asc nulls last, r.created_dt asc
       limit ${SWEEP_LIMIT}`;
  }

  private async produce(c: Candidate): Promise<AutoProduceOutcome> {
    const ctx: Record<string, unknown> = {
      record_type: 'production_requirement', record_id: c.id,
      sku: c.mapped_sku, product_code: c.product_code, product_class: c.product_class,
      pack_size: c.pack_size, order_ref: c.order_ref, qty_kg: c.qty_kg === null ? null : Number(c.qty_kg),
    };
    let rule: PolicyResult;
    try {
      rule = await this.policy.evaluate(AUTO_PRODUCE_POLICY, ctx);
    } catch (e) {
      // No rule, or a rule set with no answer for this case: a person plans it, as before.
      if (e instanceof PolicyUnresolved) return { requirementId: c.id, outcome: 'NOT_COVERED', explain: e.explain };
      throw e;
    }
    if (rule.value !== true) return { requirementId: c.id, outcome: 'NOT_COVERED', explain: rule.explain };

    const by = `by the system, policy ${AUTO_PRODUCE_POLICY} v${rule.version} (${rule.ruleId ?? 'otherwise'})`;
    const step = (what: string) => this.policy.logStep(AUTO_PRODUCE_POLICY, rule, ctx, AUTO_PRODUCE_ACTOR, `${by}: ${what}`);

    let planned;
    try {
      planned = await this.plan.planRequirement(c.id, this.actor, { refuseShort: true });
    } catch (e) {
      if (e instanceof RawShortException) return this.rawShort(c, e, by, step);
      if (e instanceof PlanBlockedException) {
        // Formula not on file, unknown SKU, not in kg: planRequirement recorded and alerted it, as for a person.
        return { requirementId: c.id, outcome: 'BLOCKED', explain: `${e.reason}: ${e.message}` };
      }
      this.logger.warn(`auto-produce ${c.id}: not planned: ${(e as Error).message}`);
      return { requirementId: c.id, outcome: 'FAILED', explain: (e as Error).message };
    }
    const orderId = planned.productionOrderId;
    await step(`production order ${planned.mode === 'created' ? 'made' : 'joined'} for ${c.order_ref ?? c.mapped_sku}, ${planned.addedQtyKg} kg, formula ${planned.formula.code ?? '?'} v${planned.formula.version ?? '?'}; raw lots reserved`);

    // A run that existed before (a person's open run, still PLANNING) is the person's to take on: the
    // requirement joined it, and the pick list and floor job are left to them.
    if (planned.mode !== 'created') return { requirementId: c.id, outcome: 'PRODUCED', explain: `${by}: joined run ${orderId}`, productionOrderId: orderId, jobNo: null };

    try {
      const pl = await this.picking.generatePickList(orderId, {}, this.actor);
      await step(`pick list made, ${pl.itemCount} line(s)`);
    } catch (e) {
      await step(`pick list not made: ${(e as Error).message}. A person makes it from the order.`);
      return { requirementId: c.id, outcome: 'PRODUCED', explain: `${by}: order made, pick list refused`, productionOrderId: orderId, jobNo: null };
    }

    if (!this.flags.isEnabled(BATCH_START_FLAG)) {
      await step(`floor job not opened: the ${BATCH_START_FLAG} switch is off. A person opens it when the switch is on.`);
      return { requirementId: c.id, outcome: 'PRODUCED', explain: `${by}: order and pick list made; the floor switch is off`, productionOrderId: orderId, jobNo: null };
    }
    try {
      const job = await this.floor.createJob(orderId, {}, this.actor);
      await step(`floor job ${job.jobNo} opened, ${job.lines} line(s)`);
      return { requirementId: c.id, outcome: 'PRODUCED', explain: `${by}: floor job ${job.jobNo}`, productionOrderId: orderId, jobNo: job.jobNo };
    } catch (e) {
      // The floor's own checks (a line with no floor code, no mass unit, stock taken since): said, not forced.
      await step(`floor job not opened: ${(e as Error).message}`);
      return { requirementId: c.id, outcome: 'PRODUCED', explain: `${by}: order and pick list made; floor job refused`, productionOrderId: orderId, jobNo: null };
    }
  }

  /** Not produced: block the requirement RAW_SHORT, alert, and raise the shortage once per requirement. */
  private async rawShort(c: Candidate, e: RawShortException, by: string, step: (what: string) => Promise<void>): Promise<AutoProduceOutcome> {
    await drizzle(this.sql).transaction(async (tx) => {
      await tx.execute(dsql`update bridge.production_requirement set produce_block_reason = 'RAW_SHORT', produce_blocked_at = now()
                             where alembic_requirement_id = ${c.id}::uuid and production_order_id is null`);
      const what = `${c.product_code ?? c.mapped_sku} (SKU ${c.mapped_sku}${c.pack_size ? `, ${c.pack_size}` : ''})`;
      await recordProduceAlert(tx, {
        kind: 'raw_short', severity: 'high',
        title: `Raw material short: ${what} not produced`,
        detail: `${c.qty_kg ?? '?'} kg for ${c.order_ref ?? 'a sales order'} would have been produced by the system, but a raw line cannot be reserved. A draft purchase request is raised for what is short.`,
        roles: RAW_SHORT_ALERT_ROLES, refType: 'production_requirement', refId: c.id,
        dedupeKey: `raw_short:${c.id}`,
      });
    });
    const raised = await runIdempotent({
      sql: this.sql, ruleCode: RULE_CODE, dedupeKey: c.id, eventType: 'planning.auto_produce.raw_short', aggregateId: c.id,
      inputs: { requirementId: c.id, lines: e.lines.length },
      work: (tx) => raiseShortageTx(tx, e.lines.map((l) => ({ material_id: l.materialId, required_qty: l.requiredQty, uom_id: l.uomId, uom_code: l.uomCode })), {
        source: 'PRODUCTION_REQUIREMENT:' + c.id, actor: AUTO_PRODUCE_ACTOR,
      }),
    });
    // Logged once, when the shortage is raised; a retry that finds it still short adds nothing.
    if (raised) {
      await step(raised.decision === 'FIRED'
        ? `raw material short, not produced. ${raised.reason}`
        // Enough in total, but no single lot holds a whole line (a line is weighed from one lot): nothing to buy.
        : `raw material short, not produced: no single lot holds a whole line, so nothing is bought (${raised.reason})`);
    }
    return { requirementId: c.id, outcome: 'RAW_SHORT', explain: `${by}: raw material short, not produced` };
  }
}
