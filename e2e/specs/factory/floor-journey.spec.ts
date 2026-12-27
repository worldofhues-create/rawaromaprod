/* Factory: ONE batch from the delivery to the van, station by station, each by the person who works it.
 * The other floor walks prove one station each and build the state before it through the API, so nobody
 * had walked the hand-offs in between: whether the next person's screen has the work on it, and says what
 * to do. Set JOURNEY_SHOTS=<folder> to keep a picture of every station. */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { floorCoded, formula, issuedPo, master, must, producible, signTypedOnScreen, sku, typedThenSigned } from '../../harness/chain';
import { confirmDialog, createDoc, createViaForm, openNav, rowAction, rowById, searchFor, signIn, sql, uniq } from '../../harness/walk';
import { readLabelOnScreen, wedge } from '../../harness/labels';
import { registerMachine, retireMachines } from '../../harness/blend';
import { endBlendEarly, inMore, kioskView, startBlend } from '../../harness/kiosk';

test.setTimeout(900_000);
const today = () => new Date(Date.now() + 5.5 * 3_600_000).toISOString().slice(0, 10);

test('one batch, delivery to van: every station has the work, says what to do next, and hands it on', async ({ page }, info) => {
  const dir = process.env.JOURNEY_SHOTS ? join(process.env.JOURNEY_SHOTS, info.project.name.replace('chromium-', '')) : '';
  if (dir) mkdirSync(dir, { recursive: true });
  let n = 0;
  const shot = async (name: string) => {
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), `${name}: no sideways scroll`).toBeLessThanOrEqual(1);
    if (dir) { await expect(page.locator('#ra-view .loading')).toHaveCount(0); await page.waitForTimeout(900); } // a picture of the screen, not of it loading
    if (dir) await page.screenshot({ path: join(dir, `${String(++n).padStart(2, '0')}-${name}.png`), fullPage: true });
  };
  page.on('popup', (p) => { p.close().catch(() => {}); });
  const c = uniq('J', info);
  const { kg, mat } = await master();
  const { fv, formulaId } = await formula();
  const { product, skuId, pm } = await sku();
  await producible(); await floorCoded();
  const matName = sql(`select material_name from masterdata.material where material_id='${mat}'`);
  const qty = 2;

  // ── Receive ──
  const { number } = await issuedPo(10);
  await signIn(page, 'factory', 'receiving');
  await shot('receive-landing');
  await openNav(page, 'Gate entries');
  await createViaForm(page, { gateEntryNumber: `GE-${c}`, vendorId: { label: 'Chain Aromatics (test)' }, purchaseOrderId: { label: number }, vehicleNumber: 'MP09AB1234', driverName: 'Walk Driver', invoiceNumber: `INV-${c}` });
  await openNav(page, 'Goods receipts');
  await createDoc(page, { grnNumber: `GRN-${c}`, purchaseOrderId: { label: number }, gateEntryId: { label: `GE-${c}` }, grnDate: today() },
    { purchaseOrderItemId: { first: true }, materialId: { label: 'Chain raw material' }, receivedQty: 10, uomId: { label: 'kg' } });
  await searchFor(page, `GRN-${c}`);
  await shot('receive-done');
  const lot = sql(`select b.rm_batch_id || '|' || b.batch_number from inventory.rm_batch_master b join inventory.grn_items i on i.grn_item_id=b.grn_item_id join inventory.grn_master g on g.grn_id=i.grn_id where g.grn_number='GRN-${c}'`).split('|');
  const [rmBatch, lotNo] = lot as [string, string];

  // ── Test ── (the inspection is written by the worker a moment after the receipt)
  await expect.poll(() => sql(`select count(*) from quality.qc_inspections where rm_batch_id='${rmBatch}'`), { timeout: 30_000 }).toBe('1');
  await signIn(page, 'factory', 'qc');
  await openNav(page, 'Test queue');
  await searchFor(page, lotNo);
  await shot('test-queue');
  await rowAction(page, lotNo, 'Record results');
  const sheet = page.locator('#ra-cform, .sheet, [role="dialog"]').last();
  await sheet.locator('select').first().selectOption({ label: 'Refractive index' });
  await sheet.locator('input[type="number"]').first().fill('1.47');
  const result = sheet.locator('select').nth(1);
  if (await result.count()) await result.selectOption('PASS');
  await shot('test-results');
  await sheet.getByRole('button', { name: /^(Save|Record|Submit)/ }).click();
  const insp = sql(`select qc_inspection_id from quality.qc_inspections where rm_batch_id='${rmBatch}'`);
  await expect.poll(() => sql(`select count(*) from quality.qc_result_details where qc_inspection_id='${insp}'`)).toBe('1');
  await must('qc', 'POST', '/v1/qc-sample-retentions', { qcInspectionId: insp, rmBatchId: rmBatch, sampleCode: `RS-${lotNo}`, retainedDt: new Date().toISOString() });
  await page.reload();
  await expect(page.locator('#ra-title')).toHaveText('Test queue');
  await searchFor(page, lotNo);
  await rowAction(page, lotNo, 'Accept');
  await confirmDialog(page, 'Accept');
  await expect.poll(() => sql(`select count(*) from inventory.inventory_batch where rm_batch_id='${rmBatch}'`), { timeout: 30_000 }).toBe('1');
  await shot('test-accepted');
  const ib = sql(`select inventory_batch_id from inventory.inventory_batch where rm_batch_id='${rmBatch}'`);

  // ── Put away ──
  const bin = `BIN-${c}`;
  sql(`insert into location.bin_master (bin_id, bin_code, status) values ('${randomUUID()}', '${bin}', 'ACTIVE')`);
  await signIn(page, 'factory', 'warehouse');
  await shot('putaway-landing');
await expect(page.locator('#ra-view')).toContainText('Raw lots to put away');
  await openNav(page, 'Lot hold & recall');
  await page.locator('#fb-lot').fill(lotNo);
  await page.locator('#fb-bin').fill(bin);
  await page.locator('#fb-label').click();
  await expect.poll(() => sql(`select b.bin_code from inventory.inventory_batch i join location.bin_master b on b.bin_id=i.storage_location_id where i.inventory_batch_id='${ib}'`)).toBe(bin);
  await shot('putaway');
  // This walk's lot is the one to pick: an earlier walk's leftovers of the same material expire later.
  sql(`update inventory.rm_batch_master set expiry_date='2097-01-01' where rm_batch_id='${rmBatch}'`);
  sql(`update inventory.rm_batch_master set expiry_date='2099-01-01' where material_id='${mat}' and rm_batch_id<>'${rmBatch}'`);
  const barcode = ((await must('warehouse', 'POST', `/v1/floor/lots/${ib}/barcode`)) as { barcode: string }).barcode;

  // ── The planner puts the run on the floor ──
  const plan = (await must('production', 'POST', '/v1/production-plans', { planDate: today() })).productionPlanId;
  const line = (await must('production', 'POST', '/v1/production-plan-items', { productionPlanId: plan, formulaId, plannedQty: qty, uomId: kg })).productionPlanItemId;
  const order = (await must('production', 'POST', '/v1/production-orders', { formulaVersionId: fv, productionPlanItemId: line, orderQty: qty, uomId: kg })).order.productionOrderId as string;
  await must('production', 'POST', `/v1/production-orders/${order}/pick-list`, { pickListDate: today() });
  await signIn(page, 'factory', 'production');
  await openNav(page, 'Floor queue');
  await page.locator('#fl-po').selectOption(order);
  await page.locator('#fl-newgo').click();
  await expect.poll(() => sql(`select count(*) from production.floor_job where production_order_id='${order}'`)).toBe('1');
  await shot('queue');
  const [job, jobNo] = sql(`select floor_job_id || '|' || job_no from production.floor_job where production_order_id='${order}'`).split('|') as [string, string];

  // ── Pick ──
  const tote = `T-${c}`;
  await signIn(page, 'factory', 'picker');
  await shot('pick-landing');
  await openNav(page, 'Pick');
  await page.locator(`[data-job="${job}"]`).click();
  // FLOOR-KIOSK: the ingredient is one big colour button; tapping it at the rack opens the scan step.
  await expect(page.locator('#fl-pick-go')).toBeVisible();
  await expect(page.locator('#ra-view')).not.toContainText(matName);
  await shot('pick-line');
  await page.locator('#fl-pick-go').click();
  await expect(page.locator('#fl-bin')).toBeVisible();
  await wedge(page, '#fl-bin', bin);
  await expect(page.locator('#fl-lot')).toBeFocused(); // the rack's scan moved on to the bottle step
  await wedge(page, '#fl-lot', barcode);
  await expect(page.locator('#fl-tote2')).toBeVisible();
  await page.locator('#fl-tote2').fill(tote);
  await shot('pick-finish');
  await page.locator('#fl-finish').click();
  await expect.poll(() => sql(`select stage from production.floor_job where floor_job_id='${job}'`)).toBe('VERIFY');
  await shot('pick-after');

  // ── Verify ──
  await signIn(page, 'factory', 'verifier');
  await openNav(page, 'Verify');
  await shot('verify-find');
  await wedge(page, '#fl-tote', tote);
  if (await page.locator('#fl-go').isVisible().catch(() => false)) await page.locator('#fl-go').click().catch(() => {});
  await shot('verify-handoff');
  await readLabelOnScreen(page, tote);
  await page.locator('#fl-wt').fill('2'); // the target is shown in kg
  await shot('verify-weigh');
  await page.locator('#fl-wtick').click();
  await expect(page.locator('#fl-wsrc')).toContainText('waiting for a verifier or supervisor to sign it');
  await signTypedOnScreen(2_000_000);
  await page.locator('#fl-wtick').click();
  await expect(page.locator('#fl-vdone')).toBeVisible();
  await shot('verify-done');
  await page.locator('#fl-vdone').click();
  await expect.poll(() => sql(`select stage from production.floor_job where floor_job_id='${job}'`)).toBe('MIX');

  // ── Mix ──
  await signIn(page, 'factory', 'mixer');
  await openNav(page, 'Mix');
  await shot('mix-list');
  await page.locator(`[data-job="${job}"]`).click();
  await shot('mix-handoff');
  await readLabelOnScreen(page, tote);
  await shot('mix-steps');
  for (const seq of sql(`select string_agg(seq::text, ',' order by seq) from production.floor_mix_step where floor_job_id='${job}'`).split(',')) {
    await page.locator(`[data-step="${seq}"]`).click();
    await expect.poll(() => sql(`select done_dt is not null from production.floor_mix_step where floor_job_id='${job}' and seq=${seq}`)).toBe('t');
  }
  await expect(page.locator('#fl-mdone')).toBeVisible();
  await page.locator('#fl-mdone').click();
  await page.locator('[data-ask="g"]').fill('1990');
  await shot('mix-weigh');
  await page.locator('[data-ask-go]').click();
  await expect.poll(() => sql(`select stage from production.floor_job where floor_job_id='${job}'`)).toBe('DONE');
  await shot('mix-after');
  const [batchNo, oil] = sql(`select batch_no || '|' || oil_batch_id from production.floor_job where floor_job_id='${job}'`).split('|') as [string, string];

  // ── Blend ──
  await blend(page, { batchNo, oil, c, shot });

  // ── QC 1 ──
  const cps = async () => ((await must('qc', 'GET', `/v1/prodfloor/qc/checkpoints/${product}`)).checkpoints ?? []) as Array<{ id: string }>;
  if (!(await cps()).length) await must('qc', 'POST', `/v1/prodfloor/qc/checkpoints/${product}`, { reason: 'journey walk', checkpoints: [{ name: 'Odour profile', checkType: 'PASS_FAIL', critical: true }, { name: 'Against the retained reference', checkType: 'REFERENCE' }] });
  const round = async (label: string) => {
    await expect(page.locator('#fb-qr')).toBeVisible();
    if (await page.locator('#fb-qprod').count()) await page.locator('#fb-qprod').selectOption(product);
    await expect(page.locator('[data-cp]').first()).toBeVisible();
    for (const cp of await page.locator('[data-cp]').all()) {
      const v = cp.locator('[data-v]');
      if ((await v.evaluate((e) => e.tagName)) === 'SELECT') await v.selectOption('1');
      else { const [a, b] = (await v.getAttribute('placeholder'))!.split(' – ').map(Number); await v.fill(String((a! + b!) / 2)); }
      if (await cp.locator('[data-photo]').count()) await cp.locator('[data-photo]').fill('walk-photo');
    }
    await shot(label);
    await page.locator('#fb-qr button[type=submit]').click();
  };
  await signIn(page, 'factory', 'qc');
  await openNav(page, 'Batch QC');
  await shot('qc1-choose');
  await page.locator('#fb-qb').selectOption(oil);
  await expect(page.locator('#fb-rfq-code')).toBeVisible();
  await shot('qc1-label');
  await wedge(page, '#fb-rfq-code', batchNo);
  await expect(page.locator('#fb-rfq-code')).toHaveCount(0);
  await round('qc1-round');
  await expect(page.locator('#fb-rk-loc')).toBeVisible();

  // ── QC 1 rack ──
  const rack = `RK-${c}`;
  sql(`insert into location.rack_master (rack_id, rack_code, rack_name, status) values ('${randomUUID()}', '${rack}', 'QC 1 rack', 'ACTIVE')`);
  await wedge(page, '#fb-rk-loc', rack);
  await expect(page.locator('#fb-qc')).toContainText(`On rack ${rack}`);
  await shot('rack');

  // ── Macerate ──
  await signIn(page, 'factory', 'compounding');
  await shot('compounding-landing');
  await openNav(page, 'Oil batches');
  await searchFor(page, batchNo);
  await shot('macerate-start');
  await must('compounding', 'POST', `/v1/oil-batches/${oil}/transition`, { status: 'IN_MATURATION' });
  await signIn(page, 'factory', 'qc');
  await openNav(page, 'Maceration');
  await expect(page.locator('#ra-view')).toContainText(batchNo);
  await shot('macerate');
  // A walk cannot wait 45 days: the floor's own early release, asked by QC and approved by a second person.
  const run = sql(`select maceration_run_id from production.maceration_run where oil_batch_id='${oil}'`);
  await must('qc', 'POST', `/v1/maceration/runs/${run}/release-early`, { reasonCode: 'other', reason: 'journey walk: cannot wait 45 days for the rest' });
  await must('owner', 'POST', `/v1/maceration/runs/${run}/release-early/approve`, { note: 'journey walk: second person' });
  await must('qc', 'POST', '/v1/qc-sample-retentions', { oilBatchId: oil, sampleCode: `RS-${batchNo}`, retainedDt: new Date().toISOString() });

  // ── QC 2 ──
  await openNav(page, 'Batch QC');
  await page.locator('#fb-qb').selectOption(oil);
  await round('qc2-round');
  await expect.poll(() => sql(`select count(*) from quality.batch_qc_round where oil_batch_id='${oil}' and stage='QC2' and decision='APPROVE'`)).toBe('1');
  await shot('qc2-after');
  const { qcParam } = await master();
  await must('qc', 'POST', '/v1/production-qc', { oilBatchId: oil, qcParameterId: qcParam, observedValue: 1.47, specMin: 1.46, specMax: 1.48 });
  await must('compounding', 'POST', `/v1/oil-batches/${oil}/transition`, { status: 'RELEASED' });
  const made = await must('qc', 'POST', '/v1/batch-coas', { oilBatchId: oil, productId: product, sgResult: 1, flashPointResultC: 60, colourAppearance: 'Clear', colourAppearancePass: true, odourDescription: 'Conforms', odourPass: true });
  await must('qc', 'POST', `/v1/batch-coas/${made.batchCoaId ?? made.coa?.batchCoaId}/release`, {});

  // ── Fill, label, pack ──
  await signIn(page, 'factory', 'packaging');
  await shot('packaging-landing');
  await openNav(page, 'Packing orders');
  await createViaForm(page, { productSkuId: { label: 'CH-SKU-1' }, oilBatchId: { label: batchNo }, orderQty: 1 });
  const pkg = sql(`select package_order_id from packaging.package_order where oil_batch_id='${oil}'`);
  await expect(rowById(page, pkg)).toBeVisible();
  await shot('pack-order');
  void pm;
  await rowById(page, pkg).getByRole('button', { name: 'Issue packing materials' }).click();
  await expect.poll(() => sql(`select status from packaging.package_order where package_order_id='${pkg}'`)).toBe('MATERIALS_ISSUED');
  await signIn(page, 'factory', 'filling');
  await shot('filling-landing');
  await openNav(page, 'Fill tickets');
  await createViaForm(page, { packageOrderId: pkg });
  const fill = sql(`select filling_session_id from packaging.filling_session where package_order_id='${pkg}'`);
  await page.reload();
  await expect(page.locator('#ra-title')).toHaveText('Fill tickets');
  await rowById(page, fill).getByRole('button', { name: 'Record fill', exact: true }).click();
  await page.getByLabel('Filled quantity').fill('1');
  await shot('fill');
  await page.getByRole('button', { name: 'Save fill', exact: true }).click();
  await expect.poll(() => sql(`select count(*) from packaging.filling_session_details where filling_session_id='${fill}'`)).toBe('1');
  await rowById(page, fill).getByRole('button', { name: 'End fill', exact: true }).click();
  await confirmDialog(page, 'End fill');
  await expect.poll(() => sql(`select status from packaging.filling_session where filling_session_id='${fill}'`), { timeout: 20_000 }).toBe('DONE');
  await shot('fill-done');
  const fg = (await must('packaging', 'POST', '/v1/finished-good-batches', { packageOrderId: pkg, productSkuId: skuId, producedQty: 1, uomId: kg, manufacturingDate: today(), expiryDate: '2028-11-01' })).batch;
  await must('packaging', 'POST', `/v1/finished-good-batches/${fg.finishedGoodBatchId}/labels`, { labelCount: 1 });
  await signIn(page, 'factory', 'packaging');
  await openNav(page, 'Packing orders');
  await rowById(page, pkg).getByRole('button', { name: 'Complete order' }).click();
  await confirmDialog(page, 'Complete order');
  await expect.poll(() => sql(`select status from packaging.package_order where package_order_id='${pkg}'`)).toBe('COMPLETED');
  await must('packaging', 'POST', '/v1/packaging-qc', { finishedGoodBatchId: fg.finishedGoodBatchId, leakageCheck: 'PASS', labelCheck: 'PASS', cartonCheck: 'PASS' });
  await expect.poll(() => sql(`select status from packaging.finished_good_batch_master where finished_good_batch_id='${fg.finishedGoodBatchId}'`), { timeout: 30_000 }).toBe('RELEASED');

  // ── Pack for the customer, then the van ──
  const so = randomUUID(), soNo = `SO-${c}`, courier = `c${Date.now().toString(36)}`;
  sql(`insert into sales.sales_order (sales_order_id, so_number, order_date, status) values ('${so}', '${soNo}', current_date, 'CONFIRMED');
       insert into sales.courier_connector (provider, display_name) values ('${courier}', 'Walk Courier')`);
  await signIn(page, 'factory', 'packing');
  await shot('packing-landing');
  await openNav(page, 'Packing station');
  await kioskView(page); // a desk role at the packing tablet turns Kiosk view on (Help), as a person would
  await page.locator('#fo-pk-so').selectOption({ label: soNo });
  await page.getByRole('checkbox', { name: new RegExp(fg.batchNumber) }).check();
  await shot('pack-choose');
  await page.getByRole('button', { name: 'Start packing' }).click();
  await expect(page.locator('#kx-say')).toHaveText('Fill one unit and weigh it');
  await page.locator('#fo-u-t').fill('10');
  await page.locator('#fo-u-tol').fill('0.1');
  await page.locator('#fo-u-w').fill('10.05');
  await page.locator('#fo-u-seal').check();
  await shot('pack-unit');
  await typedThenSigned(page, 'Record unit + print label', 'fo-u-w', 10050);
  await expect(page.getByRole('button', { name: 'Open next carton' })).toBeVisible(); // the step after the unit is on screen before More is opened: a redraw closes it
  await inMore(page, () => expect(page.locator('tr', { hasText: 'not in a carton' })).toBeVisible()); // the shipment's tables are behind "More"
  const unit = sql(`select unit_code from sales.shipment_unit u join sales.shipment s using (shipment_id) where s.sales_order_id='${so}'`);
  await page.getByRole('button', { name: 'Open next carton' }).click();
  await page.locator('#fo-scan-u').fill(unit);
  await page.getByRole('button', { name: 'Add to carton' }).click();
  await expect(page.locator('#fo-c-w')).toBeVisible(); // the carton step is on screen before More is opened
  await inMore(page, () => expect(page.locator('tr', { hasText: 'in carton 1' })).toBeVisible()); // the shipment's tables are behind "More"
  await page.locator('#fo-c-w').fill('60');
  await typedThenSigned(page, 'Weigh + close carton', 'fo-c-w', 60000);
  await expect(page.getByRole('button', { name: /Finish packing/ })).toBeVisible(); // the finish step is on screen before More is opened
  await inMore(page, () => expect(page.locator('tr', { hasText: 'Closed' })).toBeVisible()); // the shipment's tables are behind "More"
  await page.getByRole('button', { name: /Finish packing/ }).click();
  await expect(page.locator('#fo-shelf-loc')).toBeVisible();
  await inMore(page, () => expect(page.locator('.chip', { hasText: 'Packed' }).first()).toBeVisible());
  await shot('pack-finished');
  const shelf = `DS-${c}`;
  sql(`insert into location.bin_master (bin_id, bin_code, status) values ('${randomUUID()}', '${shelf}', 'ACTIVE')`);
  await wedge(page, '#fo-shelf-loc', shelf);
  if (!(await page.getByText(`on shelf ${shelf}`).first().isVisible())) await page.getByRole('button', { name: 'Put on the despatch shelf' }).click().catch(() => {});
  await expect(page.getByText(`on shelf ${shelf}`).first()).toBeVisible();
  await signIn(page, 'factory', 'logistics');
  await shot('logistics-landing');
  await openNav(page, 'Logistics station');
  await page.locator('#fo-lg-list [data-lg]', { hasText: soNo }).click();
  const carton = sql(`select carton_code from sales.shipment_carton c join sales.shipment s using (shipment_id) where s.sales_order_id='${so}'`);
  await page.locator('#fo-lg-cc').fill(carton);
  await page.getByRole('button', { name: 'Check carton' }).click();
  await expect(page.getByText(/1 of 1 cartons scanned/)).toBeVisible();
  await page.getByRole('button', { name: 'Generate + print documents' }).click();
  await expect(page.locator('#fo-lg-awbv')).toBeVisible();
  await inMore(page, () => expect(page.getByText(/Invoice \(blank: invoice number/)).toBeVisible()); // the documents on file are behind "More"
  await shot('ship');
  await page.locator('#fo-lg-cr').selectOption(courier);
  await page.locator('#fo-lg-awbv').fill(`AWB${c}`);
  await page.getByRole('button', { name: /Save AWB/ }).click();
  await expect(page.locator('#fo-lg-to')).toBeVisible();
  await inMore(page, () => expect(page.locator('#kx-more')).toContainText(`AWB${c}`));
  await page.locator('#fo-lg-to').fill('Ravi');
  await page.getByRole('button', { name: 'Handed over' }).click();
  await expect(page.locator('#fo-lg-list [data-lg], tr', { hasText: soNo })).toHaveCount(0);
  await shot('shipped');
  expect(jobNo).toBeTruthy();
});

async function blend(page: Page, o: { batchNo: string; oil: string; c: string; shot: (n: string) => Promise<void> }) {
  const bm = `BM-${o.c}`.slice(0, 20).toUpperCase();
  retireMachines();
  try {
    await registerMachine(page, bm, 25);
    await o.shot('devices-machine');
    await signIn(page, 'factory', 'mixer');
    await openNav(page, 'Blend');
    await expect(page.locator('#ra-view')).toContainText(o.batchNo);
    await o.shot('blend-waiting');
    await wedge(page, '#fl-bl-code', o.batchNo);
    await expect(page.locator('#fl-bl-m')).toBeFocused();
    await expect(page.locator('#ra-view'), 'the machine step names each machine and what it takes').toContainText('takes up to 25 kg');
    await wedge(page, '#fl-bl-m', bm);
    // FLOOR-KIOSK: "How much time?" with 15 chosen; what is started with is the blend's planned minutes.
    await startBlend(page);
    await expect(page.locator(`[data-end="${o.oil}"]`)).toBeVisible();
    await expect(page.locator('#ra-view')).toContainText(`In Blender ${bm}`); // the machine's name, which holds its code: said once
    await expect(page.locator(`[data-left="${o.oil}"]`)).toContainText(/(14|15) min left/);
    await o.shot('blend-running');
    await endBlendEarly(page, o.oil, 'walk: the journey does not wait fifteen minutes');
    await expect.poll(() => sql(`select ended_at is not null from production.floor_blend where oil_batch_id='${o.oil}'`)).toBe('t');
    await o.shot('blend-after');
  } finally { retireMachines(); }
}
