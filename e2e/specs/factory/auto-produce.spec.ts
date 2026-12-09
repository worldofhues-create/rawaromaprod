/* Factory: AUTO-PRODUCE (GAP-1, owner 10 Dec: hands-free manufacturing). ALEMBIC is stood in for by a correctly
 * signed requirement on the real inbound route; the worker's planning.auto_produce sweep does the rest. No
 * screen is driven: what is under test is that no person had to click.
 *
 *   off   the rule as shipped: the requirement waits on Produce next, nothing is made, nothing logged.
 *   on    a rule naming this order: a production order (raw stock reserved), a pick list and a floor job,
 *         each made by automation:auto-produce and logged against the policy; the bridge hears the one
 *         ProductionScheduled it always heard.
 *   short the same rule, no stock to cover the run: nothing is made, RAW_SHORT, a DRAFT purchase request. */
import { expect, test } from '@playwright/test';
import { autoProduce, floorCoded, releasedStock, requirement } from '../../harness/chain';
import { sql, uniq } from '../../harness/walk';

test.describe.configure({ mode: 'serial' }); // one policy: each test publishes its own version

const col = (q: string) => sql(q).trim();
const reqRow = (id: string) => col(`select coalesce(production_order_id::text,'') || '|' || coalesce(produce_block_reason,'') from bridge.production_requirement where alembic_requirement_id='${id}'`);

test.afterAll(async () => { await autoProduce(null); });

test('off: as shipped, a signed requirement waits for a person; nothing is made and nothing is logged', async ({}, info) => {
  await autoProduce(null);
  const { requirementId } = await requirement(uniq('AP-OFF-', info), 1);
  await expect.poll(() => col(`select lifecycle_status from bridge.production_requirement where alembic_requirement_id='${requirementId}'`), { timeout: 30_000 }).toBe('ACCEPTED');
  await new Promise((r) => setTimeout(r, 5_000)); // five sweeps at the harness's 1 s
  expect(reqRow(requirementId)).toBe('|');
  expect(col(`select count(*) from platform.policy_decision where policy_key='planning.auto_produce' and record_id='${requirementId}'`)).toBe('0');
});

test('on: a rule naming the order makes the run, the pick list and the floor job with no click', async ({}, info) => {
  await floorCoded();
  await releasedStock(2);
  const orderRef = uniq('AP-ON-', info);
  await autoProduce(orderRef);
  const { requirementId } = await requirement(orderRef, 1);
  await expect.poll(() => reqRow(requirementId).split('|')[0], { timeout: 60_000 }).not.toBe('');
  const order = reqRow(requirementId).split('|')[0]!;
  expect(col(`select status || '|' || created_by from production.production_order where production_order_id='${order}'`)).toBe('INPROGRESS|automation:auto-produce');
  expect(Number(col(`select count(*) from inventory.stock_reservation where reserved_for_document_id='${order}' and released_dt is null`))).toBeGreaterThan(0);
  expect(col(`select created_by from production.material_pick_list where production_order_id='${order}'`)).toBe('automation:auto-produce');
  await expect.poll(() => col(`select coalesce(max(created_by),'') from production.floor_job where production_order_id='${order}'`), { timeout: 30_000 }).toBe('automation:auto-produce');
  const log = sql(`select explain from platform.policy_decision where policy_key='planning.auto_produce' and record_id='${requirementId}' order by decided_dt`).trim().split('\n');
  expect(log).toHaveLength(3);
  for (const l of log) expect(l).toMatch(/^by the system, policy planning\.auto_produce v\d+ \(walk\): /);
  expect(col(`select string_agg(type, ',' order by seq) from bridge.outbox where aggregate_id='${requirementId}' and type <> 'ProductionRequirementAccepted'`)).toBe('ProductionScheduled');
});

test('short: the rule names the order but the stock cannot cover it; nothing is made, the shortage is raised', async ({}, info) => {
  const orderRef = uniq('AP-SHORT-', info);
  await autoProduce(orderRef);
  const { requirementId } = await requirement(orderRef, 100_000); // 100 t: no lot on this stack holds it
  await expect.poll(() => reqRow(requirementId), { timeout: 60_000 }).toBe('|RAW_SHORT');
  // The shortage is raised once: a DRAFT purchase request, unless one already on order covers it (E074: the
  // same kilos are never requested twice, so the second width's walk finds the first width's request).
  await expect.poll(() => col(`select explain from platform.policy_decision where policy_key='planning.auto_produce' and record_id='${requirementId}'`), { timeout: 30_000 })
    .toMatch(/^by the system, policy planning\.auto_produce v\d+ \(walk\): raw material short, not produced/);
  const raised = col(`select count(*) from procurement.stock_requirement where requirement_source='PRODUCTION_REQUIREMENT:${requirementId}'`);
  const onOrder = col(`select count(*) from procurement.stock_requirement where requirement_source like 'PRODUCTION_REQUIREMENT:%' and status='OPEN'`);
  expect(raised !== '0' || onOrder !== '0', 'a purchase request for the shortfall exists').toBe(true);
  expect(col(`select count(*) from bridge.outbox where aggregate_id='${requirementId}' and type='ProductionScheduled'`)).toBe('0');
});
