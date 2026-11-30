/**
 * FIX-RP — Test_Cases E085, E086, E087 and E091 on the main box (real Postgres, the real
 * PlanningService + ProducePlanService). The Vault is a stub here, as in produce-plan.test.ts;
 * what the real Vault does with an unapproved or superseded version is tc-vault-versions.test.ts.
 *
 *   E085  an accepted requirement resolves to its product's APPROVED formula version.
 *   E086  a version the Vault has not approved is never used: no run, no pick list.
 *   E087  no approved formula: the exception is prepared for the Vault (block recorded on the
 *         requirement, formulator and vault approver alerted), and nothing is created.
 *   E091  a new version approved while a run is open: the run keeps the version it was planned
 *         on, its bill of materials is not re-read, and new demand goes to a new run.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ForbiddenException } from '@nestjs/common';
import { pickLinesMg, type PickLine, type VaultPort } from '@ra/cluster-formula';
import { PlanningService } from '../../../cluster-production/src/planning/planning.service.js';
import { ProducePlanService, PlanBlockedException } from '../../../cluster-production/src/produce/produce-plan.service.js';
import { ensureSchema, productionDb, testClient, principal, closeTestClient } from '../../../test-support/db.js';
import { productWithSku, requirement, kgUom } from '../../../test-support/produce-fixtures.js';

/** formulaId -> the version the Vault currently calls approved (or none). */
const approved = new Map<string, { formulaVersionId: string; versionNumber: number } | null>();
/** Versions the stub Vault will build a pick list for: exactly the approved ones, as the real one. */
const approvedIds = () => new Set([...approved.values()].filter(Boolean).map((v) => v!.formulaVersionId));
const pickCalls: Array<{ formulaVersionId: string; orderQty: number }> = [];

const vaultApi = {
  async formulaLabels(q: { formulaVersionIds: string[]; formulaIds: string[] }) {
    return {
      versions: [],
      formulas: q.formulaIds.map((formulaId) => ({ formulaId, formulaCode: `FRM-${formulaId.slice(0, 4).toUpperCase()}`, approvedVersion: approved.get(formulaId) ?? null })),
      recent: null,
    };
  },
};
let materials: string[] = [];
const vaultPort: VaultPort = {
  async resolveManufacturingInstruction() { return null; },
  async resolvePickList(formulaVersionId, orderQty, _ctx, orderMg): Promise<PickLine[] | null> {
    pickCalls.push({ formulaVersionId, orderQty });
    if (!approvedIds().has(formulaVersionId)) return null; // the real Vault: not approved -> no pick list
    const mg = orderMg !== undefined ? pickLinesMg(orderMg, materials.map((_, i) => (i + 1) * 10)) : null;
    return materials.map((materialId, i) => ({ materialId, requiredQty: (orderQty * (i + 1) / 10).toFixed(4), ...(mg ? { requiredMg: mg[i]! } : {}), sequenceNo: i + 1 }));
  },
};

let planning: PlanningService;
let plan: ProducePlanService;
const user = principal({ roles: ['production'] });

before(async () => {
  await ensureSchema();
  await kgUom();
  materials = [randomUUID(), randomUUID()];
  for (const m of materials) {
    await testClient()`insert into masterdata.material (material_id, material_code, material_name, status) values (${m}, ${`TCF-${m.slice(0, 8)}`}, 'Formula test material', 'ACTIVE')`;
  }
  planning = new PlanningService(productionDb(), vaultPort);
  plan = new ProducePlanService(productionDb(), planning, vaultApi as never);
});
after(closeTestClient);

const orderRow = async (id: string) => (await testClient()`
  select formula_version_id::text, order_qty::float, status from production.production_order where production_order_id = ${id}`)[0]!;
const ingredients = async (id: string) => (await testClient()`
  select material_id::text, required_qty::text from production.production_order_ingredients where production_order_id = ${id} order by required_qty`).map((r) => ({ ...r }));

test('E085: an accepted requirement resolves to the product\'s approved formula version, and the run is planned on it', async () => {
  const p = await productWithSku();
  const v = randomUUID();
  approved.set(p.formulaId, { formulaVersionId: v, versionNumber: 3 });
  const r = await requirement({ sku: p.skuCode, qtyKg: 20 });
  pickCalls.length = 0;
  const res = await plan.planRequirement(r.id, user);
  assert.equal(res.mode, 'created');
  assert.deepEqual(res.formula, { code: `FRM-${p.formulaId.slice(0, 4).toUpperCase()}`, version: 3 });
  assert.deepEqual(pickCalls, [{ formulaVersionId: v, orderQty: 20 }], 'the bill of materials is asked for the approved version only');
  assert.equal((await orderRow(res.productionOrderId)).formula_version_id, v);
  assert.equal((await ingredients(res.productionOrderId)).length, 2);
});

test('E086: a version the Vault has not approved is never used: refused, no run, no ingredient', async () => {
  const draft = randomUUID();
  const before = (await testClient()`select count(*)::int as n from production.production_order where formula_version_id = ${draft}`)[0]!.n;
  await assert.rejects(() => planning.createOrder({ formulaVersionId: draft, orderQty: 5 }, user), ForbiddenException);
  assert.equal((await testClient()`select count(*)::int as n from production.production_order where formula_version_id = ${draft}`)[0]!.n, before);
  // And the one-click planner never picks an unapproved revision: it asks the Vault which version
  // is APPROVED and plans on that one, whatever newer draft exists.
  const p = await productWithSku();
  const v1 = randomUUID();
  approved.set(p.formulaId, { formulaVersionId: v1, versionNumber: 1 });
  const r = await requirement({ sku: p.skuCode, qtyKg: 8 });
  pickCalls.length = 0;
  const res = await plan.planRequirement(r.id, user);
  assert.equal((await orderRow(res.productionOrderId)).formula_version_id, v1);
  assert.ok(pickCalls.every((c) => c.formulaVersionId === v1));
});

test('E087: no approved formula prepares the Vault exception: block recorded, formulator and vault approver alerted, nothing created', async () => {
  const p = await productWithSku();
  approved.set(p.formulaId, null);
  const r = await requirement({ sku: p.skuCode, qtyKg: 4 });
  const runs = (await testClient()`select count(*)::int as n from production.production_order`)[0]!.n as number;
  await assert.rejects(() => plan.planRequirement(r.id, user), (e: unknown) => e instanceof PlanBlockedException);
  const [req] = await testClient()`select produce_block_reason, production_order_id from bridge.production_requirement where alembic_requirement_id = ${r.id}`;
  assert.deepEqual({ ...req }, { produce_block_reason: 'NO_APPROVED_FORMULA', production_order_id: null });
  const alerts = await testClient()`select kind, severity, roles from production.produce_alert where kind = 'formula_needed' and ref_id = ${p.productId}`;
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0]!.severity, 'high');
  for (const role of ['formulator', 'vault_approver']) assert.ok((alerts[0]!.roles as string[]).includes(role), `${role} is alerted`);
  assert.equal((await testClient()`select count(*)::int as n from production.production_order`)[0]!.n, runs);
  // A second try the same day does not raise a second exception.
  await assert.rejects(() => plan.planRequirement(r.id, user));
  assert.equal((await testClient()`select count(*)::int as n from production.produce_alert where kind = 'formula_needed' and ref_id = ${p.productId}`)[0]!.n, 1);
});

test('E091: a new version approved mid-batch: the open run keeps its pinned version and bill of materials; new demand gets a new run', async () => {
  const p = await productWithSku();
  const v1 = randomUUID(), v2 = randomUUID();
  approved.set(p.formulaId, { formulaVersionId: v1, versionNumber: 1 });
  const first = await plan.planRequirement((await requirement({ sku: p.skuCode, qtyKg: 30 })).id, user);
  await testClient()`update production.production_order set status = 'INPROGRESS' where production_order_id = ${first.productionOrderId}`;
  const pinnedLines = await ingredients(first.productionOrderId);

  // The formulator approves v2; v1 is no longer the approved version.
  approved.set(p.formulaId, { formulaVersionId: v2, versionNumber: 2 });
  pickCalls.length = 0;
  const second = await plan.planRequirement((await requirement({ sku: p.skuCode, qtyKg: 10 })).id, user);
  assert.equal(second.mode, 'created');
  assert.notEqual(second.productionOrderId, first.productionOrderId);
  assert.deepEqual(pickCalls.map((c) => c.formulaVersionId), [v2], 'only the new run reads the new version');

  const o1 = await orderRow(first.productionOrderId);
  assert.equal(o1.formula_version_id, v1, 'the batch in progress keeps the version it was planned on');
  assert.equal(o1.order_qty, 30);
  assert.deepEqual(await ingredients(first.productionOrderId), pinnedLines, 'its bill of materials is not re-read');
  assert.equal((await orderRow(second.productionOrderId)).formula_version_id, v2);
});
