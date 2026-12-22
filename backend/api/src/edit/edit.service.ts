/**
 * EditService — the cross-cutting "correct a mistake / deactivate" capability the clusters lack
 * (they are append + status-advance only). A strict REGISTRY whitelists exactly which master
 * resources are editable, which COLUMNS may change, and which write-permission is required — so
 * this is a controlled correction path, not an arbitrary UPDATE. Nothing outside the whitelist
 * (pk, created_*, password_hash, foreign flow state) can be touched. Deactivate is just a PATCH
 * of status→INACTIVE (or is_active→false for users). Perm is checked against the caller's token.
 */
import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException, NotImplementedException } from '@nestjs/common';
import { casValid, PG_CLIENT, type AuthPrincipal } from '@core/backend-kernel';
import { FINISH_MATERIAL_SQL, isNoCas, MATERIAL_GAPS_SQL, NO_CAS, UNFINISHED, UNFINISH_MATERIAL_SQL } from '@ra/cluster-masterdata';
import type { Sql } from 'postgres';

interface ResourceCfg {
  schema: string;
  table: string;
  pk: string;
  perm: string;
  /** editable camelCase field → db snake_case column. */
  cols: Record<string, string>;
  /** columns to coerce to boolean. */
  bool?: string[];
  /**
   * G2/V4 §113: when set, refuses (409) unless the row's `column` currently equals one of
   * `allowed` — e.g. a purchase order's header fields may only be edited via this generic PATCH
   * while still DRAFT; beyond DRAFT, PoService.amendPurchaseOrder (a new revision) is the real
   * path, same as createPurchaseOrderItem's own DRAFT-only guard for line items.
   */
  statusGuard?: { column: string; allowed: string[] };
  /**
   * Set when this resource must not be edited through the generic PATCH at all (e.g. formula
   * versions, which change only through the Vault's lifecycle actions). The text is shown to the
   * user verbatim, so it is plain user copy. Checked before the permission check. (Lane F5 used
   * this for five tables that had no migration yet; they all have one now — 0014/0015 — and lane
   * platform-roles removed those entries, 2026-09-28.)
   */
  unavailable?: string;
}

const REGISTRY: Record<string, ResourceCfg> = {
  materials: {
    schema: 'masterdata', table: 'material', pk: 'material_id', perm: 'masterdata:material:write',
    cols: { materialName: 'material_name', description: 'description', uomId: 'uom_id', materialGroupId: 'material_group_id', materialTypeId: 'material_type_id', materialCategoryId: 'material_category_id', scientificName: 'scientific_name', density: 'density', casNumber: 'cas_number', shelfLifeDays: 'shelf_life_days', reorderLevel: 'reorder_level', minStock: 'min_stock', maxStock: 'max_stock', qcRequired: 'qc_required', status: 'status' },
    bool: ['qc_required'],
  },
  vendors: {
    schema: 'procurement', table: 'vendor_details', pk: 'vendor_id', perm: 'procurement:vendor_details:write',
    cols: { vendorName: 'vendor_name', paymentTerms: 'payment_terms', baseCurrencyId: 'base_currency_id', addressId: 'address_id', gstin: 'gstin', panNumber: 'pan_number', bankName: 'bank_name', bankAccountNumber: 'bank_account_number', bankIfsc: 'bank_ifsc', contactEmail: 'contact_email', contactPhone: 'contact_phone', status: 'status' },
  },
  customers: {
    schema: 'sales', table: 'customer_master', pk: 'customer_id', perm: 'sales:customer_master:write',
    cols: { customerName: 'customer_name', baseCurrencyId: 'base_currency_id', addressId: 'address_id', status: 'status' },
  },
  transporters: {
    schema: 'sales', table: 'transporter_master', pk: 'transporter_id', perm: 'sales:transporter_master:write',
    cols: { transporterName: 'transporter_name', status: 'status' },
  },
  // S3 security review item 1: `email` (and `alembic_subject`, never listed here at all) are
  // deliberately ABSENT from this generic editable-column map. Before this fix, any caller
  // holding `iam:user_master:write` (e.g. `admin`) could PATCH a privileged user's email
  // straight through this route, then present an ALEMBIC assertion for an identity THEY
  // control at that new address — `AuthService.loginWithAssertion` mapped by email alone, so
  // that was an unattributed, unaudited full account takeover. Changing a user's email (or,
  // now that it exists, their bound `alembic_subject`) goes through a dedicated, audited path
  // only — see `SecurityService.changeUserEmail`, which additionally refuses outright for a
  // Vault-authority role holder (formulator/vault_approver) rather than trying to build a full
  // two-person flow for a rare, high-stakes edit.
  users: {
    schema: 'iam', table: 'user_master', pk: 'user_id', perm: 'iam:user_master:write',
    cols: { userName: 'user_name', mobileNumber: 'mobile_number', isActive: 'is_active', status: 'status' },
    bool: ['is_active'],
  },
  documents: {
    schema: 'platform', table: 'document_registry', pk: 'document_registry_id', perm: 'platform:document_master:write',
    cols: { title: 'title', documentType: 'document_type', entityType: 'entity_type', entityId: 'entity_id', referenceNo: 'reference_no', sourceUrl: 'source_url', fileName: 'file_name', issueDate: 'issue_date', expiryDate: 'expiry_date', notes: 'notes', status: 'status' },
  },
  dispatches: {
    schema: 'sales', table: 'dispatch_master', pk: 'dispatch_id', perm: 'sales:dispatch_master:write',
    cols: { status: 'status', vehicleNumber: 'vehicle_number', transporterId: 'transporter_id', dispatchDate: 'dispatch_date' },
  },
  'dispatch-documents': {
    schema: 'sales', table: 'dispatch_document', pk: 'dispatch_document_id', perm: 'sales:dispatch_master:write',
    cols: { documentNumber: 'document_number', amount: 'amount', receivedBy: 'received_by', reference: 'reference', status: 'status' },
  },
  // RP-FAC2 (RP-INV-004 follow-up): 'status'/'reservedQty' were removed (audit registry
  // follow-up mirroring the oil-batch fix below). The generic editor let a caller PATCH a
  // reservation's status straight to RELEASED (or edit reserved_qty in place) with no guard —
  // bypassing StockService.releaseStockReservation's CAS + the over-reserve check entirely.
  // Release now moves ONLY through POST /v1/stock-reservations/:id/release.
  reservations: {
    schema: 'inventory', table: 'stock_reservation', pk: 'stock_reservation_id', perm: 'inventory:stock_reservation:write',
    cols: {},
  },
  // RP-FAC2 (RP-QC-002 follow-up): 'status' removed. CapaService now has a real guarded
  // OPEN→IN_PROGRESS→CLOSED→VERIFIED workflow (startCapa/closeCapa/verifyCapa) with a
  // closure-evidence requirement and closer/verifier segregation of duties — the generic editor
  // used to let a caller PATCH status straight to VERIFIED, skipping all of it. rootCause/
  // actionPlan/capaType stay editable here (investigation notes, not flow state).
  capas: {
    schema: 'quality', table: 'qc_capa', pk: 'qc_capa_id', perm: 'quality:qc_capa:write',
    cols: { capaType: 'capa_type', rootCause: 'root_cause', actionPlan: 'action_plan' },
  },
  // RP-FAC2 (§28 follow-up): 'status' removed. RequirementService already has a real guarded
  // DRAFT→SUBMITTED→APPROVED workflow (submitPurchaseRequest/approvePurchaseRequest) with
  // segregation of duties (creator can't approve their own PR) — the generic editor let a caller
  // PATCH status straight to APPROVED, skipping the approval row and the segregation check.
  'purchase-requests': {
    schema: 'procurement', table: 'purchase_request', pk: 'purchase_request_id', perm: 'procurement:purchase_request:write',
    cols: { priority: 'priority' },
  },
  // RP-FAC2 (§28 follow-up): 'status' removed. PoService already has a real guarded
  // DRAFT→APPROVED→ISSUED→ACKNOWLEDGED workflow with segregation of duties — the generic editor
  // let a caller PATCH status straight to ISSUED/ACKNOWLEDGED, skipping approval, the outbox
  // event, and the vendor-ack row entirely.
  'purchase-orders': {
    schema: 'procurement', table: 'purchase_order', pk: 'purchase_order_id', perm: 'procurement:purchase_order:write',
    cols: { orderDate: 'order_date' },
    // G2/V4 §113: editing header fields is refused (409) once the PO is beyond DRAFT — use
    // POST /v1/purchase-orders/:id/amend (a new revision) instead.
    statusGuard: { column: 'status', allowed: ['DRAFT'] },
  },
  // RP-FAC: 'status' was removed from cols (audit H-C6 / registry RP-PROD-004 follow-up). The
  // generic editor was a live server-side bypass of OIL_TRANSITIONS (BatchService.transitionOilBatch)
  // — an API caller could PATCH status directly and jump straight to RELEASED from FAILED, skipping
  // the guard, the event_history row, and the outbox event. Oil-batch status now moves ONLY through
  // POST /v1/oil-batches/:id/transition. No other column on this table is editable here either.
  'oil-batches': {
    schema: 'production', table: 'oil_batch_master', pk: 'oil_batch_id', perm: 'production:oil_batch_master:write',
    cols: {},
  },
  'production-plans': {
    schema: 'production', table: 'production_plan', pk: 'production_plan_id', perm: 'production:production_plan:write',
    cols: { planDate: 'plan_date', status: 'status' },
  },
  'product-skus': {
    schema: 'packaging', table: 'product_sku', pk: 'product_sku_id', perm: 'packaging:product_sku:write',
    cols: { skuCode: 'sku_code', packSize: 'pack_size', status: 'status' },
  },
  products: {
    schema: 'packaging', table: 'product_master', pk: 'product_id', perm: 'packaging:product_master:write',
    cols: { productName: 'product_name', productCode: 'product_code', status: 'status' },
  },
  'packaging-boms': {
    schema: 'packaging', table: 'packaging_bom_master', pk: 'packaging_bom_id', perm: 'packaging:packaging_bom_master:write',
    cols: { requiredQty: 'required_qty', status: 'status' },
  },
  'quotation-items': {
    schema: 'procurement', table: 'quotation_items', pk: 'quotation_item_id', perm: 'procurement:quotation_items:write',
    cols: { quotedQty: 'quoted_qty', quotedRate: 'quoted_rate', status: 'status' },
  },
  'stock-requirements': {
    schema: 'procurement', table: 'stock_requirement', pk: 'stock_requirement_id', perm: 'procurement:stock_requirement:write',
    cols: { requiredQty: 'required_qty', priority: 'priority', requiredByDate: 'required_by_date', status: 'status' },
  },
  grns: { schema: 'inventory', table: 'grn_master', pk: 'grn_id', perm: 'inventory:grn_master:write', cols: { status: 'status' } },
  'grn-items': { schema: 'inventory', table: 'grn_items', pk: 'grn_item_id', perm: 'inventory:grn_master:write', cols: { receivedQty: 'received_qty', acceptedQty: 'accepted_qty', rejectedQty: 'rejected_qty', damagedQty: 'damaged_qty', varianceType: 'variance_type', varianceReason: 'variance_reason', status: 'status' } },
  'grn-containers': { schema: 'inventory', table: 'grn_container', pk: 'grn_container_id', perm: 'inventory:grn_container:write', cols: { containerCode: 'container_code', containerQty: 'container_qty', status: 'status' } },
  'batch-container-mappings': { schema: 'inventory', table: 'batch_container_mappings', pk: 'batch_container_mapping_id', perm: 'inventory:batch_container_mappings:write', cols: { status: 'status' } },
  rfqs: { schema: 'procurement', table: 'rfq_master', pk: 'rfq_id', perm: 'procurement:rfq_master:write', cols: { status: 'status' } },
  quotations: { schema: 'procurement', table: 'quotations', pk: 'quotation_id', perm: 'procurement:quotation_items:write', cols: { status: 'status' } },
  'po-advance-payments': { schema: 'procurement', table: 'po_advance_payment', pk: 'po_advance_payment_id', perm: 'procurement:purchase_order:write', cols: { amount: 'amount', reference: 'reference', status: 'status' } },
  'vendor-dispatches': { schema: 'procurement', table: 'vendor_dispatch', pk: 'vendor_dispatch_id', perm: 'procurement:purchase_order:read', cols: { dispatchDate: 'dispatch_date', transporter: 'transporter', docketNumber: 'docket_number', vehicleNumber: 'vehicle_number', status: 'status' } },
  // Lane fread-rp: formula_version lives in the Vault database, not this box's, so this UPDATE
  // could only ever 500 here ("relation formula.formula_version does not exist"). A version's
  // status moves only through the Vault's lifecycle routes on the Vault box (finalize / submit /
  // approve / reject / lock, with their segregation-of-duties checks) — a generic status PATCH
  // would bypass all of them even where the table did exist.
  'formula-versions': {
    schema: 'formula', table: 'formula_version', pk: 'formula_version_id', perm: 'formula:formula_version:write', cols: { status: 'status' },
    unavailable: 'Formula versions are not editable here: they live in the Formula Vault, and a version\'s status changes only through the Vault console\'s lifecycle actions (finalize, submit for review, approve, reject, lock).',
  },
  'qc-parameters': { schema: 'quality', table: 'qc_parameter_master', pk: 'qc_parameter_id', perm: 'quality:qc_parameter_master:write', cols: { parameterCode: 'parameter_code', parameterName: 'parameter_name', status: 'status' } },
  'vendor-contacts': { schema: 'procurement', table: 'vendor_contact', pk: 'vendor_contact_id', perm: 'procurement:vendor_contact:write', cols: { contactName: 'contact_name', designation: 'designation', email: 'email', mobileNumber: 'mobile_number', contactType: 'contact_type', status: 'status' } },
  'vendor-negotiations': { schema: 'procurement', table: 'vendor_negotiation', pk: 'vendor_negotiation_id', perm: 'procurement:quotation_items:write', cols: { revisedRate: 'revised_rate', notes: 'notes', recommendation: 'recommendation', status: 'status' } },
  'vendor-rm-mappings': { schema: 'procurement', table: 'vendor_rm_mapping', pk: 'vendor_rm_mapping_id', perm: 'procurement:vendor_rm_mapping:write', cols: { isPreferred: 'is_preferred', leadTimeDays: 'lead_time_days', minOrderQty: 'min_order_qty', status: 'status' }, bool: ['is_preferred'] },
  contacts: { schema: 'platform', table: 'contact_master', pk: 'contact_id', perm: 'platform:contact_master:write', cols: { contactName: 'contact_name', email: 'email', mobileNumber: 'mobile_number', phone: 'phone', whatsapp: 'whatsapp', facebook: 'facebook', instagram: 'instagram', xHandle: 'x_handle', linkedin: 'linkedin', preferredLanguage: 'preferred_language', preferredContactMethod: 'preferred_contact_method', status: 'status' } },
  countries: { schema: 'platform', table: 'country_master', pk: 'country_id', perm: 'platform:country_master:write', cols: { countryName: 'country_name', currencyId: 'currency_id', timezone: 'timezone', status: 'status' } },
  locations: { schema: 'location', table: 'location_master', pk: 'location_id', perm: 'location:location_master:write', cols: { locationCode: 'location_code', locationName: 'location_name', locationTypeId: 'location_type_id', parentLocationId: 'parent_location_id', businessUnitId: 'business_unit_id', status: 'status' } },
  'location-types': { schema: 'location', table: 'location_type_master', pk: 'location_type_id', perm: 'location:location_type_master:write', cols: { typeCode: 'type_code', typeName: 'type_name', status: 'status' } },
  uoms: { schema: 'platform', table: 'uom_master', pk: 'uom_id', perm: 'platform:uom_master:write', cols: { uomCode: 'uom_code', uomName: 'uom_name', status: 'status' } },
  'business-units': { schema: 'iam', table: 'business_unit_master', pk: 'business_unit_id', perm: 'iam:business_unit_master:write', cols: { businessUnitName: 'business_unit_name', status: 'status' } },
  'material-types': { schema: 'masterdata', table: 'material_type_master', pk: 'material_type_id', perm: 'masterdata:material_type_master:write', cols: { typeName: 'type_name', status: 'status' } },
  'material-categories': { schema: 'masterdata', table: 'material_category_master', pk: 'material_category_id', perm: 'masterdata:material_category_master:write', cols: { categoryName: 'category_name', status: 'status' } },
  'material-subcategories': { schema: 'masterdata', table: 'material_subcategory_master', pk: 'material_subcategory_id', perm: 'masterdata:material_subcategory_master:write', cols: { subCategoryCode: 'sub_category_code', subCategoryName: 'sub_category_name', status: 'status' } },
  'material-groups': { schema: 'masterdata', table: 'material_group', pk: 'material_group_id', perm: 'masterdata:material_group:write', cols: { groupCode: 'group_code', groupName: 'group_name', status: 'status' } },
  'material-qc-specifications': { schema: 'masterdata', table: 'material_qc_specifications', pk: 'material_qc_specification_id', perm: 'masterdata:material_qc_specifications:write', cols: { minValue: 'min_value', maxValue: 'max_value', targetValue: 'target_value', status: 'status' } },
  'material-storage-rules': { schema: 'masterdata', table: 'material_storage_rules', pk: 'material_storage_rule_id', perm: 'masterdata:material_storage_rules:write', cols: { minTemperature: 'min_temperature', maxTemperature: 'max_temperature', storageCondition: 'storage_condition', status: 'status' } },
  'rm-aliases': { schema: 'masterdata', table: 'rm_alias', pk: 'rm_alias_id', perm: 'masterdata:rm_alias:write', cols: { aliasName: 'alias_name', aliasType: 'alias_type', status: 'status' } },
  warehouses: { schema: 'location', table: 'warehouse_master', pk: 'warehouse_id', perm: 'location:warehouse_master:write', cols: { warehouseName: 'warehouse_name', status: 'status' } },
  floors: { schema: 'location', table: 'floor_master', pk: 'floor_id', perm: 'location:floor_master:write', cols: { floorName: 'floor_name', status: 'status' } },
  zones: { schema: 'location', table: 'zone_master', pk: 'zone_id', perm: 'location:zone_master:write', cols: { zoneName: 'zone_name', status: 'status' } },
  racks: { schema: 'location', table: 'rack_master', pk: 'rack_id', perm: 'location:rack_master:write', cols: { rackName: 'rack_name', status: 'status' } },
  shelves: { schema: 'location', table: 'shelf_master', pk: 'shelf_id', perm: 'location:shelf_master:write', cols: { shelfName: 'shelf_name', status: 'status' } },
  bins: { schema: 'location', table: 'bin_master', pk: 'bin_id', perm: 'location:bin_master:write', cols: { binName: 'bin_name', status: 'status' } },
};

@Injectable()
export class EditService {
  constructor(@Inject(PG_CLIENT) private readonly sql: Sql) {}

  async update(resource: string, id: string, body: Record<string, unknown>, principal: AuthPrincipal) {
    const cfg = REGISTRY[resource];
    if (!cfg) throw new NotFoundException(`Unknown editable resource "${resource}"`);
    if (cfg.unavailable) throw new NotImplementedException(cfg.unavailable);
    if (!(principal.permissions || []).includes(cfg.perm)) {
      throw new ForbiddenException(`Missing permission ${cfg.perm}`);
    }
    const patch: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(body || {})) {
      const col = cfg.cols[k];
      if (!col) continue; // silently ignore non-editable / unknown fields
      patch[col] = cfg.bool?.includes(col) ? v === true || v === 'true' || v === 1 : v;
    }
    if (!Object.keys(patch).length) throw new BadRequestException('No editable fields supplied');
    patch.updated_by = principal.userId;
    if (resource === 'materials') return this.updateMaterial(id, patch);

    if (cfg.statusGuard) {
      // L2: the status check and the write are ONE statement (UPDATE ... WHERE status IN allowed
      // ... RETURNING) — a separate SELECT-then-UPDATE let a concurrent status change (e.g. an
      // approval) slip in between and the header edit land on a no-longer-DRAFT row.
      const col = cfg.statusGuard.column;
      const allowed = cfg.statusGuard.allowed.map((a) => a.toUpperCase());
      const rows = (await this.sql`
        update ${this.sql.unsafe(`${cfg.schema}.${cfg.table}`)}
           set ${this.sql(patch)}, updated_dt = now()
         where ${this.sql.unsafe(cfg.pk)} = ${id}
           and upper(coalesce(${this.sql.unsafe(col)}::text, '')) = any(${allowed}::text[])
         returning *`) as Array<Record<string, unknown>>;
      if (rows.length) return rows[0];
      const cur = (await this.sql`
        select ${this.sql.unsafe(col)} as v from ${this.sql.unsafe(`${cfg.schema}.${cfg.table}`)}
         where ${this.sql.unsafe(cfg.pk)} = ${id} limit 1`) as Array<{ v: string | null }>;
      if (!cur.length) throw new NotFoundException(`${resource} ${id} not found`);
      const v = String(cur[0]!.v ?? '').toUpperCase();
      throw new ConflictException(
        `${resource} ${id} cannot be edited directly while its ${col} is ${v || '(none)'} — only ${allowed.join('/')} may be edited this way.`,
      );
    }

    const rows = (await this.sql`
      update ${this.sql.unsafe(`${cfg.schema}.${cfg.table}`)}
         set ${this.sql(patch)}, updated_dt = now()
       where ${this.sql.unsafe(cfg.pk)} = ${id}
       returning *`) as Array<Record<string, unknown>>;
    if (!rows.length) throw new NotFoundException(`${resource} ${id} not found`);
    return rows[0];
  }

  /**
   * MAP-RP-4: a material short of a fact a batch needs (material-gaps.ts) is UNFINISHED. Entering the
   * last one finishes it; taking one away, or activating it without them, leaves it unfinished. A
   * material that was in use without them before the rule existed stays in use when something else on
   * it is edited. Empty text for a number or a list is "none", not a value that cannot be read.
   */
  private async updateMaterial(id: string, patch: Record<string, unknown>): Promise<Record<string, unknown>> {
    for (const [col, v] of Object.entries(patch)) if (v === '' && col !== 'material_name') patch[col] = null;
    if (typeof patch.cas_number === 'string') patch.cas_number = isNoCas(patch.cas_number) ? NO_CAS : patch.cas_number.trim();
    if (!patch.status || patch.status === UNFINISHED) delete patch.status; // worked out, never typed; a form with no choice made sends nothing
    return this.sql.begin(async (tx) => {
      const [was] = await tx.unsafe<{ status: string | null; cas: string | null; missing: string[] }[]>(`select m.status, m.cas_number as cas, ${MATERIAL_GAPS_SQL} as missing from masterdata.material m where m.material_id = $1 for update of m`, [id]);
      if (!was) throw new NotFoundException(`materials ${id} not found`);
      const cas = patch.cas_number;
      if (typeof cas === 'string' && cas !== NO_CAS && cas !== was.cas && !casValid(cas)) {
        throw new BadRequestException(`${cas} is not a CAS number (its check digit does not match). Write NONE when the material has none.`);
      }
      await tx`update masterdata.material set ${tx(patch)}, updated_dt = now() where material_id = ${id}`;
      const judged = was.status !== 'ACTIVE' || was.missing.length === 0;
      if (judged) await tx.unsafe(`${UNFINISH_MATERIAL_SQL}$1::uuid`, [id]);
      await tx.unsafe(`${FINISH_MATERIAL_SQL}$1::uuid`, [id]);
      const [row] = await tx.unsafe<Record<string, unknown>[]>(`select m.*, ${MATERIAL_GAPS_SQL} as missing from masterdata.material m where m.material_id = $1`, [id]);
      return { ...row!, missing: row!.status === UNFINISHED ? row!.missing : [] };
    });
  }
}
