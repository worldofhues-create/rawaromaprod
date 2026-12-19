/**
 * VendorService — CRUD over the vendor masters: VENDOR_DETAILS, VENDOR_CONTACT,
 * VENDOR_RM_MAPPING. Create stamps status "ACTIVE" + created_by/updated_by from the
 * principal. List is cursor-paginated by descending PK. Soft refs (organization_id,
 * address_id, base_currency_id, material_id) are inserted as plain uuids.
 */
import { Inject, Injectable } from '@nestjs/common';
import { desc, eq, lt, sql } from 'drizzle-orm';
import type { AuthPrincipal } from '@core/backend-kernel';
import {
  PROCUREMENT_DB,
  procurementSchema,
  type ProcurementDb,
} from '../cluster-procurement.tokens.js';
import type { Page, ListQuery } from '../cluster-procurement.dtos.js';
import type {
  CreateVendorContact,
  CreateVendorDetails,
  CreateVendorRmMapping,
} from '../cluster-procurement.dtos.js';
import { ensure, paginate } from '../_helpers.js';
import { indiaMonth } from '@core/backend-kernel';

const { vendorDetails, vendorContact, vendorRmMapping } = procurementSchema;

@Injectable()
export class VendorService {
  constructor(@Inject(PROCUREMENT_DB) private readonly db: ProcurementDb) {}

  /* ── vendor_details ─────────────────────────────────────────────────── */

  async createVendorDetails(body: CreateVendorDetails, principal: AuthPrincipal) {
    return ensure(
      (
        await this.db
          .insert(vendorDetails)
          .values({
            organizationId: body.organizationId ?? null,
            // Vendor code auto-generates (VEN-YYYYMM-#####) when the form leaves it blank.
            vendorCode:
              (body.vendorCode && String(body.vendorCode).trim()) ||
              'VEN-' + indiaMonth().replace('-', '') + '-' + String(Date.now()).slice(-9),
            vendorName: body.vendorName ?? null,
            addressId: body.addressId ?? null,
            baseCurrencyId: body.baseCurrencyId ?? null,
            paymentTerms: body.paymentTerms ?? null,
            gstin: body.gstin ?? null,
            panNumber: body.panNumber ?? null,
            bankName: body.bankName ?? null,
            bankAccountNumber: body.bankAccountNumber ?? null,
            bankIfsc: body.bankIfsc ?? null,
            contactEmail: body.contactEmail ?? null,
            contactPhone: body.contactPhone ?? null,
            status: 'ACTIVE',
            createdBy: principal.userId,
            updatedBy: principal.userId,
          })
          .returning()
      )[0],
    );
  }

  async listVendorDetails(
    query: ListQuery,
  ): Promise<Page<typeof vendorDetails.$inferSelect>> {
    const rows = await this.db
      .select()
      .from(vendorDetails)
      .where(query.cursor ? lt(vendorDetails.vendorId, query.cursor) : undefined)
      .orderBy(desc(vendorDetails.vendorId))
      .limit(query.limit + 1);
    return paginate(rows, query.limit, (r) => r.vendorId);
  }

  async getVendorDetails(id: string) {
    return (
      (
        await this.db
          .select()
          .from(vendorDetails)
          .where(eq(vendorDetails.vendorId, id))
          .limit(1)
      )[0] ?? null
    );
  }

  /* ── vendor_contact ─────────────────────────────────────────────────── */

  async createVendorContact(body: CreateVendorContact, principal: AuthPrincipal) {
    return ensure(
      (
        await this.db
          .insert(vendorContact)
          .values({
            vendorId: body.vendorId ?? null,
            contactName: body.contactName ?? null,
            designation: body.designation ?? null,
            email: body.email ?? null,
            mobileNumber: body.mobileNumber ?? null,
            isPrimary: body.isPrimary ?? null,
            contactType: body.contactType ?? null,
            status: 'ACTIVE',
            createdBy: principal.userId,
            updatedBy: principal.userId,
          })
          .returning()
      )[0],
    );
  }

  async listVendorContacts(
    query: ListQuery,
  ): Promise<Page<typeof vendorContact.$inferSelect>> {
    const rows = await this.db
      .select()
      .from(vendorContact)
      .where(query.cursor ? lt(vendorContact.vendorContactId, query.cursor) : undefined)
      .orderBy(desc(vendorContact.vendorContactId))
      .limit(query.limit + 1);
    return paginate(rows, query.limit, (r) => r.vendorContactId);
  }

  async getVendorContact(id: string) {
    return (
      (
        await this.db
          .select()
          .from(vendorContact)
          .where(eq(vendorContact.vendorContactId, id))
          .limit(1)
      )[0] ?? null
    );
  }

  /* ── vendor_rm_mapping ──────────────────────────────────────────────── */

  async createVendorRmMapping(body: CreateVendorRmMapping, principal: AuthPrincipal) {
    return ensure(
      (
        await this.db
          .insert(vendorRmMapping)
          .values({
            vendorId: body.vendorId ?? null,
            materialId: body.materialId ?? null,
            isPreferred: body.isPreferred ?? null,
            leadTimeDays: body.leadTimeDays ?? null,
            minOrderQty: body.minOrderQty != null ? String(body.minOrderQty) : null,
            status: 'ACTIVE',
            createdBy: principal.userId,
            updatedBy: principal.userId,
          })
          .returning()
      )[0],
    );
  }

  /** List enriched with the vendor name + material code/name so the grid is readable
   * (raw materialId uuids are meaningless on screen). Raw join because material lives in
   * another cluster's schema; procurement is allowed to see material identity to source it. */
  async listVendorRmMappings(query: ListQuery): Promise<Page<Record<string, unknown>>> {
    const rows = (await this.db.execute(sql`
      select vrm.vendor_rm_mapping_id as "vendorRmMappingId",
             vrm.vendor_id as "vendorId", v.vendor_name as "vendorName",
             vrm.material_id as "materialId", m.material_code as "materialCode", m.material_name as "materialName",
             vrm.is_preferred as "isPreferred", vrm.lead_time_days as "leadTimeDays",
             vrm.min_order_qty as "minOrderQty", vrm.status as "status"
        from procurement.vendor_rm_mapping vrm
        left join procurement.vendor_details v on v.vendor_id = vrm.vendor_id
        left join masterdata.material m on m.material_id = vrm.material_id
       ${query.cursor ? sql`where vrm.vendor_rm_mapping_id < ${query.cursor}` : sql``}
       order by vrm.vendor_rm_mapping_id desc
       limit ${query.limit + 1}`)) as unknown as Array<Record<string, unknown>>;
    return paginate(Array.from(rows), query.limit, (r) => r.vendorRmMappingId as string);
  }

  async getVendorRmMapping(id: string) {
    return (
      (
        await this.db
          .select()
          .from(vendorRmMapping)
          .where(eq(vendorRmMapping.vendorRmMappingId, id))
          .limit(1)
      )[0] ?? null
    );
  }
}
