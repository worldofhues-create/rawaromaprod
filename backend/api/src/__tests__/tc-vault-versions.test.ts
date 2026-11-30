/**
 * FIX-RP — Test_Cases E086 and E091, the Vault's half (real VaultService / FormulasService /
 * ApprovalsService / FormulaLookupService on the formula schema; the main box's half is
 * tc-production-formula.test.ts). What the floor is handed is the coded pick list, so that is what
 * is asked here.
 *
 *   E086  an unapproved revision of an approved formula is never handed out; the approved version
 *         stays the current one until the revision is approved by someone else.
 *   E091  approving v2 supersedes v1, and v1 can no longer be read or edited. That is WHY the main
 *         box pins a run's bill of materials at planning (production_order_ingredients, pick list,
 *         floor lines): a batch in flight never goes back to the Vault for its recipe.
 */
import { test, before, after as afterAll } from 'node:test';
import assert from 'node:assert/strict';
import { ForbiddenException } from '@nestjs/common';
import { uuidv7 } from '@core/data-kernel';
import { ConfigService } from '../../../backend-kernel/src/config/config.service.js';
import { EnvKmsAdapter } from '../../../cluster-formula/src/crypto/env-kms.adapter.js';
import { VaultService } from '../../../cluster-formula/src/vault.service.js';
import { FormulasService } from '../../../cluster-formula/src/formulas/formulas.service.js';
import { ApprovalsService } from '../../../cluster-formula/src/approvals/approvals.service.js';
import { FormulaLookupService } from '../../../cluster-formula/src/formula-lookup.service.js';
import { principal } from '../../../test-support/db.js';
import { ensureSchema, formulaDb, closeTestClient } from '../../../cluster-formula/src/__tests__/db.js';

const config = new ConfigService({
  DATABASE_URL: 'postgres://apple@localhost:5432/unused',
  JWT_SECRET: 'x'.repeat(32),
  FORMULA_KEK: 'E5XKPEcT95cQUOo4NpUPk1EPEDFMGzp3AAu27ComFvg=',
  INTERNAL_BRIDGE_KEY: `tc-vault-versions-${'k'.repeat(32)}`,
});
const refuse = async (): Promise<never> => { throw new Error('the Vault must not call the main box for a pick list'); };
const noMasterdata = { findMaterial: refuse, findAliasForMaterial: refuse, findAliasesForMaterials: refuse, searchMaterials: refuse };
const editorMasterdata = { findMaterial: async () => null, findAliasForMaterial: async () => ({ rmAliasId: uuidv7(), aliasName: 'RX' }), findAliasesForMaterials: async () => new Map(), searchMaterials: async () => [] };

let formulas: FormulasService;
let approvals: ApprovalsService;
let lookup: FormulaLookupService;
const author = principal({ userId: uuidv7() });
const approver = principal({ userId: uuidv7() });

before(async () => {
  await ensureSchema();
  const db = formulaDb();
  const kms = new EnvKmsAdapter(config);
  const vault = new VaultService(db as any, kms);
  formulas = new FormulasService(db as any, kms, vault, editorMasterdata as any);
  approvals = new ApprovalsService(db as any, vault);
  lookup = new FormulaLookupService(vault, noMasterdata as any, config);
});
afterAll(closeTestClient);

async function formulaWithApprovedV1() {
  const f = await formulas.createFormula({ formulaCode: `TCV-${uuidv7()}`, formulaName: 'Version pin test' }, author);
  const v1 = await formulas.createVersion({ formulaId: f.formulaId, versionNumber: 1 }, author);
  await formulas.addIngredients(v1.formulaVersionId, { ingredients: [{ materialId: uuidv7(), percentage: 40, sequenceNo: 1 }, { materialId: uuidv7(), percentage: 60, sequenceNo: 2 }] }, author);
  await approvals.approveVersion(v1.formulaVersionId, {}, approver);
  return { formulaId: f.formulaId, v1: v1.formulaVersionId };
}

test('E086: an unapproved revision is never handed out; the approved version stays current', async () => {
  const { formulaId, v1 } = await formulaWithApprovedV1();
  const v2 = await formulas.createVersion({ formulaId, versionNumber: 2 }, author);
  await formulas.addIngredients(v2.formulaVersionId, { ingredients: [{ materialId: uuidv7(), percentage: 100, sequenceNo: 1 }] }, author);

  await assert.rejects(() => lookup.resolvePickList(v2.formulaVersionId, 10, { actorId: author.userId }), ForbiddenException);
  await assert.rejects(() => lookup.resolveManufacturingLines(v2.formulaVersionId, 10, { actorId: author.userId }), ForbiddenException);
  assert.equal((await lookup.resolvePickList(v1, 10, { actorId: author.userId }))!.length, 2, 'v1, the approved version, still resolves');
  assert.equal((await formulas.getFormula(formulaId))!.currentVersionId, v1);
  // The author cannot approve their own revision into use (SoD).
  await assert.rejects(() => approvals.approveVersion(v2.formulaVersionId, {}, author));
  assert.equal((await formulas.getVersion(v2.formulaVersionId))!.status === 'APPROVED', false);
});

test('E091: approving v2 supersedes v1, which can no longer be read or edited, so a run must pin its own lines', async () => {
  const { formulaId, v1 } = await formulaWithApprovedV1();
  const before = await lookup.resolvePickList(v1, 25, { actorId: author.userId });
  assert.equal(before!.length, 2);
  const v2 = await formulas.createVersion({ formulaId, versionNumber: 2 }, author);
  await formulas.addIngredients(v2.formulaVersionId, { ingredients: [{ materialId: uuidv7(), percentage: 100, sequenceNo: 1 }] }, author);
  await approvals.approveVersion(v2.formulaVersionId, {}, approver);

  const v1After = await formulas.getVersion(v1);
  assert.equal(v1After!.status, 'SUPERSEDED');
  assert.equal(v1After!.supersededByVersionId, v2.formulaVersionId);
  assert.equal((await formulas.getFormula(formulaId))!.currentVersionId, v2.formulaVersionId);
  await assert.rejects(() => lookup.resolvePickList(v1, 25, { actorId: author.userId }), ForbiddenException, 'a superseded version is not re-read');
  await assert.rejects(() => formulas.addIngredients(v1, { ingredients: [{ materialId: uuidv7(), percentage: 1 }] }, author), /not DRAFT/);
  assert.equal((await lookup.resolvePickList(v2.formulaVersionId, 25, { actorId: author.userId }))!.length, 1);
});
