/**
 * FA-3 (gap-audit rawprod.md, review-full.md CONFIRMED): a drum that arrived without its certificate of
 * analysis needed only a reason at the kiosk. FA-1 stored the words; nothing read them. No task, nobody
 * at incoming QC was told, and nothing could record the CoA when the vendor finally sent it.
 *
 * Now:
 *   - the Test queue (incoming QC) says "CoA owed: <the receiver's words>" on that lot's inspection;
 *   - Ruh raises `receiving.coa_owed` for QC and purchase once a lot has waited receiving.coaOwedHours;
 *   - QC or purchase records the CoA reference when it arrives (once; audited), which clears both.
 * A lot with no receipt record of a missing CoA (old or imported) is never called "owed": we do not
 * claim what we do not hold. RawProd sends no email, so the vendor chase is the task, not a mail.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { uuidv7 } from '@core/data-kernel';
import { ensureSchema, testClient, inventoryDb, qualityDb, principal, closeTestClient } from '../../../test-support/db.js';
import { GateService } from '../../../cluster-inventory/src/gate/gate.service.js';
import { InspectionsService } from '../../../cluster-quality/src/inspections/inspections.service.js';
import { PolicyService } from '../policy/policy.service.js';
import { ReceivingService } from '../prodfloor/receiving.service.js';
import { LotTraceService } from '../prodfloor/lot-trace.service.js';
import { FloorCodeService } from '../floor/floor-code.service.js';
import { RuhFactsService } from '../ruh/ruh-facts.service.js';
import { detectQc, DETECTOR_KINDS } from '../ruh/ruh-detectors.js';
import { RUH_DEFAULTS } from '../ruh/ruh-settings.service.js';

const sql = () => testClient();
let gate: GateService, recv: ReceivingService, lots: LotTraceService;
let kg: string;
const BUYER = '00000000-0000-7000-8000-0000000000d1';
const KG = 1_000_000;
const OK = { countWeight: { ok: true }, sealIntact: { ok: true }, labelMatches: { ok: true }, coaPresent: { ok: true }, expiryOk: { ok: true }, noDamage: { ok: true } };
const NO_COA = { ...OK, coaPresent: { ok: false, reason: 'Vendor to mail the CoA' } };
const receiver = principal({ userId: '00000000-0000-7000-8000-0000000000d9', roles: ['receiving'] });
const qcUser = principal({ userId: '00000000-0000-7000-8000-0000000000da', roles: ['qc'] });

before(async () => {
  await ensureSchema();
  const s = sql();
  kg = String((await s`insert into platform.uom_master (uom_code, uom_name, status) values ('KG', 'Kilogram', 'ACTIVE')
                       on conflict (uom_code) do update set uom_name = excluded.uom_name returning uom_id`)[0]!.uom_id);
  gate = new GateService(inventoryDb());
  recv = new ReceivingService(s, new PolicyService(s));
  lots = new LotTraceService(s, new FloorCodeService(s));
});
after(async () => { await closeTestClient(); });

async function delivered() {
  const s = sql();
  const poId = randomUUID(), vendor = randomUUID(), a = randomUUID(), b = randomUUID();
  await s`insert into procurement.purchase_order (purchase_order_id, po_number, vendor_id, status, created_by) values (${poId}, ${'PO-' + poId.slice(0, 6)}, ${vendor}, 'ISSUED', ${BUYER})`;
  for (const id of [a, b]) await s`insert into procurement.purchase_order_items (purchase_order_item_id, purchase_order_id, material_id, ordered_qty, uom_id, rate, amount, status)
            values (${id}, ${poId}, ${randomUUID()}, 10, ${kg}, 100, 1000, 'ACTIVE')`;
  const ge = (await gate.createGateEntry({ purchaseOrderId: poId, vendorId: vendor, documents: [] } as never, principal({ userId: BUYER }))).gateEntry;
  const r = await recv.submit({ gateEntryId: ge.gateEntryId, lines: [
    { poItemId: a, receivedBase: 10 * KG, checks: OK, supplierLotRef: 'S-1', certificateRef: 'COA-1' },
    { poItemId: b, receivedBase: 10 * KG, checks: NO_COA, supplierLotRef: 'S-2' },
  ] }, receiver);
  const rm = await s`select b.rm_batch_id::text as id, b.batch_number, gi.purchase_order_item_id::text as po_item
                       from inventory.rm_batch_master b join inventory.grn_items gi on gi.grn_item_id = b.grn_item_id
                      where gi.grn_id = ${r.grnId as string}`;
  const of = (p: string) => rm.find((x) => x.po_item === p)!;
  return { withCoa: of(a), owed: of(b) };
}

test('Ruh: a lot owed its CoA past the threshold raises receiving.coa_owed for QC and purchase; one with a CoA does not', async () => {
  const { withCoa, owed } = await delivered();
  const facts = await new RuhFactsService(sql(), {} as never).qc(new Date(Date.now() + 48 * 3_600_000));
  const ids = facts.coaOwed.map((c) => c.rmBatchId);
  assert.ok(ids.includes(owed.id as string), 'the owed lot is a fact');
  assert.ok(!ids.includes(withCoa.id as string), 'a lot with its CoA is not');
  const mine = facts.coaOwed.find((c) => c.rmBatchId === owed.id)!;
  assert.equal(mine.reason, 'Vendor to mail the CoA');
  const out = detectQc({ ...facts, coaOwed: [mine] }, { ...RUH_DEFAULTS });
  const i = out.find((x) => x.kind === 'receiving.coa_owed')!;
  assert.ok(i, 'the insight is raised');
  assert.deepEqual([...i.audienceRoles].sort(), ['procurement', 'qc']);
  assert.match(i.body, /Vendor to mail the CoA/);
  assert.ok((DETECTOR_KINDS.qc as readonly string[]).includes('receiving.coa_owed'), 'in the qc group, so it clears');
  assert.equal(detectQc({ ...facts, coaOwed: [{ ...mine, ageHours: 1 }] }, { ...RUH_DEFAULTS }).some((x) => x.kind === 'receiving.coa_owed'), false, 'not before the threshold');
});

test('Test queue: the inspection of a lot owed its CoA says so, with the receiver\'s words', async () => {
  const { withCoa, owed } = await delivered();
  const s = sql();
  // uuidv7 like the service mints, so the newest sit on the Test queue's first page however full the DB is.
  for (const l of [withCoa, owed]) await s`insert into quality.qc_inspections (qc_inspection_id, rm_batch_id, overall_result, status) values (${uuidv7()}, ${l.id as string}, 'PENDING', 'PENDING')`;
  // Every page (the shared test DB holds other files' inspections, with random ids that sort anywhere).
  const svcQ = new InspectionsService(qualityDb());
  const by = new Map<string, Record<string, unknown>>();
  let cursor: string | undefined;
  do {
    const page = await svcQ.listInspections({ limit: 200, cursor } as never);
    for (const r of page.items) by.set(String(r.rmBatchId), r);
    cursor = (page as unknown as { nextCursor?: string | null }).nextCursor ?? undefined;
  } while (cursor && !(by.has(owed.id as string) && by.has(withCoa.id as string)));
  assert.equal(by.get(owed.id as string)!.coaOwed, 'CoA owed: Vendor to mail the CoA');
  assert.equal(by.get(withCoa.id as string)!.coaOwed, null);
});

test('recording the CoA when it arrives: once, audited, and the lot is no longer owed', async () => {
  const { withCoa, owed } = await delivered();
  await assert.rejects(() => lots.recordCoa(owed.batch_number as string, { certificateRef: '  ' }, qcUser), /CoA reference/);
  const out = await lots.recordCoa(owed.batch_number as string, { certificateRef: 'COA-LATE-9' }, qcUser);
  assert.equal(out.certificateRef, 'COA-LATE-9');
  const s = sql();
  const [rb] = await s`select certificate_ref from inventory.rm_batch_master where rm_batch_id = ${owed.id as string}`;
  assert.equal(rb!.certificate_ref, 'COA-LATE-9');
  const [ev] = await s`select actor_id::text as actor, after from platform.audit_events where action = 'raw_lot.coa_recorded' and entity_id = ${owed.id as string}`;
  assert.equal(ev!.actor, qcUser.userId);
  await assert.rejects(() => lots.recordCoa(owed.batch_number as string, { certificateRef: 'COA-OTHER' }, qcUser), /already/i);
  await assert.rejects(() => lots.recordCoa(withCoa.batch_number as string, { certificateRef: 'X' }, qcUser), /already/i);
  const facts = await new RuhFactsService(s, {} as never).qc(new Date(Date.now() + 48 * 3_600_000));
  assert.ok(!facts.coaOwed.some((c) => c.rmBatchId === owed.id), 'no longer owed');
});

test('the screens: Test queue shows the CoA owed column; the recall card can record a CoA', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
  const shell = readFileSync(join(root, 'web/shell.js'), 'utf8');
  assert.match(shell, /'\/v1\/qc-inspections': \[[^\]]*'coaOwed'/);
  const floorb = readFileSync(join(root, 'web/ws-floorb.js'), 'utf8');
  assert.match(floorb, /\/v1\/prodfloor\/raw-lots\/' \+ encodeURIComponent\([^)]*\) \+ '\/coa'/);
  const ctl = readFileSync(join(root, 'backend/api/src/prodfloor/prodfloor.controller.ts'), 'utf8');
  assert.match(ctl, /@Post\('v1\/prodfloor\/raw-lots\/:id\/coa'\)/);
  for (const d of ['web', 'web-platform', 'web-vault']) assert.match(readFileSync(join(root, d, 'ruh.js'), 'utf8'), /'receiving\.coaOwedHours'/);
});
