/**
 * FA-4 (gap-audit rawprod.md; review.md CONFIRMED): a raw lot past its expiry is refused at put-away
 * ("QC must retest and re-date it first") and nothing anywhere could re-date it, so good stock was
 * stranded. Now QC proposes a new expiry with the evidence (the retest), a SECOND person approves it,
 * the lot's expiry changes, the change is audited, and the label is reprinted with the new date.
 * Nothing is re-dated without a person's evidence; the date is never worked out by the system.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import 'reflect-metadata';
import { ensureSchema, testClient, principal, closeTestClient } from '../../../test-support/db.js';
import { RawLotRetestService } from '../prodfloor/raw-lot-retest.service.js';
import { LotTraceService } from '../prodfloor/lot-trace.service.js';
import { FloorCodeService } from '../floor/floor-code.service.js';

let svc: RawLotRetestService;
const qcA = principal({ userId: '00000000-0000-7000-8000-0000000004a1', roles: ['qc'] });
const qcB = principal({ userId: '00000000-0000-7000-8000-0000000004a2', roles: ['qc'] });
before(async () => { await ensureSchema(); svc = new RawLotRetestService(testClient()); });
after(closeTestClient);

const day = (d: number) => new Date(Date.now() + d * 86_400_000).toISOString().slice(0, 10);
async function expiredLot(status = 'ACTIVE') {
  const s = testClient();
  const rm = randomUUID(), no = 'RMX-' + rm.slice(0, 8);
  await s`insert into inventory.rm_batch_master (rm_batch_id, batch_number, received_qty, status, expiry_date) values (${rm}, ${no}, 5, ${status}, ${day(-3)})`;
  await s`insert into quality.qc_inspections (qc_inspection_id, rm_batch_id, overall_result) values (${randomUUID()}, ${rm}, 'ACCEPT')`;
  return { rm, no };
}
const expiry = async (rm: string) => (await testClient()`select expiry_date::text as e from inventory.rm_batch_master where rm_batch_id = ${rm}`)[0]!.e as string;

test('a retest is proposed with evidence and a future date; nothing changes until a second person approves', async () => {
  const { rm, no } = await expiredLot();
  await assert.rejects(() => svc.propose(no, { newExpiry: day(90), evidence: ' ' }, qcA), /evidence/i);
  await assert.rejects(() => svc.propose(no, { newExpiry: day(-1), evidence: 'GC re-run RT-9 within spec' }, qcA), /after today/i);
  await assert.rejects(() => svc.propose(no, { newExpiry: '2027-02-30', evidence: 'GC re-run' }, qcA), /date/i);
  const p = await svc.propose(no, { newExpiry: day(90), evidence: 'GC re-run RT-9 within spec' }, qcA);
  assert.equal(p.status, 'PROPOSED');
  assert.equal(await expiry(rm), day(-3), 'not re-dated yet');
  await assert.rejects(() => svc.propose(no, { newExpiry: day(60), evidence: 'again' }, qcB), /already/i);
  await assert.rejects(() => svc.approve(p.retestId, qcA), /second person/i);
  const a = await svc.approve(p.retestId, qcB);
  assert.equal(a.status, 'APPROVED');
  assert.equal(await expiry(rm), day(90));
  const [ev] = await testClient()`select actor_id::text as actor, before, after from platform.audit_events where action = 'raw_lot.redated' and entity_id = ${rm}`;
  assert.equal(ev!.actor, qcB.userId);
  await assert.rejects(() => svc.approve(p.retestId, qcB), /not waiting/i);
});

test('a re-dated lot can be put away again, and its relabel prints the new date', async () => {
  const { rm, no } = await expiredLot();
  const s = testClient();
  const bin = randomUUID(), binCode = 'B4-' + bin.slice(0, 6);
  await s`insert into location.storage_location_master (storage_location_id, storage_location_code, status) values (${bin}, ${binCode}, 'ACTIVE')`;
  const lots = new LotTraceService(s, new FloorCodeService(s));
  await assert.rejects(() => lots.putawayLabel(no, { storageLocationId: binCode }, qcA), /past its expiry/);
  const p = await svc.propose(rm, { newExpiry: day(120), evidence: 'Retest RT-12 passed' }, qcA);
  await svc.approve(p.retestId, qcB);
  const label = await lots.putawayLabel(no, { storageLocationId: binCode }, qcA);
  assert.equal(label.expiry, day(120));
});

test('refused: a rejected lot; and a proposal can be turned down with a reason', async () => {
  const bad = await expiredLot('REJECTED');
  await assert.rejects(() => svc.propose(bad.no, { newExpiry: day(30), evidence: 'x' }, qcA), /rejected/i);
  const { rm, no } = await expiredLot();
  const p = await svc.propose(no, { newExpiry: day(30), evidence: 'Retest' }, qcA);
  await assert.rejects(() => svc.refuse(p.retestId, { reason: '' }, qcB), /reason/i);
  const r = await svc.refuse(p.retestId, { reason: 'Odour off; not re-dated' }, qcB);
  assert.equal(r.status, 'REFUSED');
  assert.equal(await expiry(rm), day(-3));
  const open = await svc.forLot(no);
  assert.equal(open.pending, null);
});

test('the recall card offers Retest and re-date, and Approve to another person', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
  const w = readFileSync(join(root, 'web/ws-floorb.js'), 'utf8');
  assert.match(w, /\/v1\/prodfloor\/raw-lots\/' \+ encodeURIComponent\(d\.lot\.rmBatchId\) \+ '\/retests'/);
  assert.match(w, /\/v1\/prodfloor\/raw-lot-retests\/' \+ encodeURIComponent\(/);
});
