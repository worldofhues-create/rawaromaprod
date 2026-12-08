/**
 * C25f on a real Postgres: a customer return arrives over the bridge and runs the floor flow in reverse.
 *   - `customer.return.authorised` (signed, as RAC OS sends it) is applied once; a bad payload is a
 *     permanent 400 and records nothing; a second delivery of the same event is already_seen.
 *   - receiving: by the return number or the waybill, scanned (typed needs a reason), once; label printed.
 *   - inspection per line: RESTOCK puts the quantity back into the lot's availability (a contra row on the
 *     FG consumption ledger, in the lot's unit); QUARANTINE and SCRAP need a reason and leave it as it is.
 *     Each writes an append-only step, an audit row, and a label.
 *   - fail closed: no restock without the lot label, into a lot the return does not name, into a lot that
 *     did not pass QC, or of more than ever left the lot.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import 'reflect-metadata';
import { ImporterService } from '../bridge/importer.service.js';
import { sealSecret } from '../bridge/secret-box.js';
import { signBody } from '../bridge/signing.js';
import { validateInboundPayload, INBOUND_FROM_ALEMBIC } from '../bridge/contract.js';
import { ensureSchema, bridgeDb, testClient, closeTestClient, principal } from '../../../test-support/db.js';
import { PrintService } from '../floor-ops/print.service.js';
import { DevicesService } from '../floor-ops/devices.service.js';
import { FactoryReturnsService } from '../floor-ops/factory-returns.service.js';

const SECRET = 'c25f-returns-test-secret';
const sql = () => testClient();
const tag = () => randomUUID().slice(0, 6).toUpperCase();
const receiver = principal({ userId: randomUUID(), roles: ['warehouse'] });
const qc = principal({ userId: randomUUID(), roles: ['qc'] });
let importer: ImporterService, returns: FactoryReturnsService;

before(async () => {
  await ensureSchema();
  process.env.BRIDGE_HMAC_KEK = process.env.BRIDGE_HMAC_KEK ?? randomBytes(32).toString('base64');
  await sql()`insert into bridge.connector_config (id, enabled, hmac_secret_sealed) values ('default', true, ${sealSecret(SECRET)})
              on conflict (id) do update set hmac_secret_sealed = excluded.hmac_secret_sealed`;
  importer = new ImporterService(bridgeDb(), sql());
  returns = new FactoryReturnsService(sql(), new PrintService(sql(), new DevicesService(sql())));
});
after(closeTestClient);

const send = (env: Record<string, unknown>) => { const body = JSON.stringify(env); return importer.handleAlembicEvent(body, signBody(body, SECRET)); };
const authorised = (returnId: string, payload: Record<string, unknown>, eventId = randomUUID()) => ({
  event_id: eventId, version: 1, type: 'customer.return.authorised', org_id: randomUUID(), correlation_id: randomUUID(), causation_id: null,
  occurred_at: new Date().toISOString(), source: 'alembic', aggregate: { type: 'goods_return', id: returnId }, payload,
});

/** A finished lot we made, in `pcs`, of which `out` pcs left through the bridge hand-over; QC as given. */
async function lot(out: number, qcResult = 'PASS') {
  await sql()`insert into platform.uom_master (uom_id, uom_code, uom_name, status) values (${randomUUID()}, 'pcs', 'pieces', 'ACTIVE') on conflict do nothing`;
  const [u] = await sql()`select uom_id::text from platform.uom_master where uom_code = 'pcs' limit 1`;
  const fg = randomUUID(), batch = `FG-${tag()}`;
  await sql()`insert into packaging.finished_good_batch_master (finished_good_batch_id, batch_number, produced_qty, uom_id, status) values (${fg}, ${batch}, 50, ${u!.uom_id}::uuid, 'ACTIVE')`;
  await sql()`insert into packaging.packaging_qc (packaging_qc_id, finished_good_batch_id, overall_result, status) values (${randomUUID()}, ${fg}, ${qcResult}, 'ACTIVE')`;
  if (out) await sql()`insert into packaging.finished_goods_batch_consumption (finished_goods_batch_consumption_id, finished_good_batch_id, consumed_qty, status) values (${randomUUID()}, ${fg}, ${out}, 'ACTIVE')`;
  return { fg, batch };
}
const consumedNet = async (fg: string) => Number((await sql()`select coalesce(sum(consumed_qty), 0)::text as n from packaging.finished_goods_batch_consumption where finished_good_batch_id = ${fg}::uuid and coalesce(status, 'ACTIVE') <> 'CANCELLED'`)[0]!.n);

test('the contract: the return event is inbound from RAC OS, and its payload is checked before anything is recorded', () => {
  assert.ok((INBOUND_FROM_ALEMBIC as readonly string[]).includes('customer.return.authorised'));
  const ok = { return_number: 'RAC-3401-R1', lines: [{ line_ref: 'ol-1', qty: 2, uom: 'pcs', lot_ref: 'FG-1' }] };
  assert.deepEqual(validateInboundPayload('customer.return.authorised', ok), []);
  assert.deepEqual(validateInboundPayload('customer.return.authorised', { ...ok, lines: [] }), ['lines:missing']);
  assert.deepEqual(validateInboundPayload('customer.return.authorised', { ...ok, lines: [{ line_ref: 'a', qty: 1, uom: 'bottles' }] }), ['lines:invalid'], 'a unit we cannot convert is refused at the door');
  assert.deepEqual(validateInboundPayload('customer.return.authorised', { ...ok, lines: [{ line_ref: 'a', qty: 1, uom: 'pcs' }, { line_ref: 'a', qty: 1, uom: 'pcs' }] }), ['lines:invalid'], 'a line twice');
  assert.deepEqual(validateInboundPayload('customer.return.authorised', { ...ok, return_number: 'RAC 3401/R1' }), ['return_number:invalid'], 'the number is printed as a label code');
});

test('a return arrives over the bridge, is received by scan, and each line is restocked, quarantined or scrapped', async () => {
  const A = await lot(10), B = await lot(4);
  const returnId = randomUUID(), num = `RAC-${tag()}-R1`, awb = `AWB${tag()}`;
  const env = authorised(returnId, { return_number: num, order_ref: 'RAC-3401', awb, carrier: 'delhivery', authorised_at: new Date().toISOString(),
    lines: [{ line_ref: 'ol-1', sku: 'SKU-1', lot_ref: A.batch, qty: 3, uom: 'pcs' }, { line_ref: 'ol-2', qty: 1, uom: 'pcs' }, { line_ref: 'ol-3', lot_ref: B.batch, qty: 1, uom: 'pcs' }] });
  assert.equal((await send(env)).body.outcome, 'applied');
  assert.equal((await send(env)).body.outcome, 'already_seen', 'a second delivery records nothing');
  const bad = await send(authorised(randomUUID(), { return_number: `RAC-${tag()}-R1`, lines: [] }));
  assert.equal(bad.status, 400);
  assert.equal(bad.body.outcome, 'bad_payload');

  let r = await returns.get(returnId);
  assert.equal(r.state, 'AWAITING');
  assert.equal(r.lines.length, 3);
  await assert.rejects(returns.inspect(r.lines[0]!.returnLineId, { outcome: 'RESTOCK', lot: A.batch, source: 'wedge' }, qc), /not received yet/);

  await assert.rejects(returns.receive({ code: 'NOPE-1', source: 'wedge' }, receiver), /No authorised return NOPE-1/);
  await assert.rejects(returns.receive({ code: awb, source: 'typed' }, receiver), /typed code needs a reason/);
  const rec = await returns.receive({ code: awb.toLowerCase(), source: 'typed', reason: 'waybill label torn' }, receiver);
  assert.equal(rec.state, 'RECEIVED');
  assert.equal(rec.received?.method, 'TYPED');
  assert.equal(rec.label.labelKind, 'return_received');
  await assert.rejects(returns.receive({ code: num, source: 'wedge' }, receiver), /already received/);

  // line 1: restock, but only into the lot the return names and with the lot label read
  r = await returns.get(returnId);
  const [l1, l2, l3] = r.lines;
  await assert.rejects(returns.inspect(l1!.returnLineId, { outcome: 'RESTOCK' }, qc), /Read the lot label/);
  await assert.rejects(returns.inspect(l1!.returnLineId, { outcome: 'RESTOCK', lot: B.batch, source: 'wedge' }, qc), new RegExp(`lot ${B.batch}; the return says ${A.batch}`));
  const before = await consumedNet(A.fg);
  const done = await returns.inspect(l1!.returnLineId, { outcome: 'RESTOCK', lot: A.batch, source: 'camera' }, qc);
  assert.equal(done.restockedQty, 3);
  assert.equal(await consumedNet(A.fg), before - 3, 'three pieces are back in the lot\'s availability');
  assert.equal(done.label.labelKind, 'return_restock');
  await assert.rejects(returns.inspect(l1!.returnLineId, { outcome: 'SCRAP', reason: 'changed my mind' }, qc), /already decided: RESTOCK/);

  // line 2: no lot on the return and none readable: quarantine, with a reason; availability unchanged
  await assert.rejects(returns.inspect(l2!.returnLineId, { outcome: 'QUARANTINE' }, qc), /Quarantine needs a reason/);
  const q = await returns.inspect(l2!.returnLineId, { outcome: 'QUARANTINE', reason: 'no lot label on the bottle' }, qc);
  assert.equal(q.lot, null);
  // line 3: scrap with a reason; availability of B unchanged
  const bBefore = await consumedNet(B.fg);
  await returns.inspect(l3!.returnLineId, { outcome: 'SCRAP', lot: B.batch, source: 'wedge', reason: 'seal broken in transit' }, qc);
  assert.equal(await consumedNet(B.fg), bBefore);

  r = await returns.get(returnId);
  assert.equal(r.state, 'DONE');
  assert.deepEqual(r.lines.map((l) => l.outcome?.kind), ['RESTOCK', 'QUARANTINE', 'SCRAP']);
  const audit = await sql()`select action from platform.audit_events where entity_type = 'factory_return' and entity_id = ${returnId}::uuid order by occurred_at`;
  assert.deepEqual(audit.map((a) => a.action).sort(), ['return.line.quarantine', 'return.line.restock', 'return.line.scrap', 'return.received']);
  const labels = await sql()`select label_kind from platform.print_job where subject_ref like ${num + '%'} order by created_at`;
  assert.equal(labels.length, 4, 'a label for the parcel and one per line');
  await assert.rejects(sql()`update sales.factory_return_event set reason = 'x' where return_id = ${returnId}::uuid`, /append-only/);
});

test('restock fails closed: a lot that failed QC, and more than ever left the lot', async () => {
  const failed = await lot(5, 'FAIL'), small = await lot(2);
  const returnId = randomUUID(), num = `RAC-${tag()}-R2`;
  await send(authorised(returnId, { return_number: num, lines: [{ line_ref: 'a', lot_ref: failed.batch, qty: 1, uom: 'pcs' }, { line_ref: 'b', lot_ref: small.batch, qty: 3, uom: 'pcs' }, { line_ref: 'c', qty: 1, uom: 'pcs' }] }));
  await returns.receive({ code: num, source: 'wedge' }, receiver);
  const r = await returns.get(returnId);
  await assert.rejects(returns.inspect(r.lines[0]!.returnLineId, { outcome: 'RESTOCK', lot: failed.batch, source: 'wedge' }, qc), /did not pass packaging QC/);
  await assert.rejects(returns.inspect(r.lines[1]!.returnLineId, { outcome: 'RESTOCK', lot: small.batch, source: 'wedge' }, qc), /more than has left the lot \(2\)/);
  assert.equal(await consumedNet(small.fg), 2, 'nothing moved');
  await assert.rejects(returns.inspect(r.lines[1]!.returnLineId, { outcome: 'QUARANTINE', lot: 'FG-NOT-OURS', source: 'wedge', reason: 'unknown lot label' }, qc), /the return says/, 'a lot the return does not name');
  await assert.rejects(returns.inspect(r.lines[2]!.returnLineId, { outcome: 'QUARANTINE', lot: 'FG-NOT-OURS', source: 'wedge', reason: 'unknown lot label' }, qc), /No finished lot FG-NOT-OURS/, 'a lot we never made');
});
