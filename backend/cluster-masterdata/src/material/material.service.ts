/**
 * MaterialService — CRUD over the material master + its dependents: MATERIAL, RM_ALIAS,
 * MATERIAL_QC_SPECIFICATIONS, MATERIAL_STORAGE_RULES, MATERIAL_AGEING.
 *
 * Two creates carry an outbox event recorded inside the same transaction as the write:
 *   - createMaterial → `masterdata.material.created` {materialId}
 *   - createRmAlias  → `masterdata.alias.created` {rmAliasId, materialId}
 * Create stamps status "ACTIVE" (a material short of a fact a batch needs: "UNFINISHED", material-gaps.ts) + created_by/updated_by from the principal. numeric →
 * String(n); dates arrive as ISO strings and are stored on date columns as-is. In-schema
 * FKs + cross-schema soft refs are inserted as plain uuids.
 */
import { BadRequestException, ConflictException, Inject, Injectable } from '@nestjs/common';
import { isTotalRow, MATERIAL_NAME_KEY_SQL, materialNameKey, nameLockKey } from './material-names.js';
import { MATERIAL_GAPS_SQL, NO_CAS, UNFINISH_MATERIAL_SQL, UNFINISHED, isNoCas } from './material-gaps.js';
import { desc, eq, lt, sql } from 'drizzle-orm';
import { recordOutbox, type AuthPrincipal } from '@core/backend-kernel';
import { uuidv7 } from '@core/data-kernel';
import {
  MASTERDATA_DB,
  masterdataSchema,
  type MasterdataDb,
} from '../cluster-masterdata.tokens.js';
import { masterdataEvents } from '../cluster-masterdata.events.js';
import type { Page, ListQuery } from '../cluster-masterdata.dtos.js';
import type {
  CreateMaterial,
  CreateMaterialAgeing,
  CreateMaterialQcSpecification,
  CreateMaterialStorageRule,
  CreateRmAlias,
} from '../cluster-masterdata.dtos.js';
import { ensure, paginate } from '../_helpers.js';

const {
  material,
  rmAlias,
  materialQcSpecifications,
  materialStorageRules,
  materialAgeing,
  outbox,
} = masterdataSchema;

@Injectable()
export class MaterialService {
  constructor(@Inject(MASTERDATA_DB) private readonly db: MasterdataDb) {}

  /* ── material — create emits masterdata.material.created ─────────────── */

  /**
   * `overrideMaterialId` is a SCRIPT-ONLY escape hatch (never part of `CreateMaterial`'s Zod
   * schema, so no HTTP caller can ever reach it via `ZodValidationPipe` — see
   * `material.controller.ts`, which always calls `createMaterial(body, principal)` with exactly
   * two arguments). It exists solely for `scripts/demo-seed.ts`'s deterministic id contract
   * (`scripts/demo-seed-shared.ts`): the demo's factory phase (this DB) and vault phase (a
   * SEPARATE `vault_demo` database on a box with no network path to this one) must agree on the
   * same material id for a given material code without ever querying each other.
   */
  async createMaterial(body: CreateMaterial, principal: AuthPrincipal, overrideMaterialId?: string) {
    // STOCK-FIX-RP (STK-18): never a sheet's total row, never a second material of the same name
    // (case and spaces aside). Two creates of one name are serialised on an advisory lock.
    const name = String(body.materialName ?? '').trim();
    if (!name) throw new BadRequestException('A material needs a name.');
    if (isTotalRow(name)) throw new BadRequestException(`"${name}" is a sheet's total row, not a material.`);
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${nameLockKey(name)}))`);
      const [same] = (await tx.execute(sql`
        select material_code, material_name from masterdata.material where ${MATERIAL_NAME_KEY_SQL} = ${materialNameKey(name)} limit 1`)) as unknown as Array<{ material_code: string | null; material_name: string }>;
      if (same) throw new ConflictException(`A material named "${same.material_name}" is already on file (${same.material_code ?? 'no code'}). One material, one name: use it, or tell the two apart in the name.`);
      const materialId = overrideMaterialId ?? uuidv7();
      const row = ensure(
        (
          await tx
            .insert(material)
            .values({
              materialId,
              materialGroupId: body.materialGroupId ?? null,
              materialTypeId: body.materialTypeId ?? null,
              materialCategoryId: body.materialCategoryId ?? null,
              materialCode: body.materialCode,
              materialName: name,
              uomId: body.uomId ?? null,
              description: body.description ?? null,
              scientificName: body.scientificName ?? null,
              density: body.density != null ? String(body.density) : null,
              casNumber: isNoCas(body.casNumber) ? NO_CAS : body.casNumber?.trim() || null,
              shelfLifeDays: body.shelfLifeDays ?? null,
              reorderLevel: body.reorderLevel != null ? String(body.reorderLevel) : null,
              minStock: body.minStock != null ? String(body.minStock) : null,
              maxStock: body.maxStock != null ? String(body.maxStock) : null,
              qcRequired: body.qcRequired ?? null,
              hazardClass: body.hazardClass ?? null,
              hazardSource: body.hazardClass ? body.hazardSource ?? null : null,
              densitySource: body.density != null ? body.densitySource ?? null : null,
              status: 'ACTIVE',
              createdBy: principal.userId,
              updatedBy: principal.userId,
            })
            .returning()
        )[0],
      );

      await recordOutbox(
        tx,
        outbox,
        masterdataEvents.materialCreated,
        { materialId },
        materialId,
      );

      // MAP-RP-4: saved all the same, but not for a batch until the facts a batch needs are there.
      await tx.execute(sql`${sql.raw(UNFINISH_MATERIAL_SQL)}${materialId}::uuid`);
      const [g] = (await tx.execute(sql`select status, ${sql.raw(MATERIAL_GAPS_SQL)} as missing from masterdata.material m where m.material_id = ${materialId}::uuid`)) as unknown as Array<{ status: string; missing: string[] }>;
      return { ...row, status: g!.status, missing: g!.status === UNFINISHED ? g!.missing : [] };
    });
  }

  async listMaterials(query: ListQuery): Promise<Page<typeof material.$inferSelect>> {
    const rows = await this.db
      .select()
      .from(material)
      .where(query.cursor ? lt(material.materialId, query.cursor) : undefined)
      .orderBy(desc(material.materialId))
      .limit(query.limit + 1);
    return paginate(rows, query.limit, (r) => r.materialId);
  }

  async getMaterial(id: string) {
    return (
      (await this.db.select().from(material).where(eq(material.materialId, id)).limit(1))[0] ??
      null
    );
  }

  /* ── rm_alias — create emits masterdata.alias.created ───────────────── */

  async createRmAlias(body: CreateRmAlias, principal: AuthPrincipal) {
    return this.db.transaction(async (tx) => {
      const rmAliasId = uuidv7();
      const row = ensure(
        (
          await tx
            .insert(rmAlias)
            .values({
              rmAliasId,
              materialId: body.materialId,
              aliasName: body.aliasName,
              aliasType: body.aliasType ?? null,
              status: 'ACTIVE',
              createdBy: principal.userId,
              updatedBy: principal.userId,
            })
            .returning()
        )[0],
      );

      await recordOutbox(
        tx,
        outbox,
        masterdataEvents.aliasCreated,
        { rmAliasId, materialId: body.materialId },
        rmAliasId,
      );

      return row;
    });
  }

  async listRmAliases(query: ListQuery): Promise<Page<typeof rmAlias.$inferSelect>> {
    // SECURITY: rm_alias is readable by Compounding + Production Floor (they must see aliases),
    // and those roles are masked. So this list must NOT carry the real material code/name — that
    // would defeat the mask. We return the raw row (material_id gets nulled + alias attached by the
    // global MaterialMaskingInterceptor for non-reveal callers); the alias name is the readable key.
    const rows = await this.db
      .select()
      .from(rmAlias)
      .where(query.cursor ? lt(rmAlias.rmAliasId, query.cursor) : undefined)
      .orderBy(desc(rmAlias.rmAliasId))
      .limit(query.limit + 1);
    return paginate(rows, query.limit, (r) => r.rmAliasId);
  }

  async getRmAlias(id: string) {
    return (
      (await this.db.select().from(rmAlias).where(eq(rmAlias.rmAliasId, id)).limit(1))[0] ??
      null
    );
  }

  /* ── material_qc_specifications ─────────────────────────────────────── */

  async createMaterialQcSpecification(
    body: CreateMaterialQcSpecification,
    principal: AuthPrincipal,
  ) {
    return ensure(
      (
        await this.db
          .insert(materialQcSpecifications)
          .values({
            materialId: body.materialId,
            qcParameterId: body.qcParameterId ?? null,
            minValue: body.minValue != null ? String(body.minValue) : null,
            maxValue: body.maxValue != null ? String(body.maxValue) : null,
            targetValue: body.targetValue != null ? String(body.targetValue) : null,
            status: 'ACTIVE',
            createdBy: principal.userId,
            updatedBy: principal.userId,
          })
          .returning()
      )[0],
    );
  }

  async listMaterialQcSpecifications(
    query: ListQuery,
  ): Promise<Page<Record<string, unknown>>> {
    const rows = (await this.db.execute(sql`
      select s.material_qc_specification_id as "materialQcSpecificationId",
             s.material_id as "materialId", m.material_code as "materialCode", m.material_name as "materialName",
             s.qc_parameter_id as "qcParameterId", p.parameter_name as "parameterName",
             s.min_value as "minValue", s.max_value as "maxValue", s.target_value as "targetValue", s.status as "status"
        from masterdata.material_qc_specifications s
        left join masterdata.material m on m.material_id = s.material_id
        left join quality.qc_parameter_master p on p.qc_parameter_id = s.qc_parameter_id
       ${query.cursor ? sql`where s.material_qc_specification_id < ${query.cursor}` : sql``}
       order by s.material_qc_specification_id desc
       limit ${query.limit + 1}`)) as unknown as Array<Record<string, unknown>>;
    return paginate(Array.from(rows), query.limit, (r) => r.materialQcSpecificationId as string);
  }

  async getMaterialQcSpecification(id: string) {
    return (
      (
        await this.db
          .select()
          .from(materialQcSpecifications)
          .where(eq(materialQcSpecifications.materialQcSpecificationId, id))
          .limit(1)
      )[0] ?? null
    );
  }

  /* ── material_storage_rules ─────────────────────────────────────────── */

  async createMaterialStorageRule(
    body: CreateMaterialStorageRule,
    principal: AuthPrincipal,
  ) {
    return ensure(
      (
        await this.db
          .insert(materialStorageRules)
          .values({
            materialId: body.materialId,
            storageLocationTypeId: body.storageLocationTypeId ?? null,
            minTemperature: body.minTemperature ?? null,
            maxTemperature: body.maxTemperature ?? null,
            storageCondition: body.storageCondition ?? null,
            status: 'ACTIVE',
            createdBy: principal.userId,
            updatedBy: principal.userId,
          })
          .returning()
      )[0],
    );
  }

  async listMaterialStorageRules(
    query: ListQuery,
  ): Promise<Page<Record<string, unknown>>> {
    const rows = (await this.db.execute(sql`
      select r.material_storage_rule_id as "materialStorageRuleId",
             r.material_id as "materialId", m.material_code as "materialCode", m.material_name as "materialName",
             r.min_temperature as "minTemperature", r.max_temperature as "maxTemperature",
             r.storage_condition as "storageCondition", r.status as "status"
        from masterdata.material_storage_rules r
        left join masterdata.material m on m.material_id = r.material_id
       ${query.cursor ? sql`where r.material_storage_rule_id < ${query.cursor}` : sql``}
       order by r.material_storage_rule_id desc
       limit ${query.limit + 1}`)) as unknown as Array<Record<string, unknown>>;
    return paginate(Array.from(rows), query.limit, (r) => r.materialStorageRuleId as string);
  }

  async getMaterialStorageRule(id: string) {
    return (
      (
        await this.db
          .select()
          .from(materialStorageRules)
          .where(eq(materialStorageRules.materialStorageRuleId, id))
          .limit(1)
      )[0] ?? null
    );
  }

  /* ── material_ageing ────────────────────────────────────────────────── */

  async createMaterialAgeing(body: CreateMaterialAgeing, principal: AuthPrincipal) {
    return ensure(
      (
        await this.db
          .insert(materialAgeing)
          .values({
            materialId: body.materialId,
            inventoryBatchId: body.inventoryBatchId ?? null,
            storageLocationId: body.storageLocationId ?? null,
            quantityOnHand:
              body.quantityOnHand != null ? String(body.quantityOnHand) : null,
            uomId: body.uomId ?? null,
            receiptDate: body.receiptDate ?? null,
            snapshotDate: body.snapshotDate ?? null,
            ageingDays: body.ageingDays ?? null,
            ageingBucket: body.ageingBucket ?? null,
            status: 'ACTIVE',
            createdBy: principal.userId,
            updatedBy: principal.userId,
          })
          .returning()
      )[0],
    );
  }

  async listMaterialAgeings(
    query: ListQuery,
  ): Promise<Page<typeof materialAgeing.$inferSelect>> {
    const rows = await this.db
      .select()
      .from(materialAgeing)
      .where(query.cursor ? lt(materialAgeing.materialAgeingId, query.cursor) : undefined)
      .orderBy(desc(materialAgeing.materialAgeingId))
      .limit(query.limit + 1);
    return paginate(rows, query.limit, (r) => r.materialAgeingId);
  }

  async getMaterialAgeing(id: string) {
    return (
      (
        await this.db
          .select()
          .from(materialAgeing)
          .where(eq(materialAgeing.materialAgeingId, id))
          .limit(1)
      )[0] ?? null
    );
  }
}
