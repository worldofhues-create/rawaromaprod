/**
 * C31 (a) on a real Postgres: a label that could not print stays on the station's list, with the code
 * to write by hand, until a print of it is confirmed or a reprint prints.
 *   - no printer paired: the browser job is owed (NO_PRINTER) until the person confirms it came out;
 *   - a parked job (printer failed) is owed (PRINT_FAILED) until a reprint prints;
 *   - a floor hand-off label and a portion label printed through the browser with no print job are owed
 *     (NOT_CONFIRMED); the code on the list is the code on the label (the tote, JOB-L<seq>);
 *   - a label that is not owed cannot be confirmed; the list filters by station.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import 'reflect-metadata';
import { ensureSchema, testClient, principal, closeTestClient } from '../../../test-support/db.js';
import { PrintService } from '../floor-ops/print.service.js';
import { DevicesService } from '../floor-ops/devices.service.js';
import { LabelsOwedService } from '../floor-ops/labels-owed.service.js';

const sql = () => testClient();
const tag = () => randomUUID().slice(0, 6).toUpperCase();
const picker = principal({ roles: ['picker'], userId: '00000000-0000-7000-8000-00000000c031', permissions: [] });
let print: PrintService, owed: LabelsOwedService;

before(async () => {
  await ensureSchema();
  print = new PrintService(sql(), new DevicesService(sql()));
  owed = new LabelsOwedService(sql());
});
after(closeTestClient);

const content = (code: string) => ({ brand: 'RAW AROMA CHEM', title: 'PICKED', lines: [['Job', code]] as [string, string][], code });
const find = async (kind: string, code: string, station?: string) =>
  (await owed.list({ station: station ?? null })).find((o) => o.labelKind === kind && o.handCode === code);

test('no printer: the browser label is owed with its code until the person confirms it printed', async () => {
  const station = `C31-${tag()}`, code = `T-${tag()}`;
  const job = await print.enqueue({ station, labelKind: 'floor_picked', subjectRef: code, content: content(code) }, picker);
  assert.equal(job.status, 'browser');
  const o = await find('floor_picked', code, station);
  assert.ok(o, 'owed at its station');
  assert.equal(o!.cause, 'NO_PRINTER');
  assert.equal(o!.printJobId, job.printJobId);
  assert.equal(await find('floor_picked', code, 'Some other station'), undefined, 'not on another station\'s list');

  const c = await owed.confirm({ labelKind: 'floor_picked', code }, picker);
  assert.equal(c.code, code);
  assert.equal(await find('floor_picked', code), undefined, 'cleared');
  const [j] = await sql()`select status from platform.print_job where print_job_id = ${job.printJobId}::uuid`;
  assert.equal(j!.status, 'printed', 'the job behind it reads printed');
  await assert.rejects(owed.confirm({ labelKind: 'floor_picked', code }, picker), /is owed/, 'a label not owed cannot be confirmed');
  await assert.rejects(owed.confirm({ labelKind: '', code }, picker), /required/);
});

test('a reprint seconds after a confirmed print is owed on its own, and its confirm marks THAT job printed', async () => {
  // Found by the browser walks: the earlier confirmation fell inside the floor-row slack and cleared the reprint,
  // so the reprint sat at "browser" for ever and "Yes, it printed" was refused as "not owed".
  const station = `C31-${tag()}`, code = `PO-${tag()}`;
  const first = await print.enqueue({ station, labelKind: 'po', subjectRef: code, content: content(code) }, picker);
  await owed.confirm({ labelKind: 'po', code }, picker);
  const again = await print.reprint(first.printJobId, 'smudged', picker);
  assert.equal(again.status, 'browser');
  const o = await find('po', code, station);
  assert.equal(o?.printJobId, again.printJobId, 'the reprint is owed until someone says it came out');
  await owed.confirm({ labelKind: 'po', code }, picker);
  const [j] = await sql()`select status from platform.print_job where print_job_id = ${again.printJobId}::uuid`;
  assert.equal(j!.status, 'printed');
  assert.equal(await find('po', code, station), undefined);
});

test('one action, several documents under one code: one confirm marks every one printed', async () => {
  // Found by the browser walks: a shipment's dispatch documents all carry the shipment number; only the newest
  // was marked printed and the rest stayed at "browser" with the person told "not owed".
  const station = `C31-${tag()}`, ship = `SHP-${tag()}`;
  const jobs = [];
  for (const t of ['INVOICE', 'PACKING_LIST', 'DELIVERY_CHALLAN']) {
    jobs.push(await print.enqueue({ station, labelKind: 'dispatch_doc', subjectRef: `${ship}:${t}`, size: 'a4', content: content(ship) }, picker));
  }
  assert.equal((await owed.list({ station })).filter((o) => o.handCode === ship).length, 1, 'one line on the list: one code to write');
  await owed.confirm({ labelKind: 'dispatch_doc', code: ship }, picker);
  const st = await sql()`select status from platform.print_job where print_job_id = any(${jobs.map((j) => j.printJobId)}::uuid[])`;
  assert.deepEqual(st.map((r) => r.status), ['printed', 'printed', 'printed']);
  assert.equal(await find('dispatch_doc', ship, station), undefined);
});

test('printer failed (parked): owed until a reprint prints, not when the reprint is only queued', async () => {
  const station = `C31-${tag()}`, code = `B-${tag()}`;
  const job = await print.enqueue({ station, labelKind: 'ready_for_qc', subjectRef: code, content: content(code) }, picker);
  await sql()`update platform.print_job set status = 'parked', last_error = 'paper out' where print_job_id = ${job.printJobId}::uuid`;
  let o = await find('ready_for_qc', code, station);
  assert.equal(o?.cause, 'PRINT_FAILED');
  assert.equal(o?.detail, 'paper out');

  const again = await print.reprint(job.printJobId, 'printer was out of paper', picker);
  o = await find('ready_for_qc', code, station);
  assert.ok(o, 'the reprint has not printed yet: still owed');
  await sql()`update platform.print_job set status = 'printed', printed_at = now() where print_job_id = ${again.printJobId}::uuid`;
  assert.equal(await find('ready_for_qc', code, station), undefined, 'the reprint printed: cleared');
});

test('floor labels printed in the browser with no print job are owed under the code on the label', async () => {
  const jobId = randomUUID(), jobNo = `J-${tag()}`, tote = `TOTE-${tag()}`;
  await sql()`insert into production.floor_job (floor_job_id, job_no, production_order_id, material_pick_list_id, tote, created_by)
              values (${jobId}, ${jobNo}, ${randomUUID()}, ${randomUUID()}, ${tote}, 'test')`;
  await sql()`insert into production.floor_label (floor_job_id, kind, printed_by) values (${jobId}, 'PICKED', 'test')`;
  const lineId = randomUUID();
  await sql()`insert into production.floor_line (floor_line_id, floor_job_id, material_pick_list_item_id, material_id, seq, target_mg)
              values (${lineId}, ${jobId}, ${randomUUID()}, ${randomUUID()}, 1, 1000)`;
  await sql()`insert into production.floor_portion_label (floor_portion_label_id, floor_line_id, printed_by) values (${randomUUID()}, ${lineId}, 'test')`;

  const picked = await find('floor_picked', tote, 'Floor');
  assert.equal(picked?.cause, 'NOT_CONFIRMED');
  assert.equal(picked?.jobNo, jobNo);
  const portion = await find('floor_portion', `${jobNo}-L1`);
  assert.ok(portion, 'the portion label is owed under JOB-L1');

  await owed.confirm({ labelKind: 'floor_picked', code: tote.toLowerCase() }, picker); // the code is matched whatever its case
  assert.equal(await find('floor_picked', tote), undefined);
  const [c] = await sql()`select confirmed_by from platform.label_confirm where label_kind = 'floor_picked' and subject_ref = ${tote}`;
  assert.equal(c!.confirmed_by, picker.userId, 'the confirm is logged with the person');

  // a print job for the same code that printed (a paired printer took it) clears the portion label too
  const pj = await print.enqueue({ station: 'Floor', labelKind: 'floor_portion', subjectRef: `${jobNo}-L1`, content: content(`${jobNo}-L1`) }, picker);
  await sql()`update platform.print_job set status = 'printed', printed_at = now() where print_job_id = ${pj.printJobId}::uuid`;
  assert.equal(await find('floor_portion', `${jobNo}-L1`), undefined);
});

test('platform.label_confirm is append-only', async () => {
  await assert.rejects(sql()`update platform.label_confirm set confirmed_by = 'x'`, /append-only/);
});
