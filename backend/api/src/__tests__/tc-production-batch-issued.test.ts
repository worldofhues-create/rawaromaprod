/**
 * E211 (QA-D-806 on ALEMBIC): raw materials issued to a batch move their cost from raw stock to
 * work in progress in ALEMBIC's books, so the factory has to SAY so. When the issue's lots are
 * debited (ConsumptionService.applyIssue), the same transaction writes one `production.batch.issued`
 * row to the bridge outbox.
 *
 * FORMULA IS CORE IP. A batch's issue, line by line, IS its formula: lot ids map to materials, and
 * per-lot mg against one batch are its proportions. So the fact is the BATCH'S TOTALS only: the
 * order and its number, how many lines, the total mg, and the total cost at the PO rates of the lots
 * taken. No lot, material, line quantity or share. That is all a raw -> WIP journal needs (one
 * credit to raw, one debit to bulk oil). Real Postgres.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { ConsumptionService } from '../consumption/consumption.service.js';
import { OUTBOUND_TO_ALEMBIC } from '../bridge/contract.js';
import { ensureSchema, testClient, closeTestClient } from '../../../test-support/db.js';

let consumption: ConsumptionService;
const apply = (id: string) => (consumption as unknown as { applyIssue(id: string): Promise<void> }).applyIssue(id);
before(async () => { await ensureSchema(); consumption = new ConsumptionService(testClient() as never); });
after(async () => { await closeTestClient(); });

async function uom(code: string): Promise<string> {
  const sql = testClient();
  await sql`insert into platform.uom_master (uom_id, uom_code, uom_name, status) values (${crypto.randomUUID()}, ${code}, ${code}, 'ACTIVE') on conflict do nothing`;
  return (await sql`select uom_id::text from platform.uom_master where uom_code = ${code} limit 1`)[0]!.uom_id as string;
}

/** A lot of `onHand` kg, received on a PO line at `rate` rupees a kg (null: no PO behind it). */
async function lot(onHandKg: number, rate: string | null): Promise<{ batchId: string; materialId: string }> {
  const sql = testClient();
  const kg = await uom('kg');
  const materialId = crypto.randomUUID(), batchId = crypto.randomUUID(), rmBatch = crypto.randomUUID();
  let grnItem: string | null = null;
  if (rate !== null) {
    const po = crypto.randomUUID(), poItem = crypto.randomUUID(), grn = crypto.randomUUID();
    grnItem = crypto.randomUUID();
    await sql`insert into procurement.purchase_order (purchase_order_id, po_number, status) values (${po}, ${'PO-E211-' + po.slice(0, 6)}, 'ISSUED')`;
    await sql`insert into procurement.purchase_order_items (purchase_order_item_id, purchase_order_id, material_id, ordered_qty, uom_id, rate)
              values (${poItem}, ${po}, ${materialId}, 10, ${kg}, ${rate})`;
    await sql`insert into inventory.grn_master (grn_id, grn_number, purchase_order_id, status) values (${grn}, ${'GRN-E211-' + grn.slice(0, 6)}, ${po}, 'ACTIVE')`;
    await sql`insert into inventory.grn_items (grn_item_id, grn_id, purchase_order_item_id, material_id, received_qty, accepted_qty, uom_id, status)
              values (${grnItem}, ${grn}, ${poItem}, ${materialId}, 10, 10, ${kg}, 'ACTIVE')`;
  }
  await sql`insert into inventory.rm_batch_master (rm_batch_id, grn_item_id, material_id, batch_number, received_qty, uom_id, status)
            values (${rmBatch}, ${grnItem}, ${materialId}, ${'RM-E211-' + rmBatch.slice(0, 6)}, ${onHandKg}, ${kg}, 'RELEASED')`;
  await sql`insert into inventory.inventory_batch (inventory_batch_id, rm_batch_id, material_id, quantity_on_hand, uom_id, status)
            values (${batchId}, ${rmBatch}, ${materialId}, ${onHandKg}, ${kg}, 'ACTIVE')`;
  return { batchId, materialId };
}

/** An issue of `lines` (qty in grams off each lot) against a new production order. */
async function issue(lines: Array<{ l: { batchId: string; materialId: string }; grams: string }>): Promise<{ issueId: string; orderId: string; orderNumber: string }> {
  const sql = testClient();
  const g = await uom('g');
  const orderId = crypto.randomUUID(), orderNumber = 'PRO-E211-' + orderId.slice(0, 8);
  await sql`insert into production.production_order (production_order_id, order_number, order_qty, status) values (${orderId}, ${orderNumber}, 10, 'INPROGRESS')`;
  const pickListId = crypto.randomUUID(), issueId = crypto.randomUUID();
  await sql`insert into production.material_pick_list (material_pick_list_id, production_order_id, status) values (${pickListId}, ${orderId}, 'ACTIVE')`;
  await sql`insert into production.material_issue (material_issue_id, production_order_id, material_pick_list_id, status) values (${issueId}, ${orderId}, ${pickListId}, 'ACTIVE')`;
  for (const { l, grams } of lines) {
    const line = crypto.randomUUID();
    await sql`insert into production.material_pick_list_items (material_pick_list_item_id, material_pick_list_id, material_id, picked_qty, uom_id, status)
              values (${line}, ${pickListId}, ${l.materialId}, ${grams}, ${g}, 'ACTIVE')`;
    await sql`insert into production.material_issue_item (material_issue_item_id, material_issue_id, material_id, inventory_batch_id, material_pick_list_item_id, issued_qty, status)
              values (${crypto.randomUUID()}, ${issueId}, ${l.materialId}, ${l.batchId}, ${line}, true, 'ACTIVE')`;
  }
  return { issueId, orderId, orderNumber };
}

const facts = async (issueId: string) => (await testClient()`
  select payload from bridge.outbox where type = 'production.batch.issued' and aggregate_id = ${issueId}`)
  .map((r) => (typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload) as Record<string, unknown>);

test('E211: issuing a batch\'s materials sends one production.batch.issued with the batch\'s totals and cost, and no lot, material or line quantity', async () => {
  assert.ok((OUTBOUND_TO_ALEMBIC as readonly string[]).includes('production.batch.issued'), 'the relay may send it');
  const a = await lot(5, '1500.0000'), b = await lot(5, '200.5000');
  const { issueId, orderId, orderNumber } = await issue([{ l: a, grams: '125' }, { l: b, grams: '2000' }]);
  await apply(issueId);
  const [f, ...more] = await facts(issueId);
  assert.ok(f, 'one fact');
  assert.equal(more.length, 0);
  assert.deepEqual(Object.keys(f!).sort(), ['batch_id', 'batch_number', 'cost_basis', 'cost_paise', 'issue_id', 'issued_at', 'lines', 'total_mg']);
  /* 0.125 kg x Rs 1,500 + 2 kg x Rs 200.50 = Rs 588.50, rounded once to the paisa. */
  assert.deepEqual([f!.batch_id, f!.batch_number, f!.issue_id, f!.lines, f!.total_mg, f!.cost_paise, f!.cost_basis],
    [orderId, orderNumber, issueId, 2, '2125000', 58850, 'po_rate']);
  const text = JSON.stringify(f);
  for (const leak of [a.batchId, b.batchId, a.materialId, b.materialId, 'RM-E211', '"125"', '2000000']) assert.ok(!text.includes(leak), `no ${leak}`);
  await apply(issueId);
  assert.equal((await facts(issueId)).length, 1, 'applied once, sent once');
});

test('E211: a lot with no PO rate on file sends the totals with no cost, never a guessed one', async () => {
  const a = await lot(5, '1500.0000'), b = await lot(5, null);
  const { issueId } = await issue([{ l: a, grams: '100' }, { l: b, grams: '100' }]);
  await apply(issueId);
  const [f] = await facts(issueId);
  assert.deepEqual([f!.total_mg, f!.cost_paise, f!.cost_basis], ['200000', null, 'not_on_file']);
});

test('E211: an issue the lots cannot cover is refused whole and sends nothing', async () => {
  const a = await lot(0.05, '1500.0000');
  const { issueId } = await issue([{ l: a, grams: '125' }]);
  await apply(issueId);
  assert.equal((await facts(issueId)).length, 0);
});
