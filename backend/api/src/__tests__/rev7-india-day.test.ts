/**
 * REV-7: the night shift receives or packs between 00:00 and 05:30 India time, and the dates it wrote
 * landed a day behind: they were the UTC day (`new Date().toISOString().slice(0, 10)`, Postgres
 * `current_date` and `timestamptz::date` on a UTC server). A GRN dated yesterday starts the supplier's
 * credit terms a day early; a pack label says "Packed" the day before; a dispatch and its documents are
 * dated before the goods left.
 *
 *   helper    indiaDay / indiaMonth turn over at 18:30 UTC, not at midnight UTC
 *   receiving a delivery received at 01:30 on 1 December in India is a 1 December GRN, numbered for December
 *   guard     the receiving, packing and logistics code derives no date from the UTC day or the session's zone
 */
import { test, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { indiaDay, indiaMonth } from '@core/backend-kernel';
import { ensureSchema, testClient, inventoryDb, principal, closeTestClient } from '../../../test-support/db.js';
import { GateService } from '../../../cluster-inventory/src/gate/gate.service.js';
import { PolicyService } from '../policy/policy.service.js';
import { ReceivingService } from '../prodfloor/receiving.service.js';

const sql = () => testClient();
const BUYER = '00000000-0000-7000-8000-0000000000e1';
const KG = 1_000_000;
const OK = { countWeight: { ok: true }, sealIntact: { ok: true }, labelMatches: { ok: true }, coaPresent: { ok: true }, expiryOk: { ok: true }, noDamage: { ok: true } };
const receiver = principal({ userId: '00000000-0000-7000-8000-0000000000e9', roles: ['receiving'] });
let kg: string;

before(async () => {
  await ensureSchema();
  kg = String((await sql()`insert into platform.uom_master (uom_code, uom_name, status) values ('KG', 'Kilogram', 'ACTIVE')
                       on conflict (uom_code) do update set uom_name = excluded.uom_name returning uom_id`)[0]!.uom_id);
});
after(async () => { mock.timers.reset(); await closeTestClient(); });

test('helper: the India day turns over at 18:30 UTC, and the month with it', () => {
  assert.equal(indiaDay(new Date('2026-12-20T18:29:59.999Z')), '2026-12-20');
  assert.equal(indiaDay(new Date('2026-12-20T18:30:00.000Z')), '2026-12-21', '00:00 in India');
  assert.equal(indiaDay(new Date('2026-12-20T23:59:00.000Z')), '2026-12-21', '05:29 in India, still the UTC day before');
  assert.equal(indiaMonth(new Date('2026-11-30T20:00:00.000Z')), '2026-12', '01:30 on 1 December in India');
  assert.equal(indiaDay(new Date('2026-12-31T19:00:00.000Z')), '2027-01-01');
});

test('receiving: a delivery received at 01:30 on 1 December in India is a 1 December GRN, numbered for December', async () => {
  const s = sql();
  const poId = randomUUID(), vendor = randomUUID(), item = randomUUID();
  await s`insert into procurement.purchase_order (purchase_order_id, po_number, vendor_id, status, created_by) values (${poId}, ${'PO-' + poId.slice(0, 6)}, ${vendor}, 'ISSUED', ${BUYER})`;
  await s`insert into procurement.purchase_order_items (purchase_order_item_id, purchase_order_id, material_id, ordered_qty, uom_id, rate, amount, status)
          values (${item}, ${poId}, ${randomUUID()}, 10, ${kg}, 100, 1000, 'ACTIVE')`;
  const gate = (await new GateService(inventoryDb()).createGateEntry({ purchaseOrderId: poId, vendorId: vendor, documents: [] } as never,
    principal({ userId: BUYER }))).gateEntry;
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-30T20:00:00.000Z') });
  let r;
  try {
    r = await new ReceivingService(s, new PolicyService(s)).submit({ gateEntryId: gate.gateEntryId, lines: [
      { poItemId: item, receivedBase: 10 * KG, checks: OK, supplierLotRef: 'SUP-REV7', certificateRef: 'COA-REV7' },
    ] }, receiver);
  } finally {
    mock.timers.reset();
  }
  const [g] = await s`select grn_date::text as day, grn_number from inventory.grn_master where grn_id = ${r.grnId as string}`;
  assert.equal(g!.day, '2026-12-01', 'the India day, not 30 November');
  assert.match(String(g!.grn_number), /^GRN-202612-/, 'numbered in the India month');
});

/** The receiving, packing and logistics files (and the lot and QC reads that sit on a receipt). */
const SCOPE = [
  'backend/api/src/prodfloor/receiving.service.ts',
  'backend/cluster-inventory/src/grn/grn.service.ts',
  'backend/api/src/floor-ops/packing.service.ts',
  'backend/api/src/floor-ops/logistics.service.ts',
  'backend/api/src/automation/incoming-qc-outcome.service.ts',
  'backend/api/src/prodfloor/lot-trace.service.ts',
  'backend/api/src/floor/floor-code.service.ts',
  'web/ws-mfg.js',
  // REV-7b: everything else that read a business day (planning, RFQ, notifier, expiry and overdue reads,
  // document numbers, money dates). The tests for these are in rev7b-india-day.test.ts.
  'backend/cluster-production/src/produce/produce-plan.service.ts',
  'backend/cluster-production/src/produce/produce-queue.service.ts',
  'backend/cluster-production/src/planning/reserve.ts',
  'backend/cluster-production/src/coa/coa.service.ts',
  'backend/cluster-procurement/src/po/po.service.ts',
  'backend/cluster-procurement/src/vendor/vendor.service.ts',
  'backend/cluster-procurement/src/requirement/requirement.service.ts',
  'backend/cluster-sales/src/orders/orders.service.ts',
  'backend/cluster-inventory/src/gate/gate.service.ts',
  'backend/cluster-inventory/src/batch/batch.service.ts',
  'backend/cluster-formula/src/imports/formula-import.service.ts',
  'backend/backend-kernel/src/events/payables-facts.ts',
  'backend/backend-kernel/src/events/lot-hold-gate.ts',
  'backend/api/src/automation/material-shortage.service.ts',
  'backend/api/src/bridge/importer.service.ts',
  'backend/api/src/dashboard/dashboard.service.ts',
  'backend/api/src/documents/documents.service.ts',
  'backend/api/src/facts/facts.service.ts',
  'backend/api/src/facts/supplier-facts.ts',
  'backend/api/src/fg-stock/fg-stock.service.ts',
  'backend/api/src/floor-ops/print.service.ts',
  'backend/api/src/floor/floor-queue.service.ts',
  'backend/api/src/floor/floor-station.service.ts',
  'backend/api/src/floor/pipeline.ts',
  'backend/api/src/imports/imports.service.ts',
  'backend/api/src/inventory-view/inventory-view.service.ts',
  'backend/api/src/notify/email-notifier.service.ts',
  'backend/api/src/planning/planning.service.ts',
  'backend/api/src/procanalytics/procanalytics.service.ts',
  'backend/api/src/prodfloor/payment-release.service.ts',
  'backend/api/src/prodfloor/raw-lot-retest.service.ts',
  'backend/api/src/ruh/ruh-facts.service.ts',
  'backend/api/src/ruh/ruh.contract.ts',
  'backend/api/src/shelf/shelf-task.service.ts',
];

test('guard: receiving, packing, logistics and (REV-7b) every other business day take no date from the UTC day or from the database session\'s zone', () => {
  const root = new URL('../../../../', import.meta.url);
  for (const f of SCOPE) {
    const src = readFileSync(new URL(f, root), 'utf8').split('\n')
      .filter((l) => !/^\s*(\*|\/\/|\/\*)/.test(l)).join('\n'); // comments may name the old faults
    assert.ok(!/new Date\(\)\.toISOString\(\)\.slice\(0, ?(7|10)\)/.test(src), `${f}: the UTC day`);
    assert.ok(!/\bcurrent_date\b/.test(src), `${f}: current_date is the session's day`);
    assert.ok(!/created_dt::date/.test(src), `${f}: a timestamp cast to a date in the session's zone`);
    // REV-7b
    assert.ok(!/\b\w+_dt::date/.test(src), `${f}: a timestamp cast to a date in the session's zone`);
    assert.ok(!/\b(min|max)\([\w.]+\)::date/.test(src), `${f}: an aggregated timestamp cast to a date in the session's zone`);
    assert.ok(!/date_trunc\('day'/.test(src), `${f}: a day boundary in the session's zone`);
    assert.ok(!/(_date|expiry)\w* <=? \(?now\(\)/.test(src), `${f}: a date compared with the session's instant`);
    assert.ok(f.startsWith('web/') || !/330 \* 60/.test(src), `${f}: a second India-day helper; use indiaDay from backend-kernel`);
  }
});
