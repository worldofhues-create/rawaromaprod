/**
 * FA-16 (gap-audit rawprod.md; review.md CONFIRMED): a stock count stored whatever the client sent:
 * the book figure (`systemQty`), the variance and even `approvedBy`. Nothing was computed and nothing
 * was posted, and an adjustment took a client-typed approver and no reason. One person could count,
 * "approve" in their own name and move stock with no reason on file.
 *
 * Now the count is blind: the server reads the book at the moment of the count and computes the
 * variance; who counted is the signed-in person; nobody approves by typing a name. Posting the variance
 * is a second person's act (never the counter), each line with a variance needs its reason, and it goes
 * through the one adjustment door (so the over-issue and reservation guards apply). An adjustment needs
 * a reason and never takes a client-sent approver.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { StockService } from '../../../cluster-inventory/src/stock/stock.service.js';
import { ensureSchema, inventoryDb, testClient, principal, closeTestClient } from '../../../test-support/db.js';

let svc: StockService;
before(async () => { await ensureSchema(); svc = new StockService(inventoryDb()); });
after(async () => { await closeTestClient(); });
const counter = principal({ userId: '00000000-0000-7000-8000-0000000016a1' });
const checker = principal({ userId: '00000000-0000-7000-8000-0000000016a2' });

async function lot(onHand: string): Promise<string> {
  const sql = testClient();
  const id = crypto.randomUUID(), rmBatchId = crypto.randomUUID();
  await sql`insert into inventory.inventory_batch (inventory_batch_id, rm_batch_id, material_id, quantity_on_hand, status)
            values (${id}, ${rmBatchId}, ${crypto.randomUUID()}, ${onHand}, 'ACTIVE')`;
  return id;
}
const onHand = async (id: string) => (await testClient()`select quantity_on_hand::text as q from inventory.inventory_batch where inventory_batch_id = ${id}`)[0]!.q as string;

test('the count is blind: the book and the variance are the server\'s, the counter is the signed-in person, no typed approver', async () => {
  const a = await lot('10.0000');
  const r = await svc.createStockAudit({ auditCode: 'CC-' + a.slice(0, 6), approvedBy: checker.userId, details: [
    { inventoryBatchId: a, systemQty: 9, countedQty: 8.8, varianceQty: 0, countedBy: checker.userId },
  ] } as never, counter);
  const d = r.details[0]!;
  assert.equal(Number(d.systemQty), 10);
  assert.equal(Number(d.varianceQty), -1.2);
  assert.equal(d.countedBy, counter.userId);
  assert.equal(r.stockAudit.approvedBy, null);
  assert.equal(await onHand(a), '10.0000', 'a count alone moves nothing');
});

test('posting: never by the counter; every variance line needs its reason; then the stock moves once', async () => {
  const a = await lot('10.0000'), b = await lot('5.0000');
  const r = await svc.createStockAudit({ details: [{ inventoryBatchId: a, countedQty: 8.8 }, { inventoryBatchId: b, countedQty: 5 }] } as never, counter);
  const id = r.stockAudit.stockAuditId;
  await assert.rejects(() => svc.postStockAudit(id, { reasons: {} }, counter), /second person/i);
  await assert.rejects(() => svc.postStockAudit(id, { reasons: {} }, checker), /reason/i);
  const lineA = r.details.find((x) => x.inventoryBatchId === a)!.stockAuditDetailId;
  const out = await svc.postStockAudit(id, { reasons: { [lineA]: 'Spillage at decant, logged by stores' } }, checker);
  assert.equal(out.posted, 1, 'the line with no variance posts nothing');
  assert.equal(await onHand(a), '8.8000');
  assert.equal(await onHand(b), '5.0000');
  const [adj] = await testClient()`select adjustment_qty::text as q, adjustment_reason as why, approved_by, created_by from inventory.stock_adjustment where inventory_batch_id = ${a}`;
  assert.equal(Number(adj!.q), -1.2);
  assert.match(String(adj!.why), /Spillage at decant/);
  assert.equal(adj!.approved_by, checker.userId);
  const [au] = await testClient()`select status, approved_by::text as by from inventory.stock_audit where stock_audit_id = ${id}`;
  assert.deepEqual([au!.status, au!.by], ['POSTED', checker.userId]);
  await assert.rejects(() => svc.postStockAudit(id, { reasons: { [lineA]: 'again' } }, checker), /already posted/i);
  assert.equal(await onHand(a), '8.8000');
});

test('an adjustment needs a reason and never records a client-sent approver', async () => {
  const a = await lot('3.0000');
  await assert.rejects(() => svc.createStockAdjustment({ inventoryBatchId: a, adjustmentQty: -1 } as never, counter), /reason/i);
  await assert.rejects(() => svc.createStockAdjustment({ inventoryBatchId: a, adjustmentQty: -1, adjustmentReason: '   ' } as never, counter), /reason/i);
  const adj = await svc.createStockAdjustment({ inventoryBatchId: a, adjustmentQty: -1, adjustmentReason: 'Drum leaked', approvedBy: checker.userId } as never, counter);
  assert.equal(adj.approvedBy, null);
  assert.equal(await onHand(a), '2.0000');
});

test('one reason given at posting covers the lines with none of their own; the screen offers Post the count', async () => {
  const a = await lot('4.0000');
  const r = await svc.createStockAudit({ details: [{ inventoryBatchId: a, countedQty: 4.5 }] } as never, counter);
  const out = await svc.postStockAudit(r.stockAudit.stockAuditId, { reason: 'Found a part drum behind the rack' }, checker);
  assert.equal(out.posted, 1);
  assert.equal(await onHand(a), '4.5000');
  const { readFileSync } = await import('node:fs');
  const { join, dirname } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const shell = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'web/shell.js'), 'utf8');
  assert.match(shell, /'\/v1\/stock-audits\/' \+ r\.stockAuditId \+ '\/post'/);
});
