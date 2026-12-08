/**
 * COMPLIANCE-DOCS-IN on a real Postgres: RAC OS tells the factory that a compliance document exists.
 *   - the contract: `compliance.documents.available` is inbound; its payload is checked at the door (number
 *     in RAC OS's format, a kind RAC OS issues, a version, a sha256, an https link only, a subject; a COA or
 *     GC-MS report names its batch). A bad payload is a permanent 400 and records nothing.
 *   - the importer records the fact once (a second delivery is already_seen); the record is append-only.
 *   - the shipment's documents: by lot, by SKU (product sheets), by order; the newest version of a number
 *     wins, even when it arrived first; a withdrawn newest version is not held; a lot without a COA on file
 *     is named. Nothing is said about what is NOT needed (rule 1).
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import 'reflect-metadata';
import { ImporterService } from '../bridge/importer.service.js';
import { sealSecret } from '../bridge/secret-box.js';
import { signBody } from '../bridge/signing.js';
import { validateInboundPayload, INBOUND_FROM_ALEMBIC, INBOUND_NON_REQUIREMENT } from '../bridge/contract.js';
import { ensureSchema, bridgeDb, testClient, closeTestClient } from '../../../test-support/db.js';
import { complianceForShipment, complianceLines } from '../floor-ops/compliance-docs.js';

const SECRET = 'compliance-docs-in-test-secret';
const sql = () => testClient();
const tag = () => randomUUID().slice(0, 6).toUpperCase();
const SHA = 'a'.repeat(64);
let importer: ImporterService;
let seq = Math.floor(Math.random() * 900_000) + 1;
const num = (series = 'COA') => `${series}-2026-${String(++seq).padStart(6, '0')}`;

before(async () => {
  await ensureSchema();
  process.env.BRIDGE_HMAC_KEK = process.env.BRIDGE_HMAC_KEK ?? randomBytes(32).toString('base64');
  await sql()`insert into bridge.connector_config (id, enabled, hmac_secret_sealed) values ('default', true, ${sealSecret(SECRET)})
              on conflict (id) do update set hmac_secret_sealed = excluded.hmac_secret_sealed`;
  importer = new ImporterService(bridgeDb(), sql());
});
after(closeTestClient);

const send = (env: Record<string, unknown>) => { const body = JSON.stringify(env); return importer.handleAlembicEvent(body, signBody(body, SECRET)); };
const available = (payload: Record<string, unknown>, documentId = randomUUID(), eventId = randomUUID()) => ({
  event_id: eventId, version: 1, type: 'compliance.documents.available', org_id: randomUUID(), correlation_id: randomUUID(), causation_id: null,
  occurred_at: new Date().toISOString(), source: 'alembic', aggregate: { type: 'compliance_document', id: documentId }, payload,
});
const doc = (over: Record<string, unknown> = {}) => ({
  document_number: num(), kind: 'coa', version: 1, status: 'issued', issued_at: '2026-12-08T06:00:00.000Z', sha256: SHA, batch_number: 'FG-1', ...over,
});

/** A shipment of `lots` (one unit each) of a product whose SKU code is `skuCode`, for order `soNumber`. */
async function shipment(lots: string[], skuCode: string, soNumber: string) {
  const so = randomUUID(), sku = randomUUID(), shipmentId = randomUUID();
  await sql()`insert into sales.sales_order (sales_order_id, so_number, order_date, status) values (${so}, ${soNumber}, current_date, 'CONFIRMED')`;
  await sql()`insert into packaging.product_sku (product_sku_id, sku_code, status) values (${sku}, ${skuCode}, 'ACTIVE')`;
  const fgs: string[] = [];
  for (const b of lots) {
    const fg = randomUUID(); fgs.push(fg);
    await sql()`insert into packaging.finished_good_batch_master (finished_good_batch_id, product_sku_id, batch_number, produced_qty, status) values (${fg}, ${sku}, ${b}, 10, 'ACTIVE')`;
  }
  await sql()`insert into sales.shipment (shipment_id, shipment_no, sales_order_id, status, lots) values (${shipmentId}, ${'SH-' + tag()}, ${so}, 'PACKED', ${sql().array(fgs)}::uuid[])`;
  for (let i = 0; i < lots.length; i++) {
    await sql()`insert into sales.shipment_unit (unit_code, shipment_id, sales_order_id, finished_good_batch_id, batch_number, target_mg, tolerance_mg, net_mg, weight_source, sealed)
                values (${'U-' + tag() + i}, ${shipmentId}, ${so}, ${fgs[i]!}, ${lots[i]!}, 1000, 10, 1000, 'scale', true)`;
  }
  return shipmentId;
}

test('the contract: the event is inbound from RAC OS, not a requirement, and its payload is checked before anything is recorded', () => {
  assert.ok((INBOUND_FROM_ALEMBIC as readonly string[]).includes('compliance.documents.available'));
  assert.ok((INBOUND_NON_REQUIREMENT as readonly string[]).includes('compliance.documents.available'));
  const T = 'compliance.documents.available';
  assert.deepEqual(validateInboundPayload(T, doc()), []);
  assert.deepEqual(validateInboundPayload(T, doc({ kind: 'ifra', document_number: num('IFRA'), batch_number: undefined, sku: 'SKU-1' })), []);
  assert.deepEqual(validateInboundPayload(T, doc({ url: 'https://rac.example/d/1' })), []);
  assert.deepEqual(validateInboundPayload(T, doc({ document_number: 'COA-42' })), ['document_number:invalid'], 'only RAC OS\'s number format');
  assert.deepEqual(validateInboundPayload(T, doc({ kind: 'ifra_certified' })), ['kind:invalid']);
  assert.deepEqual(validateInboundPayload(T, doc({ version: 0 })), ['version:invalid']);
  assert.deepEqual(validateInboundPayload(T, doc({ status: 'draft' })), ['status:invalid']);
  assert.deepEqual(validateInboundPayload(T, doc({ sha256: 'ABC' })), ['sha256:invalid']);
  assert.deepEqual(validateInboundPayload(T, doc({ url: 'http://rac.example/d/1' })), ['url:invalid'], 'https only');
  assert.deepEqual(validateInboundPayload(T, doc({ url: 'javascript:alert(1)' })), ['url:invalid']);
  assert.deepEqual(validateInboundPayload(T, doc({ batch_number: undefined, sku: 'SKU-1' })), ['batch_number:missing'], 'a COA belongs to one batch');
  assert.deepEqual(validateInboundPayload(T, doc({ kind: 'gcms', batch_number: undefined, sku: 'SKU-1' })), ['batch_number:missing']);
  assert.deepEqual(validateInboundPayload(T, doc({ kind: 'msds', batch_number: undefined })), ['subject:missing'], 'a document for nothing cannot be matched');
});

test('RAC OS sends a document: recorded once, append-only; a bad payload records nothing', async () => {
  const id = randomUUID(), eventId = randomUUID(), p = doc({ batch_number: `FG-${tag()}` });
  const env = available(p, id, eventId);
  assert.equal((await send(env)).body.outcome, 'applied');
  assert.equal((await send(env)).body.outcome, 'already_seen', 'a second delivery records nothing');
  const rows = await sql()`select * from sales.compliance_document_fact where inbound_event_id = ${eventId}::uuid`;
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.document_id, id);
  assert.equal(rows[0]!.status, 'ISSUED');
  assert.equal(rows[0]!.document_number, p.document_number);
  await assert.rejects(sql()`update sales.compliance_document_fact set version = 9 where inbound_event_id = ${eventId}::uuid`, /append-only/);

  const badNumber = String(num());
  const bad = await send(available(doc({ document_number: badNumber, batch_number: undefined })));
  assert.equal(bad.status, 400);
  assert.equal(bad.body.outcome, 'bad_payload');
  assert.equal((await sql()`select count(*)::int as n from sales.compliance_document_fact where document_number = ${badNumber}`)[0]!.n, 0);
});

test('a shipment\'s documents: by lot, by SKU and by order; the newest version wins; withdrawn is not held; a lot without a COA is named', async () => {
  const lotA = `FG-${tag()}`, lotB = `FG-${tag()}`, skuCode = `SKU-${tag()}`, soNumber = `SO-${tag()}`;
  const sh = await shipment([lotA, lotB], skuCode, soNumber);

  const none = await complianceForShipment(sql(), sh);
  assert.deepEqual(none.documents, []);
  assert.deepEqual(none.lotsWithoutCoa, [lotA, lotB].sort(), 'nothing on file: both lots are named, nothing is invented');

  // lot A's COA: version 2 arrives BEFORE version 1; version 1 must not hide it
  const coaA = num(), coaId = randomUUID();
  assert.equal((await send(available(doc({ document_number: coaA, batch_number: lotA, version: 2 }), coaId))).body.outcome, 'applied');
  assert.equal((await send(available(doc({ document_number: coaA, batch_number: lotA, version: 1 }), coaId))).body.outcome, 'applied');
  // a product sheet for the SKU (no batch), an order-level allergen statement, and someone else's COA
  const sds = num('SDS'), alg = num('ALG');
  await send(available(doc({ document_number: sds, kind: 'msds', batch_number: undefined, sku: skuCode, url: 'https://rac.example/sds' })));
  await send(available(doc({ document_number: alg, kind: 'allergen', batch_number: undefined, order_ref: soNumber })));
  await send(available(doc({ batch_number: `FG-${tag()}` })));
  // lot B's COA, issued and then withdrawn
  const coaB = num(), coaBId = randomUUID();
  await send(available(doc({ document_number: coaB, batch_number: lotB }), coaBId));
  await send(available(doc({ document_number: coaB, batch_number: lotB, version: 2, status: 'withdrawn' }), coaBId));

  const c = await complianceForShipment(sql(), sh);
  assert.deepEqual(c.documents.map((d) => [d.documentNumber, d.version]).sort(), [[coaA, 2], [sds, 1], [alg, 1]].sort());
  assert.equal(c.documents.find((d) => d.kind === 'msds')!.url, 'https://rac.example/sds');
  assert.equal(c.documents.find((d) => d.kind === 'coa')!.label, 'Certificate of Analysis');
  assert.deepEqual(c.withdrawn, [coaB]);
  assert.deepEqual(c.lotsWithoutCoa, [lotB], 'lot B\'s only COA was withdrawn');
  const lines = complianceLines(c);
  assert.ok(lines.some(([, v]) => v === `not on file for lot ${lotB}`));
  assert.ok(lines.some(([k, v]) => k === 'Withdrawn' && v.startsWith(coaB)));
  assert.ok(!lines.some(([, v]) => /not (required|needed)|no restriction/i.test(v)), 'never says a document is not needed');
});
