/**
 * BR-3, BR-4, BR-5, FA-15, SYS-6b: RawProd's side of the four bridge contracts RAC OS built on lane/p1-f
 * (RAC OS docs/platform/17-cross-system-contracts.md 2.2a), and the worker heartbeat. Real Postgres.
 *
 *   BR-3   a requirement planning refused tells RAC OS why (ProductionRequirementBlocked), once per new code,
 *          and that it cleared (ProductionRequirementUnblocked) when it is planned; version 1, outside the
 *          requirement's own counter; its words never name the staff system by its old name.
 *   BR-4   the ready date moving by a day or more is sent once (ProductionEtaChanged), with the date before.
 *   BR-5   a receiving debit note and an incoming-QC rejection reach RAC OS Books, money in integer paise.
 *   gate   none of the five is queued until RAWPROD_BRIDGE_SEND turns it on (RAC OS production does not
 *          accept them yet: an unknown type parks, and holds that aggregate's later events behind it).
 *   FA-15  staff.attendance.changed is accepted like staff.access.revoked; a mixer RAC OS marks away today is
 *          not suggested and reads as unavailable; their open batch is flagged for reassignment, not moved.
 *   SYS-6b the public /health carries the worker's last-loop time and its age, and nothing else new.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/postgres-js';
import {
  bridgeSendOn, BRIDGE_SEND_ENV, BRIDGE_TYPES_AWAITING_RAC_OS, markRequirementBlocked, noteRequirementEta,
} from '@core/backend-kernel';
import { HealthController } from '../../../backend-kernel/src/health/health.controller.js';
import { BLOCK_MESSAGES, PickingService, MixingService, BatchService } from '@ra/cluster-production';
import { PlanningService } from '../../../cluster-production/src/planning/planning.service.js';
import { ImporterService } from '../bridge/importer.service.js';
import { validateInboundPayload } from '../bridge/contract.js';
import { sealSecret } from '../bridge/secret-box.js';
import { signBody } from '../bridge/signing.js';
import { etaOf, indiaDay } from '../produce/eta-signal-sweep.service.js';
import { WorkerHeartbeatService } from '../heartbeat/worker-heartbeat.service.js';
import { FloorCodeService } from '../floor/floor-code.service.js';
import { FloorStationService } from '../floor/floor-station.service.js';
import { GateService } from '../../../cluster-inventory/src/gate/gate.service.js';
import { PolicyService } from '../policy/policy.service.js';
import { ReceivingService } from '../prodfloor/receiving.service.js';
import { IncomingQcOutcomeService } from '../automation/incoming-qc-outcome.service.js';
import { ensureSchema, testClient, bridgeDb, productionDb, inventoryDb, principal, closeTestClient } from '../../../test-support/db.js';
import { requirement } from '../../../test-support/produce-fixtures.js';

const SECRET = 'rp-bridge-signals-secret';
const sql = () => testClient();
const tx = <T>(fn: (t: never) => Promise<T>) => drizzle(sql()).transaction((t) => fn(t as never));
const outbox = (type: string, aggregate: string) =>
  sql()`select payload from bridge.outbox where type = ${type} and aggregate_id = ${aggregate} order by seq`;
const ALL_ON = 'all';
let importer: ImporterService;

before(async () => {
  await ensureSchema();
  process.env.BRIDGE_HMAC_KEK = process.env.BRIDGE_HMAC_KEK ?? randomBytes(32).toString('base64');
  await sql()`insert into bridge.connector_config (id, enabled, webhook_url, hmac_secret_sealed)
            values ('default', true, 'https://rac.example.test/api/v1/bridge/rawprod/webhooks/in', ${sealSecret(SECRET)})
            on conflict (id) do update set enabled = true, webhook_url = excluded.webhook_url, hmac_secret_sealed = excluded.hmac_secret_sealed`;
  importer = new ImporterService(bridgeDb(), sql());
});
beforeEach(() => { delete process.env[BRIDGE_SEND_ENV]; });
after(async () => { delete process.env[BRIDGE_SEND_ENV]; await closeTestClient(); });

/* ── the gate ─────────────────────────────────────────────────────────────────────────────────────── */

test('gate: the six types are off with no setting, on by name or by "all"; a type RAC OS already accepts is never gated', () => {
  assert.deepEqual([...BRIDGE_TYPES_AWAITING_RAC_OS].sort(), ['ProductionEtaChanged', 'ProductionRequirementBlocked', 'ProductionRequirementUnblocked',
    'procurement.debit_note.raised', 'procurement.vendor_credit.qc_rejected', 'production.station.reached' /* FOUR-STATIONS */]);
  for (const t of BRIDGE_TYPES_AWAITING_RAC_OS) {
    assert.equal(bridgeSendOn(t, {}), false);
    assert.equal(bridgeSendOn(t, { [BRIDGE_SEND_ENV]: 'all' }), true);
  }
  assert.equal(bridgeSendOn('ProductionEtaChanged', { [BRIDGE_SEND_ENV]: ' ProductionEtaChanged , procurement.debit_note.raised' }), true);
  assert.equal(bridgeSendOn('ProductionRequirementBlocked', { [BRIDGE_SEND_ENV]: 'ProductionEtaChanged' }), false);
  assert.equal(bridgeSendOn('inventory.grn.created', {}), true);
  assert.equal(bridgeSendOn('ProductionScheduled', {}), true);
});

/* ── BR-3 ─────────────────────────────────────────────────────────────────────────────────────────── */

test('BR-3: no block words name the staff system by its old name (they travel to RAC OS as `words`)', () => {
  for (const [code, words] of Object.entries(BLOCK_MESSAGES)) assert.doesNotMatch(words, /alembic/i, code);
  // RAW-NAME (owner, 20 Dec 2026): the staff system is RAW OS; RAW OS keys a block on its code, the words are display.
  assert.match(BLOCK_MESSAGES.CUSTOMER_HOLD!, /RAW OS/);
  assert.match(BLOCK_MESSAGES.QTY_NOT_IN_KG!, /RAW OS/);
  for (const [code, words] of Object.entries(BLOCK_MESSAGES)) assert.doesNotMatch(words, /RAC OS/, code);
});

test('BR-3: switched off, a block is recorded on the requirement and nothing is queued', async () => {
  const r = await requirement({ sku: `BR3-OFF-${randomUUID().slice(0, 6)}` });
  assert.equal(await tx((t) => markRequirementBlocked(t, r.id, 'NO_APPROVED_FORMULA', BLOCK_MESSAGES.NO_APPROVED_FORMULA!)), true);
  const [row] = await sql()`select produce_block_reason from bridge.production_requirement where alembic_requirement_id = ${r.id}`;
  assert.equal(row!.produce_block_reason, 'NO_APPROVED_FORMULA');
  assert.equal((await outbox('ProductionRequirementBlocked', r.id)).length, 0);
});

test('BR-3: a new block is sent once in RAC OS\'s shape, version 1 outside the requirement counter; a repeat is not news; planning sends Unblocked', async () => {
  process.env[BRIDGE_SEND_ENV] = ALL_ON;
  const r = await requirement({ sku: `BR3-${randomUUID().slice(0, 6)}` });
  const [ref] = await sql()`select order_ref, last_emitted_version from bridge.production_requirement where alembic_requirement_id = ${r.id}`;
  await tx((t) => markRequirementBlocked(t, r.id, 'NO_APPROVED_FORMULA', BLOCK_MESSAGES.NO_APPROVED_FORMULA!));
  await tx((t) => markRequirementBlocked(t, r.id, 'NO_APPROVED_FORMULA', BLOCK_MESSAGES.NO_APPROVED_FORMULA!)); // the sweep's retry
  let sent = await outbox('ProductionRequirementBlocked', r.id);
  assert.equal(sent.length, 1, 'the same code again is not news');
  const p = sent[0]!.payload as Record<string, unknown>;
  assert.deepEqual(Object.keys(p).filter((k) => !k.startsWith('_')).sort(), ['blocked_at', 'code', 'order_ref', 'requirement_id', 'words']);
  assert.equal(p.order_ref, ref!.order_ref);
  assert.equal(p.requirement_id, r.id);
  assert.equal(p.code, 'NO_APPROVED_FORMULA');
  assert.equal(p.words, 'Formula not on file');
  assert.match(String(p.blocked_at), /^\d{4}-\d{2}-\d{2}T[0-9:.]+Z$/);
  assert.equal(p._correlation_id, r.correlationId, 'the journey\'s correlation id, as transport metadata');
  assert.equal('_bridge_version' in p, false, 'no requirement version: the relay sends it as version 1');
  const [after1] = await sql()`select last_emitted_version from bridge.production_requirement where alembic_requirement_id = ${r.id}`;
  assert.equal(Number(after1!.last_emitted_version), Number(ref!.last_emitted_version), 'the requirement\'s own counter did not move');

  // A different reason is news.
  await tx((t) => markRequirementBlocked(t, r.id, 'RAW_SHORT', BLOCK_MESSAGES.RAW_SHORT!));
  sent = await outbox('ProductionRequirementBlocked', r.id);
  assert.deepEqual(sent.map((s) => (s.payload as Record<string, unknown>).code), ['NO_APPROVED_FORMULA', 'RAW_SHORT']);

  // Planned: the block clears and RAC OS hears so, after the block.
  const planning = new PlanningService(productionDb(), { async resolveManufacturingInstruction() { return null; }, async resolvePickList() { return []; } } as never);
  const orderId = randomUUID();
  await productionDb().transaction((t) => planning.linkRequirementTx(t as never, r.id, orderId));
  const cleared = await outbox('ProductionRequirementUnblocked', r.id);
  assert.equal(cleared.length, 1);
  const c = cleared[0]!.payload as Record<string, unknown>;
  assert.deepEqual(Object.keys(c).filter((k) => !k.startsWith('_')).sort(), ['cleared_at', 'order_ref', 'requirement_id']);
  assert.ok(Date.parse(String(c.cleared_at)) >= Date.parse(String((sent[1]!.payload as Record<string, unknown>).blocked_at)));
  const [row] = await sql()`select produce_block_reason from bridge.production_requirement where alembic_requirement_id = ${r.id}`;
  assert.equal(row!.produce_block_reason, null);

  // A requirement planned with no block before sends no Unblocked.
  const plain = await requirement({ sku: `BR3-P-${randomUUID().slice(0, 6)}` });
  await productionDb().transaction((t) => planning.linkRequirementTx(t as never, plain.id, randomUUID()));
  assert.equal((await outbox('ProductionRequirementUnblocked', plain.id)).length, 0);
});

/* ── BR-4 ─────────────────────────────────────────────────────────────────────────────────────────── */

test('BR-4: a ready date is sent once; the same date again sends nothing; a move of a day sends the new date with the old one', async () => {
  const r = await requirement({ sku: `BR4-${randomUUID().slice(0, 6)}` });
  assert.equal(await tx((t) => noteRequirementEta(t, r.id, '2027-01-10', 'plan')), false, 'off: nothing');
  process.env[BRIDGE_SEND_ENV] = 'ProductionEtaChanged';
  assert.equal(await tx((t) => noteRequirementEta(t, r.id, '2027-01-10', 'plan')), true);
  assert.equal(await tx((t) => noteRequirementEta(t, r.id, '2027-01-10', 'queue')), false, 'the same date is not news');
  assert.equal(await tx((t) => noteRequirementEta(t, r.id, '2027-01-14', 'rest')), true);
  const sent = (await outbox('ProductionEtaChanged', r.id)).map((s) => s.payload as Record<string, unknown>);
  assert.equal(sent.length, 2);
  assert.deepEqual(Object.keys(sent[0]!).filter((k) => !k.startsWith('_')).sort(),
    ['basis', 'changed_at', 'order_ref', 'previous_ready_by', 'ready_by', 'requirement_id']);
  assert.deepEqual([sent[0]!.ready_by, sent[0]!.basis, sent[0]!.previous_ready_by], ['2027-01-10', 'plan', null]);
  assert.deepEqual([sent[1]!.ready_by, sent[1]!.basis, sent[1]!.previous_ready_by], ['2027-01-14', 'rest', '2027-01-10']);
  assert.equal('_bridge_version' in sent[0]!, false);
});

test('BR-4: what the sweep tells RAC OS from a ready_date reading: India date, basis by evidence, nothing for unplanned or unmeasured', () => {
  assert.equal(indiaDay('2027-01-10T20:00:00.000Z'), '2027-01-11', '01:30 next day in India');
  const base = { orderRef: 'SO-1', sku: 'X', atRisk: false, lateByDays: 0, evidence: '' };
  assert.deepEqual(etaOf({ ...base, stage: 'MACERATING', readyBy: '2027-02-01T00:00:00Z', basis: 'maceration' }), { readyBy: '2027-02-01', basis: 'rest' });
  assert.deepEqual(etaOf({ ...base, stage: 'ON_FLOOR', readyBy: '2027-02-01T00:00:00Z', basis: 'floor_prediction' }), { readyBy: '2027-02-01', basis: 'queue' });
  assert.deepEqual(etaOf({ ...base, stage: 'PLANNED', readyBy: '2027-02-01T00:00:00Z', basis: 'cover_lead_time' }), { readyBy: '2027-02-01', basis: 'plan' });
  assert.equal(etaOf({ ...base, stage: 'NOT_PLANNED', readyBy: '2027-02-01T00:00:00Z', basis: 'cover_lead_time' }), null);
  assert.equal(etaOf({ ...base, stage: 'FLOOR_DONE', readyBy: null, basis: 'none' }), null);
  assert.equal(etaOf(null), null);
});

/* ── BR-5 ─────────────────────────────────────────────────────────────────────────────────────────── */

const KG = 1_000_000;
const OK = { countWeight: { ok: true }, sealIntact: { ok: true }, labelMatches: { ok: true }, coaPresent: { ok: true }, expiryOk: { ok: true }, noDamage: { ok: true } };
const receiver = principal({ userId: '00000000-0000-7000-8000-0000000000b5', roles: ['receiving'] });

async function shortDelivery() {
  const s = sql();
  const kg = String((await s`insert into platform.uom_master (uom_code, uom_name, status) values ('KG', 'Kilogram', 'ACTIVE')
                       on conflict (uom_code) do update set uom_name = excluded.uom_name returning uom_id`)[0]!.uom_id);
  const poId = randomUUID(), vendor = randomUUID(), item = randomUUID(), material = randomUUID(), tag = randomUUID().slice(0, 6).toUpperCase();
  await s`insert into procurement.vendor_details (vendor_id, vendor_code, vendor_name, gstin) values (${vendor}, ${'V' + tag}, ${'Vendor ' + tag}, '23AAAAA0000A1Z5')`;
  await s`insert into masterdata.material (material_id, material_code, material_name, status) values (${material}, ${'MAT-' + tag}, 'BR5 material', 'ACTIVE')`;
  await s`insert into procurement.purchase_order (purchase_order_id, po_number, vendor_id, status, created_by) values (${poId}, ${'PO-' + tag}, ${vendor}, 'ISSUED', 'x')`;
  await s`insert into procurement.purchase_order_items (purchase_order_item_id, purchase_order_id, material_id, ordered_qty, uom_id, rate, amount, status)
          values (${item}, ${poId}, ${material}, 10, ${kg}, 100, 1000, 'ACTIVE')`;
  const gate = (await new GateService(inventoryDb()).createGateEntry({ purchaseOrderId: poId, vendorId: vendor, documents: [] } as never, principal({ userId: receiver.userId }))).gateEntry;
  const r = await new ReceivingService(s, new PolicyService(s)).submit({ gateEntryId: gate.gateEntryId, finalDelivery: true, lines: [
    { poItemId: item, receivedBase: 6 * KG, checks: OK, supplierLotRef: 'SUP-BR5', certificateRef: 'COA-BR5' },
  ] }, receiver);
  return { poId, item, material, tag, r };
}

test('BR-5: switched off, a debit note is raised and nothing is queued', async () => {
  const d = await shortDelivery();
  assert.ok(d.r.debitNote, 'a short final delivery raises a debit note');
  assert.equal((await outbox('procurement.debit_note.raised', d.poId)).length, 0);
});

test('BR-5: a debit note reaches RAC OS Books in integer paise, its lines in the PO unit, keyed to the root PO', async () => {
  process.env[BRIDGE_SEND_ENV] = ALL_ON;
  const d = await shortDelivery();
  const dn = d.r.debitNote as Record<string, unknown>;
  const sent = await outbox('procurement.debit_note.raised', d.poId);
  assert.equal(sent.length, 1);
  const p = sent[0]!.payload as Record<string, unknown>;
  assert.deepEqual(Object.keys(p).sort(), ['amount_paise', 'debit_note_id', 'debit_note_number', 'grn_id', 'lines', 'po_id', 'raised_at', 'reason', 'vendor']);
  assert.equal(p.debit_note_id, dn.debitNoteId);
  assert.equal(p.po_id, d.poId);
  assert.equal(p.grn_id, d.r.grnId);
  assert.ok(Number.isSafeInteger(p.amount_paise) && (p.amount_paise as number) > 0);
  assert.equal(p.amount_paise, Number(dn.amountPaise));
  const lines = p.lines as Array<Record<string, unknown>>;
  assert.equal(lines.length, 1);
  // What the receiving rule debited (rejected + short), in base mg, read back in the PO line's kg.
  const decided = (d.r.lines as Array<{ rejectedBase: number; shortBase: number }>)[0]!;
  const debitedKg = String((decided.rejectedBase + decided.shortBase) / KG);
  assert.ok(Number(debitedKg) > 0);
  assert.deepEqual([lines[0]!.po_line_id, lines[0]!.material_code, lines[0]!.qty, lines[0]!.uom], [d.item, 'MAT-' + d.tag, debitedKg, 'KG']);
  assert.ok(lines.reduce((n, l) => n + (l.amount_paise as number), 0) <= (p.amount_paise as number));
  const v = p.vendor as Record<string, unknown>;
  assert.equal(v.vendor_code, 'V' + d.tag);
  assert.equal('bank_account_number' in v, false, 'no bank details cross (H-S3)');
});

test('BR-5: incoming QC rejecting a received lot reaches RAC OS as the rejection (quantity, no amount)', async () => {
  process.env[BRIDGE_SEND_ENV] = 'procurement.vendor_credit.qc_rejected';
  const d = await shortDelivery();
  const [lot] = await sql()`select b.rm_batch_id::text as id, b.status, gi.grn_item_id::text as line from inventory.rm_batch_master b
                              join inventory.grn_items gi on gi.grn_item_id = b.grn_item_id where gi.grn_id = ${d.r.grnId as string}`;
  assert.ok(lot, 'the receipt made a raw lot');
  await sql()`update inventory.rm_batch_master set status = 'QUARANTINE' where rm_batch_id = ${lot!.id}`;
  const inspection = randomUUID();
  await (new IncomingQcOutcomeService(sql()) as unknown as { applyOne(id: string, t: string, p: unknown): Promise<void> })
    .applyOne(inspection, 'quality.qc.failed', { rmBatchId: lot!.id });
  const sent = await outbox('procurement.vendor_credit.qc_rejected', d.poId);
  assert.equal(sent.length, 1);
  const p = sent[0]!.payload as Record<string, unknown>;
  assert.deepEqual(Object.keys(p).sort(), ['grn_id', 'grn_line_id', 'inspection_ref', 'material_code', 'po_id', 'rejected_at', 'rejected_qty', 'uom', 'vendor']);
  assert.deepEqual([p.grn_id, p.grn_line_id, p.po_id, p.material_code, p.inspection_ref], [d.r.grnId, lot!.line, d.poId, 'MAT-' + d.tag, inspection]);
  assert.ok(Number(p.rejected_qty) > 0);
  assert.equal('amount' in p || 'amount_paise' in p, false);
  assert.equal((await outbox('procurement.debit_note.raised', d.poId)).length, 0, 'only the type switched on is queued');
});

/* ── FA-15 ────────────────────────────────────────────────────────────────────────────────────────── */

function attendance(staffId: string, status: string, date: string, at = new Date().toISOString()) {
  return {
    event_id: randomUUID(), version: 1, type: 'staff.attendance.changed', org_id: randomUUID(), correlation_id: randomUUID(),
    causation_id: null, occurred_at: new Date().toISOString(), source: 'alembic',
    aggregate: { type: 'staff_access', id: staffId }, payload: { staff_id: staffId, date, status, at },
  };
}
function send(env: unknown) {
  const body = JSON.stringify(env);
  return importer.handleAlembicEvent(body, signBody(body, SECRET));
}
const today = () => indiaDay(new Date().toISOString())!;
async function mixer(subject: string | null) {
  const id = randomUUID();
  await sql()`insert into iam.role_master (role_code, role_name, status) values ('mixer', 'mixer', 'ACTIVE') on conflict (role_code) do nothing`;
  await sql()`insert into iam.user_master (user_id, user_name, email, is_active, status, alembic_subject, created_by, updated_by)
              values (${id}, ${'Mixer ' + id.slice(0, 4)}, ${`fa15-${id.slice(0, 8)}@test.local`}, true, 'ACTIVE', ${subject}, 't', 't')`;
  await sql()`insert into iam.user_role_mapping (user_id, role_id, status) select ${id}, role_id, 'ACTIVE' from iam.role_master where role_code = 'mixer'`;
  return id;
}
async function openJob(mixerId: string) {
  const id = randomUUID();
  await sql()`insert into production.floor_job (floor_job_id, job_no, production_order_id, material_pick_list_id, stage, mixer_assigned_to, mixer_assigned_dt)
              values (${id}, ${'FJ-' + id.slice(0, 8)}, ${randomUUID()}, ${randomUUID()}, 'MIX', ${mixerId}, now())`;
  return id;
}

test('FA-15: staff.attendance.changed is validated like RAC OS sends it; a bad status or date is refused permanently', async () => {
  const sid = randomUUID();
  assert.deepEqual(validateInboundPayload('staff.attendance.changed', { staff_id: sid, date: '2026-12-20', status: 'leave', at: new Date().toISOString() }), []);
  assert.deepEqual(validateInboundPayload('staff.attendance.changed', { staff_id: sid, date: '2026-12-20', status: 'gone', at: new Date().toISOString() }).length > 0, true);
  const r = await send(attendance(sid, 'present', '20-12-2026'));
  assert.equal(r.status, 400);
  assert.equal(r.body.outcome, 'bad_payload');
});

test('FA-15: a mixer RAC OS marks away today is not suggested, reads unavailable, and their open batch is flagged for reassignment (not moved)', async () => {
  const subjA = randomUUID(), subjB = randomUUID();
  const a = await mixer(subjA), b = await mixer(subjB);
  const others = await sql()`select u.user_id::text as id from iam.user_master u join iam.user_role_mapping m on m.user_id = u.user_id
                               join iam.role_master r on r.role_id = m.role_id where r.role_code = 'mixer' and u.is_active and u.user_id not in (${a}, ${b})`;
  await sql()`update iam.user_master set is_active = false where user_id::text = any(${others.map((o) => o.id)}::text[])`;
  const codes = new FloorCodeService(sql());
  const vault = { async resolveManufacturingInstruction() { return null; }, async resolvePickList() { return null; } };
  const stations = new FloorStationService(sql(), codes, new PickingService(productionDb(), vault as never), new MixingService(productionDb()), new BatchService(productionDb()));
  const available = (id: string) => (stations as unknown as { mixerAvailable(s: unknown, id: string): Promise<boolean> }).mixerAvailable(sql(), id);
  try {
    const jobA = await openJob(a); // A holds one open batch; B holds two, so A is the suggestion while present
    await openJob(b); await openJob(b);
    const other = randomUUID();
    assert.equal((await stations.suggestMixer(sql(), other))?.userId, a, 'no mark is not absence');
    assert.equal(await available(a), true);

    assert.equal((await send(attendance(subjA, 'present', today()))).body.outcome, 'applied');
    assert.equal((await stations.suggestMixer(sql(), other))?.userId, a);

    const out = attendance(subjA, 'checked_out', today());
    assert.equal((await send(out)).body.outcome, 'applied');
    assert.equal((await send(out)).body.outcome, 'already_seen');
    assert.equal((await stations.suggestMixer(sql(), other))?.userId, b, 'checked out: the other mixer');
    assert.equal(await available(a), false);
    const [held] = await sql()`select mixer_assigned_to from production.floor_job where floor_job_id = ${jobA}`;
    assert.equal(held!.mixer_assigned_to, a, 'nothing is reassigned on its own');
    const alerts = await sql()`select kind, title, roles from production.produce_alert where ref_id = ${jobA}`;
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0]!.kind, 'mixer_away');
    assert.match(String(alerts[0]!.title), /checked out/);
    const view = await stations.mixAssignment(jobA).catch(() => null); // the job has no order rows; the read is optional here
    if (view?.assigned) assert.equal(view.assigned.attendance, 'checked_out');

    // A later check-in the same day wins (latest `at`).
    await send(attendance(subjA, 'present', today(), new Date(Date.now() + 1000).toISOString()));
    assert.equal(await available(a), true);
    // Leave on another day does not touch today.
    await send(attendance(subjB, 'leave', '2099-01-01'));
    assert.equal(await available(b), true);
  } finally {
    await sql()`update iam.user_master set is_active = true where user_id::text = any(${others.map((o) => o.id)}::text[])`;
    await sql()`update production.floor_job set stage = 'DONE' where mixer_assigned_to in (${a}, ${b})`;
  }
});

/* ── SYS-6b ───────────────────────────────────────────────────────────────────────────────────────── */

test('SYS-6b: /health shows the worker\'s last loop and its age, and nothing else new', async () => {
  await new WorkerHeartbeatService(sql()).beat();
  const h = await new HealthController(sql()).check();
  assert.equal(h.status, 'ok');
  assert.ok(h.worker, 'the worker field is there once a stamp exists');
  assert.deepEqual(Object.keys(h.worker!).sort(), ['age_s', 'last_loop_at']);
  assert.ok(Math.abs(Date.parse(h.worker!.last_loop_at) - Date.now()) < 60_000);
  assert.ok(Number.isInteger(h.worker!.age_s) && h.worker!.age_s >= 0 && h.worker!.age_s < 60);
  /* PLT-3 added `backup` (platform.backup_run's latest run and latest good one); it is the only addition, and its
     own keys are pinned too, so "nothing else new" still holds for both levels. */
  assert.deepEqual(Object.keys(h).sort(), ['at', 'backup', 'deps', 'status', 'worker']);
  assert.deepEqual(Object.keys(h.backup!).sort(), ['lastOkAt', 'lastRunAt', 'ok']);
});

/* ── on the wire ──────────────────────────────────────────────────────────────────────────────────── */

test('relay: a block goes out as version 1 of the requirement aggregate with its journey id; a debit note as the purchase order; no transport keys', async () => {
  process.env[BRIDGE_SEND_ENV] = ALL_ON;
  // Other tests' unsent rows are not this test's to deliver (same isolation as br1r-relay-order.test.ts).
  await sql()`update bridge.outbox set published_at = now() where published_at is null`;
  const r = await requirement({ sku: `WIRE-${randomUUID().slice(0, 6)}` });
  await tx((t) => markRequirementBlocked(t, r.id, 'RAW_SHORT', BLOCK_MESSAGES.RAW_SHORT!));
  const d = await shortDelivery();
  const { BridgeRelayService } = await import('../bridge/relay.service.js');
  const relay = new BridgeRelayService(bridgeDb());
  const bodies: Array<Record<string, unknown>> = [];
  relay.fetchImpl = async (_url, init) => { bodies.push(JSON.parse(String(init?.body ?? '{}'))); return new Response('{"outcome":"applied"}', { status: 200 }); };
  try {
    await relay.drain();
  } finally {
    relay.onModuleDestroy();
  }
  const block = bodies.find((b) => b.type === 'ProductionRequirementBlocked')!;
  assert.ok(block, 'the block was sent');
  assert.equal(block.version, 1);
  assert.deepEqual(block.aggregate, { type: 'production_requirement', id: r.id });
  assert.equal(block.correlation_id, r.correlationId);
  assert.equal(block.org_id, r.orgId);
  assert.equal(Object.keys(block.payload as object).some((k) => k.startsWith('_')), false);
  const dn = bodies.find((b) => b.type === 'procurement.debit_note.raised')!;
  assert.ok(dn, 'the debit note was sent');
  assert.deepEqual(dn.aggregate, { type: 'purchase_order', id: d.poId });
  assert.equal(dn.version, 1);
});
