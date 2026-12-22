/* Factory: MAP-RP-3/4. What RAW OS's buttons open by a product's code, and new goods saved unfinished. */
import { expect, test } from '@playwright/test';
import { master, must, producible, signedCatalogue, sku } from '../../harness/chain';
import { createViaForm, openNav, signIn, sql, uniq } from '../../harness/walk';

test('RAW OS asks how far a product has come: main box and Vault answer together, a retired ingredient turns approved into linked, no recipe word leaves', async () => {
  await producible();
  const { mat } = await master();
  const say = async () => {
    const r = await signedCatalogue({ op: 'links', codes: ['CH-SKU-1', 'NO-SUCH'] });
    expect(r.status).toBe(200);
    expect(r.body).not.toMatch(/CH-F-1|Chain raw material|CH-RM-1|CH-RX-1|percent/i);
    const j = JSON.parse(r.body); return (j.data ?? j).links;
  };
  expect(await say()).toEqual([
    { sku_code: 'CH-SKU-1', held: true, recipe: 'approved', packing: 'listed', quality: 'approved' },
    { sku_code: 'NO-SUCH', held: false, recipe: 'none', packing: 'none', quality: 'none' }]);
  await must('owner', 'PATCH', `/v1/masters/materials/${mat}`, { status: 'INACTIVE' });
  try { expect((await say())[0].recipe).toBe('linked'); } finally { await must('owner', 'PATCH', `/v1/masters/materials/${mat}`, { status: 'ACTIVE' }); }
  expect((await say())[0].recipe).toBe('approved');
});

test('an address opens one product\'s packing list; a line is added, changed and switched off', async ({ page }, info) => {
  const c = uniq('PL', info);
  const product = (await must('owner', 'POST', '/v1/products', { productCode: c, productName: 'Walk product' })).productId;
  const pack = (await must('owner', 'POST', '/v1/product-skus', { skuCode: `${c}:100G`, productId: product, packSize: '100 g', netContentMg: 100_000 })).productSkuId;
  const cap = (await must('owner', 'POST', '/v1/packaging-materials', { packagingMaterialCode: `CAP-${c}`, packagingMaterialName: `Cap ${c}` })).packagingMaterialId;
  await signIn(page, 'factory', 'packaging');
  await openNav(page, 'Packing lists'); // a first sign-in offers the tutorial: it is answered here, not under the sheet
  await page.goto(`${new URL(page.url()).origin}/#/packaging/packing-lists/${c}`);
  await page.reload();
  const sheet = page.locator('#pl-sheet');
  await expect(sheet).toContainText('No list yet');
  await sheet.locator('#pl-item').selectOption(cap);
  await sheet.locator('#pl-qty').fill('2');
  await sheet.getByRole('button', { name: 'Add to the list' }).click();
  const line = sheet.locator('tr', { hasText: `Cap ${c}` });
  await expect(line.locator('[data-qty]')).toHaveValue('2');
  await line.locator('[data-qty]').fill('3');
  await line.locator('[data-qty]').press('Tab');
  await expect.poll(() => sql(`select required_qty::float8 from packaging.packaging_bom_master where product_sku_id = '${pack}'`)).toBe('3');
  await sheet.locator('tr', { hasText: `Cap ${c}` }).locator('[data-use]').uncheck();
  await expect.poll(() => sql(`select status from packaging.packaging_bom_master where product_sku_id = '${pack}'`)).toBe('INACTIVE');
  await expect(sheet).toContainText('No list yet');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
});

test('an address opens one product\'s quality spec, and saving it is kept', async ({ page }, info) => {
  const c = uniq('QS', info);
  const product = (await must('owner', 'POST', '/v1/products', { productCode: c, productName: 'Walk product' })).productId;
  await signIn(page, 'factory', 'qc');
  await openNav(page, 'Product test specs'); // a first sign-in offers the tutorial: it is answered here, not under the sheet
  await page.goto(`${new URL(page.url()).origin}/#/qc/product-test-specs/${c}`);
  await page.reload();
  await expect(page.locator('#ra-sform')).toContainText(c);
  for (const [id, v] of [['ra-sg1', '0.9'], ['ra-sg2', '1'], ['ra-fp1', '60'], ['ra-fp2', '90'], ['ra-shelf', '24']] as const) await page.locator(`#${id}`).fill(v);
  await page.locator('#ra-ssave').click();
  await expect(page.locator('#ra-sform')).toHaveCount(0);
  expect(sql(`select shelf_life_months from production.product_qc_spec where product_id = '${product}'`)).toBe('24');
});

test('a new ingredient without its CAS number is saved, says so, and is finished from there; the checklist lists it until then', async ({ page }, info) => {
  await sku();
  const c = uniq('UF', info);
  await signIn(page, 'factory', 'owner');
  await openNav(page, 'Materials');
  await createViaForm(page, { materialCode: c, materialName: `Material ${c}` });
  await expect(page.locator('#mg-list')).toContainText('CAS number');
  await page.locator('#mg-later').click();
  expect(sql(`select status from masterdata.material where material_code = '${c}'`)).toBe('UNFINISHED');
  await openNav(page, 'Factory setup');
  const row = page.locator('#sg-materials tr', { hasText: c });
  await expect(row).toContainText('CAS number');
  await row.getByRole('button', { name: 'Enter it' }).click();
  await page.locator('#ra-eform [data-name="casNumber"]').fill('5989-27-5');
  await page.locator('#ra-esave').click();
  await expect(page.locator('#ra-eform')).toHaveCount(0);
  await expect(page.locator('#sg-materials tr', { hasText: c })).toHaveCount(0);
  expect(sql(`select status from masterdata.material where material_code = '${c}'`)).toBe('ACTIVE');
});
