/**
 * REV-7b: REV-7 moved receiving, packing and logistics to the day in India. The same fault sat everywhere
 * else a business day was read from the UTC day (`new Date().toISOString().slice(0, 10)`) or from the
 * database session (`current_date`, `timestamptz::date`): between 00:00 and 05:30 in India that is
 * yesterday, and on a UTC box `current_date` is yesterday too.
 *
 *   plan      the night shift's planning lands in yesterday's DRAFT production plan
 *   rfq       a shortage's auto-drafted RFQ is dated yesterday
 *   notifier  the daily digests dedupe per UTC day, so the 05:30 turnover sends a second "daily" mail
 *   expiry    days-to-expiry counts from the session's day, not the plant's
 *   numbers   PO, PR, SO, gate-entry and vendor numbers carry the UTC month on the 1st until 05:30
 *   guard     rev7-india-day.test.ts now covers every file changed here as well as lane C's
 *
 * The clock is frozen at 01:30 on 1 December in India (2026-11-30T20:00Z). The day-sensitive SQL now
 * takes the day as a parameter from indiaDay(), so the frozen clock reaches it; before the fix it read
 * the database's own today, which is neither.
 */
import { test, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ensureSchema, testClient, productionDb, inventoryDb, principal, closeTestClient } from '../../../test-support/db.js';
import { ProducePlanService } from '../../../cluster-production/src/produce/produce-plan.service.js';
import { GateService } from '../../../cluster-inventory/src/gate/gate.service.js';
import { raiseShortageTx } from '../automation/material-shortage.service.js';
import { EmailNotifierService } from '../notify/email-notifier.service.js';
import { InventoryViewService } from '../inventory-view/inventory-view.service.js';

const sql = () => testClient();
const AT_0130_IST_1_DEC = Date.parse('2026-11-30T20:00:00.000Z');
const who = principal({ userId: '00000000-0000-7000-8000-0000000000f1', roles: ['admin'] });
let kg: string;

/** Run `fn` with the clock standing at 01:30 on 1 December in India. */
async function at0130<T>(fn: () => Promise<T>): Promise<T> {
  mock.timers.enable({ apis: ['Date'], now: AT_0130_IST_1_DEC });
  try { return await fn(); } finally { mock.timers.reset(); }
}

before(async () => {
  await ensureSchema();
  kg = String((await sql()`insert into platform.uom_master (uom_code, uom_name, status) values ('KG', 'Kilogram', 'ACTIVE')
                       on conflict (uom_code) do update set uom_name = excluded.uom_name returning uom_id`)[0]!.uom_id);
  await sql()`create table if not exists inventory.inventory_status_master (inventory_status_id uuid primary key, status_code text)`;
});
after(async () => { mock.timers.reset(); await closeTestClient(); });

test('plan: planning at 01:30 on 1 December in India files into the 1 December production plan', async () => {
  const svc = new ProducePlanService(productionDb(), null as never);
  const id = await at0130(() => productionDb().transaction((tx) =>
    (svc as unknown as { todaysPlan(tx: unknown, p: unknown): Promise<string> }).todaysPlan(tx, who)));
  const [p] = await sql()`select plan_date::text as day from production.production_plan where production_plan_id = ${id}`;
  assert.equal(p!.day, '2026-12-01', 'the India day, not 30 November');
});

test('rfq: a shortage found at 01:30 on 1 December in India drafts an RFQ dated 1 December', async () => {
  const material = randomUUID();
  const out = await at0130(() => sql().begin((tx) =>
    raiseShortageTx(tx, [{ material_id: material, required_qty: '5', uom_code: 'KG', uom_id: kg }], { source: 'REV7B-TEST' })));
  const rfqIds = (out as { outputs?: { rfqIds?: string[] } }).outputs?.rfqIds ?? [];
  assert.equal(rfqIds.length, 1, 'the shortage drafted an RFQ');
  const [r] = await sql()`select rfq_date::text as day from procurement.rfq_master where rfq_id = ${rfqIds[0]!}`;
  assert.equal(r!.day, '2026-12-01');
});

test('notifier: the daily digest at 01:30 on 1 December in India is the 1 December digest', async () => {
  await sql()`insert into procurement.stock_requirement (stock_requirement_id, material_id, required_qty, requirement_source, status)
              values (${randomUUID()}, ${randomUUID()}, 1, 'REV7B-TEST', 'OPEN')`;
  const svc = new EmailNotifierService(sql() as never, {} as never);
  const keys: string[] = [];
  (svc as unknown as { condition: (k: string) => Promise<void> }).condition = async (k: string) => { keys.push(k); };
  await at0130(() => (svc as unknown as { scan(): Promise<void> }).scan());
  assert.ok(keys.includes('lowstock:2026-12-01'), `dedupe keys were ${keys.join(', ')}`);
  assert.ok(!keys.some((k) => k.endsWith(':2026-11-30')), 'no key on the UTC day');
});

test('expiry: a lot expiring on 5 December reads 4 days to go at 01:30 on 1 December in India', async () => {
  const rm = randomUUID(), material = randomUUID();
  await sql()`insert into inventory.rm_batch_master (rm_batch_id, material_id, batch_number, status, expiry_date)
              values (${rm}, ${material}, ${'REV7B-' + rm.slice(0, 6)}, 'ACTIVE', '2026-12-05')`;
  await sql()`insert into inventory.inventory_batch (inventory_batch_id, rm_batch_id, material_id, quantity_on_hand, status)
              values (${randomUUID()}, ${rm}, ${material}, 10, 'ACTIVE')`;
  const rows = await at0130(() => new InventoryViewService(sql() as never).availability({ materialId: material }));
  const row = rows.items[0] as unknown as { daysToExpiry: number };
  assert.equal(Number(row.daysToExpiry), 4);
});

test('numbers: a gate entry made at 01:30 on 1 December in India is numbered for December', async () => {
  const g = await at0130(() => new GateService(inventoryDb()).createGateEntry({ purchaseOrderId: randomUUID(), vendorId: randomUUID(), documents: [] } as never, who));
  assert.match(String(g.gateEntry.gateEntryNumber), /^GE-202612-/);
});

// The guard over these files lives with lane C's, in rev7-india-day.test.ts (one list, one rule).
