/**
 * NEW-RP-1 (gap-audit review-full.md): a supplier debit note is listed, sent and settled.
 *
 * Before: a short or rejected delivery inserted `procurement.debit_note` (status RAISED) and the kiosk
 * showed "Debit note DN-... raised" once. No screen listed it, nobody could record that it went to the
 * vendor or how the vendor settled it, so purchase had nothing to chase the vendor with and the money
 * owed back was invisible.
 *
 * Now: GET /v1/prodfloor/debit-notes lists them (open first, a cursor page, with the outstanding total in
 * integer paise); "sent" records how and to whom; "settle" records the vendor's credit note, refund or
 * replacement, the reference and the paise settled. Both are guarded transitions (a repeat is 409) and
 * a settlement below the amount needs the reason the rest is let go.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { ensureSchema, testClient, principal, closeTestClient } from '../../../test-support/db.js';
import { DebitNoteService } from '../prodfloor/debit-note.service.js';

const sql = () => testClient();
let svc: DebitNoteService;
const buyer = principal({ userId: '00000000-0000-7000-8000-0000000000e1', roles: ['procurement'] });

before(async () => { await ensureSchema(); svc = new DebitNoteService(sql()); });
after(async () => { await closeTestClient(); });

async function note(amountPaise: number) {
  const s = sql();
  const poId = randomUUID(), vendor = randomUUID(), tag = randomUUID().slice(0, 8);
  await s`insert into procurement.vendor_details (vendor_id, vendor_name) values (${vendor}, ${'Vendor ' + tag})`;
  await s`insert into procurement.purchase_order (purchase_order_id, po_number, vendor_id, status, created_by) values (${poId}, ${'PO-' + tag}, ${vendor}, 'ISSUED', 'x')`;
  const [r] = await s`insert into procurement.debit_note (debit_note_number, purchase_order_id, vendor_id, amount_paise, reason, lines, created_by)
                      values (${'DN-' + tag}, ${poId}, ${vendor}, ${amountPaise}, 'Rejected or short on receipt (delivery 1)', ${JSON.stringify([{ poItemId: randomUUID(), amountPaise }])}::jsonb, 'receiver')
                      returning debit_note_id::text as id`;
  return { id: String(r!.id), poId, vendor, number: 'DN-' + tag, vendorName: 'Vendor ' + tag };
}

test('NEW-RP-1: a raised debit note is listed with its PO, vendor and amount in paise; the open total is integer paise', async () => {
  const n = await note(123_456);
  const page = await svc.list({ purchaseOrderId: n.poId });
  assert.equal(page.items.length, 1);
  const row = page.items[0]!;
  assert.equal(row.debitNoteNumber, n.number);
  assert.equal(row.status, 'RAISED');
  assert.equal(row.amountPaise, 123_456);
  assert.equal(row.vendorName, n.vendorName);
  assert.equal(row.poNumber.startsWith('PO-'), true);
  const sum = await svc.summary();
  assert.ok(Number.isSafeInteger(sum.openPaise) && sum.openPaise >= 123_456);
  assert.ok(sum.openCount >= 1);
});

test('NEW-RP-1: sent records how and to whom; a second "sent" is 409, never a second effect', async () => {
  const n = await note(5_000);
  await assert.rejects(() => svc.markSent(n.id, { via: 'PIGEON', to: 'x' }, buyer), /how it was sent/);
  await assert.rejects(() => svc.markSent(n.id, { via: 'EMAIL' }, buyer), /to whom/);
  const r = await svc.markSent(n.id, { via: 'EMAIL', to: 'accounts@vendor.example' }, buyer);
  assert.equal(r.status, 'SENT');
  await assert.rejects(() => svc.markSent(n.id, { via: 'EMAIL', to: 'accounts@vendor.example' }, buyer), (e: { status?: number }) => e.status === 409);
  const row = (await svc.list({ purchaseOrderId: n.poId })).items[0]!;
  assert.equal(row.sentVia, 'EMAIL');
  assert.equal(row.sentTo, 'accounts@vendor.example');
  assert.equal(row.sentBy, buyer.userId);
});

test('NEW-RP-1: settle records the vendor\'s credit note and the paise; in full needs no note, short needs a reason; settled is final', async () => {
  const n = await note(10_000);
  await assert.rejects(() => svc.settle(n.id, { kind: 'CREDIT_NOTE', reference: 'VCN-9', settledPaise: 100.5 }, buyer), /whole number of paise/);
  await assert.rejects(() => svc.settle(n.id, { kind: 'CREDIT_NOTE', reference: 'VCN-9', settledPaise: 10_001 }, buyer), /more than/);
  await assert.rejects(() => svc.settle(n.id, { kind: 'CREDIT_NOTE', settledPaise: 10_000 }, buyer), /reference/);
  await assert.rejects(() => svc.settle(n.id, { kind: 'GIFT', reference: 'x', settledPaise: 10_000 }, buyer), /credit note, a refund or replacement/);
  await assert.rejects(() => svc.settle(n.id, { kind: 'CREDIT_NOTE', reference: 'VCN-9', settledPaise: 9_000 }, buyer), /why the rest/);
  const r = await svc.settle(n.id, { kind: 'CREDIT_NOTE', reference: 'VCN-9', settledPaise: 9_000, note: 'Vendor deducted freight; agreed on call' }, buyer);
  assert.equal(r.status, 'SETTLED');
  const row = (await svc.list({ purchaseOrderId: n.poId })).items[0]!;
  assert.equal(row.settledPaise, 9_000);
  assert.equal(row.settlementKind, 'CREDIT_NOTE');
  assert.equal(row.settlementRef, 'VCN-9');
  assert.equal(row.settledBy, buyer.userId);
  await assert.rejects(() => svc.settle(n.id, { kind: 'REFUND', reference: 'UTR1', settledPaise: 1_000 }, buyer), (e: { status?: number }) => e.status === 409);
  await assert.rejects(() => svc.markSent(n.id, { via: 'EMAIL', to: 'a@b.c' }, buyer), (e: { status?: number }) => e.status === 409);
  // The database refuses a settled row with no reference even if a service forgot to check.
  await assert.rejects(() => sql()`update procurement.debit_note set settlement_ref = null where debit_note_id = ${n.id}`);
});

test('NEW-RP-1: open-only filter and cursor paging', async () => {
  const a = await note(1_000);
  const b = await note(2_000);
  await svc.settle(b.id, { kind: 'REFUND', reference: 'UTR-' + b.id.slice(0, 6), settledPaise: 2_000 }, buyer);
  const open = await svc.list({ status: 'OPEN', limit: 500 });
  assert.ok(open.items.some((x) => x.debitNoteId === a.id));
  assert.ok(!open.items.some((x) => x.debitNoteId === b.id));
  const p1 = await svc.list({ limit: 1 });
  assert.equal(p1.items.length, 1);
  assert.ok(p1.nextCursor);
  const p2 = await svc.list({ limit: 1, cursor: p1.nextCursor! });
  assert.notEqual(p2.items[0]!.debitNoteId, p1.items[0]!.debitNoteId);
  await assert.rejects(() => svc.list({ cursor: 'junk' }), /cursor/i);
});

test('NEW-RP-1: purchase and finance get a Debit notes screen that lists, marks sent and settles', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
  const js = readFileSync(join(root, 'web/ws-floorb.js'), 'utf8');
  assert.match(js, /debitnotes: \['debitnotes', 'Debit notes'/);
  assert.match(js, /'\/v1\/prodfloor\/debit-notes\/' \+ encodeURIComponent\(id\) \+ '\/settle'/);
  assert.match(js, /'\/v1\/prodfloor\/debit-notes\/' \+ encodeURIComponent\(id\) \+ '\/sent'/);
  assert.match(js, /procurement: \[[^\]]*'debitnotes'/);
  assert.match(js, /finance: \[[^\]]*'debitnotes'/);
});

test('RP-DN-SEND: Mark sent says RawProd does not send the note; the person sends it and records how', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
  const w = readFileSync(join(root, 'web/ws-floorb.js'), 'utf8');
  assert.match(w, /intro: 'RawProd does not send debit notes to vendors\. Send it yourself/);
});
