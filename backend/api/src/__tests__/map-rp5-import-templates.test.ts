/**
 * MAP-RP-5 — the two plain files handed to the owner (docs/import-templates): one header row and one
 * made-up row marked EXAMPLE each. They are run through the real imports, against real Postgres: the
 * ingredient file on the factory's engine, then the recipe file on the Vault's, whose one line uses
 * that ingredient. A column renamed in the import, or an example that stopped importing, fails here.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ImportEngine, readImportFile } from '@core/backend-kernel';
import { ConfigService } from '../../../backend-kernel/src/config/config.service.js';
import { EnvKmsAdapter } from '../../../cluster-formula/src/crypto/env-kms.adapter.js';
import { VaultService } from '../../../cluster-formula/src/vault.service.js';
import { FormulasService } from '../../../cluster-formula/src/formulas/formulas.service.js';
import { ApprovalsService } from '../../../cluster-formula/src/approvals/approvals.service.js';
import { MaterialCatalogue, materialCatalogueDigest } from '../../../cluster-formula/src/facts-bridge/material-catalogue.js';
import { FormulaSetupService } from '../../../cluster-formula/src/setup/formula-setup.service.js';
import { FORMULAS, formulasKind } from '../../../cluster-formula/src/imports/formula-import.kind.js';
import * as vaultDb from '../../../cluster-formula/src/__tests__/db.js';
import { FloorCodeService } from '../floor/floor-code.service.js';
import { MaterialImportService } from '../floor/material-import.service.js';
import { factoryKinds } from '../imports/factory-kinds.js';
import { INGREDIENTS } from '../imports/kind-specs.js';
import { PurchasePriceService } from '../imports/purchase-price.service.js';
import { ensureSchema, testClient, principal, closeTestClient } from '../../../test-support/db.js';

const FILES = join(dirname(fileURLToPath(import.meta.url)), '../../../../docs/import-templates');
const file = (name: string) => readFileSync(join(FILES, name));
const sql = () => testClient();
const buyer = principal({ userId: randomUUID(), roles: ['owner'], permissions: [INGREDIENTS.permission] });
const formulator = principal({ userId: randomUUID(), roles: ['formulator'], permissions: [FORMULAS.permission, 'formula:formula_ingredients:write'] });
const wipe = async () => {
  // The same bytes are answered "already imported" the second time; a reused test database starts again.
  for (const [db, schema, name] of [[sql(), 'platform', 'ingredients.csv'], [vaultDb.testClient(), 'formula', 'recipes.csv']] as const) {
    await db.unsafe(`delete from ${schema}.import_job_row where import_job_id in (select import_job_id from ${schema}.import_job where file_name = $1)`, [name]);
    await db.unsafe(`delete from ${schema}.import_job where file_name = $1`, [name]);
  }
  await sql()`delete from masterdata.material where material_code = 'EXAMPLE-ING-001'`;
  await vaultDb.testClient()`update formula.formula_master set formula_code = ${`WAS-EXAMPLE-${randomUUID().slice(0, 8)}`} where formula_code = 'EXAMPLE-RECIPE'`;
};

before(async () => {
  await ensureSchema(); await vaultDb.ensureSchema();
  await sql()`insert into platform.uom_master (uom_code, uom_name, status) values ('kg', 'kg', 'ACTIVE') on conflict (uom_code) do nothing`;
  await wipe();
});
after(async () => { await wipe(); await vaultDb.closeTestClient(); await closeTestClient(); });

test('each file has the import\'s own columns, in order, and one row marked EXAMPLE', () => {
  for (const [name, spec] of [['ingredients.csv', INGREDIENTS], ['recipes.csv', FORMULAS]] as const) {
    const read = readImportFile(file(name));
    assert.ok(read.ok, name);
    const rows = read.table.filter((r) => r.some((c) => c.trim()));
    assert.deepEqual(rows[0], spec.columns.map((c) => c.header), name);
    assert.equal(rows.length, 2, name);
    assert.match(rows[1]!.join(' '), /EXAMPLE/, name);
  }
});

test('the ingredient file imports, finished; then the recipe file seals one version of that ingredient', async () => {
  const today = '2026-12-23';
  const factory = new ImportEngine(sql(), 'platform', factoryKinds(sql(), new MaterialImportService(sql(), new FloorCodeService(sql())), new PurchasePriceService(sql())));
  const bytes = file('ingredients.csv');
  const pre = await factory.preview('ingredients', { bytes, fileName: 'ingredients.csv' }, { principal: buyer, today });
  assert.equal(pre.commitRefusal.all_or_nothing, null, JSON.stringify(pre.rows.map((r) => r.problems)));
  assert.equal(pre.rows[0]!.notes.some((n) => /unfinished/i.test(n)), false);
  await factory.commit(pre.job.importJobId, { bytes }, { principal: buyer, today });
  const [m] = await sql()<{ material_id: string; material_code: string; material_name: string; status: string }[]>`select material_id::text, material_code, material_name, status from masterdata.material where material_code = 'EXAMPLE-ING-001'`;
  assert.equal(m!.status, 'ACTIVE');

  const kms = new EnvKmsAdapter(new ConfigService({ DATABASE_URL: 'postgres://unused/x', JWT_SECRET: 'x'.repeat(32), FORMULA_KEK: 'E5XKPEcT95cQUOo4NpUPk1EPEDFMGzp3AAu27ComFvg=' }));
  const db = vaultDb.formulaDb() as never, catalogue = new MaterialCatalogue();
  const held = [{ materialId: m!.material_id, materialCode: m!.material_code, materialName: m!.material_name }];
  catalogue.receive({ digest: materialCatalogueDigest(held), materials: held });
  const vault = new VaultService(db, kms), formulas = new FormulasService(db, kms, vault, catalogue);
  const setup = new FormulaSetupService(db, kms, vault, formulas, new ApprovalsService(db, vault), catalogue);
  await formulas.createFormula({ formulaCode: 'EXAMPLE-RECIPE', formulaName: 'EXAMPLE recipe' }, formulator);
  const engine = new ImportEngine(vaultDb.testClient(), 'formula', [formulasKind(vaultDb.testClient(), setup)] as never);
  const recipe = file('recipes.csv');
  const p2 = await engine.preview('formulas', { bytes: recipe, fileName: 'recipes.csv' }, { principal: formulator, today });
  assert.equal(p2.commitRefusal.all_or_nothing, null, JSON.stringify(p2.rows.map((r) => r.problems)));
  const done = await engine.commit(p2.job.importJobId, { bytes: recipe }, { principal: formulator, today });
  assert.equal(done.job.status, 'committed', JSON.stringify(done.job));
  const [v] = await vaultDb.testClient()<{ n: number }[]>`select count(*)::int as n from formula.formula_ingredients i join formula.formula_version v on v.formula_version_id = i.formula_version_id join formula.formula_master m on m.formula_id = v.formula_id where m.formula_code = 'EXAMPLE-RECIPE'`;
  assert.equal(v!.n, 1);
});
