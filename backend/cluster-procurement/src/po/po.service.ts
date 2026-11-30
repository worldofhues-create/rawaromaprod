/**
 * PoService — CRUD over the PO tables (PURCHASE_ORDER, PURCHASE_ORDER_ITEMS,
 * PO_APPROVAL_ORDER, VENDOR_PO_ACK) PLUS the PO document flow.
 *
 * A purchase_order is a transactional document carrying a `status` lifecycle on the dict
 * `status` column: DRAFT → APPROVED → ISSUED → ACKNOWLEDGED. createPurchaseOrder builds the
 * header from a quotation + its lines and computes total_amount = Σ(amount) in one
 * transaction. approve/issue/acknowledge each run in a transaction and write the dict
 * approval/ack rows; issue also records a `procurement.po.issued` outbox event so downstream
 * inventory/GRN can cold-read the PO. numeric → String(n); dates → ISO date strings.
 */
import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { and, desc, eq, lt, sql } from 'drizzle-orm';
import type { AuthPrincipal } from '@core/backend-kernel';
import { recordOutbox, emitPurchaseOrderFact, emitPurchaseOrderCancelled, emitPurchaseOrderDeliveryDateChanged } from '@core/backend-kernel';
import { uuidv7 } from '@core/data-kernel';
import {
  PROCUREMENT_DB,
  procurementSchema,
  type ProcurementDb,
} from '../cluster-procurement.tokens.js';
import { poIssued, poAmended, poCancelled, poDeliveryDateChanged } from '../cluster-procurement.events.js';
import type { Page, ListQuery } from '../cluster-procurement.dtos.js';
import type {
  AcknowledgePurchaseOrder,
  AmendPurchaseOrder,
  ApprovePurchaseOrder,
  CancelPurchaseOrder,
  CreatePoApprovalOrder,
  CreatePurchaseOrder,
  CreatePurchaseOrderItem,
  CreateVendorPoAck,
  PurchaseOrderItemInput,
  ChangeDeliveryDate,
} from '../cluster-procurement.dtos.js';
import { ensure, paginate } from '../_helpers.js';

const {
  purchaseOrder,
  purchaseOrderItems,
  poApprovalOrder,
  vendorPoAck,
  outbox,
  quotations,
  quotationItems,
  rfqVendorMappings,
} = procurementSchema;

/** The drizzle transaction handle for this cluster's schema (used by the in-tx helpers). */
type Tx = Parameters<Parameters<ProcurementDb['transaction']>[0]>[0];

// §87 (AUTONOMOUS DECISION DEFAULTS — lane F8/rp-policy): a PO at/above the organisation's
// CONFIGURED threshold needs a SECOND, distinct approval before it is truly APPROVED — a single
// approver's sign-off only moves it to PENDING_L2_APPROVAL. Below the threshold, one approval is
// enough (unchanged behaviour). The threshold is read per-organisation from
// iam.approval_matrix (policy_type = 'PO_APPROVAL_THRESHOLD'), resolving the organisation via
// the PO creator's iam.user_master row. Replaces the previously hardcoded ₹5,00,000
// PO_APPROVAL_THRESHOLD_AMOUNT (RP-FAC2/§28), which the owner explicitly said not to keep as a
// silent business-policy default (§87 "Purchase-order approvals").
//
// When NO threshold is configured for the organisation (no iam.approval_matrix row, or the
// organisation can't be resolved), the CURRENT authorized approval path applies: a single,
// non-creator approval is sufficient — exactly the behaviour that existed before the RP-FAC2
// second-level-approval feature was added for ALL purchase orders regardless of amount. This is
// never a silent auto-approve: an authorized approver distinct from the creator is still always
// required (see the segregation-of-duties check below); the missing default only means the EXTRA
// second-approver requirement is not layered on top.
const PO_APPROVAL_POLICY_TYPE = 'PO_APPROVAL_THRESHOLD';

@Injectable()
export class PoService {
  constructor(@Inject(PROCUREMENT_DB) private readonly db: ProcurementDb) {}

  /** Line amount = explicit amount, else qty × rate; never NaN (PROC-19: raw Number(it.amount)
   *  is NaN when the form only sends qty + rate, corrupting total_amount on a UI-created PO).
   *  Shared by createPurchaseOrder and amendPurchaseOrder (same total-computation rule). */
  private lineAmount(it: PurchaseOrderItemInput): number {
    const amt = it.amount != null ? Number(it.amount) : Number(it.orderedQty ?? 0) * Number(it.rate ?? 0);
    return Number.isFinite(amt) ? amt : 0;
  }

  /* ── purchase_order — create from a quotation, total = Σ(amount) ─────── */

  /**
   * POST /v1/purchase-orders. When `quotationId` is supplied, this now enforces the formal
   * "select winning quotation" step that used to be missing from the RFQ → PO flow (RP-PROC-006):
   *   - the quotation must exist
   *   - if `vendorId` is also supplied, it must match the quotation's own vendor (vendor
   *     mismatch is refused — a PO cannot be raised in vendor A's name off vendor B's quote)
   *   - the quotation's vendor must actually be a mapped/invited vendor on the quotation's RFQ
   *     ("vendorId actually submitted quotationId for that RFQ")
   *   - the quotation must hold status 'SELECTED' (awarded via POST /v1/quotations/:id/select) —
   *     an unselected quotation, or a losing one from an RFQ that already awarded a DIFFERENT
   *     quotation (double award), is refused
   * On success the PO's vendorId, lines, quantities and prices are BOUND from the quotation's own
   * quotation_items — client-supplied `items`/`vendorId` are ignored for a quotation-backed PO, so
   * a caller cannot raise a PO at different prices/lines than what actually won the RFQ.
   * With no `quotationId` (e.g. an emergency/direct purchase with no RFQ), behaviour is unchanged:
   * items + vendorId come straight from the body.
   */
  async createPurchaseOrder(body: CreatePurchaseOrder, principal: AuthPrincipal) {
    return this.db.transaction(async (tx) => {
      let items: PurchaseOrderItemInput[] = body.items;
      let vendorId = body.vendorId ?? null;

      if (body.quotationId) {
        const quotationId = body.quotationId;
        // Security review R1 #2: lock the quotation row FIRST. Without this, two concurrent
        // createPurchaseOrder calls off the SAME already-SELECTED quotation could both pass every
        // check below before either had inserted its purchase_order row — two POs backed by one
        // quotation. The lock serializes the second call behind the first; combined with the
        // existing-PO check further down (run under this same lock), the second call always sees
        // the first's already-committed purchase_order row and is refused.
        const quotation = (
          await tx.select().from(quotations).where(eq(quotations.quotationId, quotationId)).for('update').limit(1)
        )[0];
        if (!quotation) throw new NotFoundException(`quotation not found: ${quotationId}`);

        if (body.vendorId && quotation.vendorId && body.vendorId !== quotation.vendorId) {
          throw new ForbiddenException(
            `Vendor mismatch: quotation ${quotationId} was submitted by vendor ${quotation.vendorId}, not ${body.vendorId} — a purchase order cannot be raised against another vendor's quotation.`,
          );
        }
        vendorId = quotation.vendorId ?? vendorId;

        if (quotation.rfqId && quotation.vendorId) {
          const mapped = (
            await tx
              .select()
              .from(rfqVendorMappings)
              .where(
                and(
                  eq(rfqVendorMappings.rfqId, quotation.rfqId),
                  eq(rfqVendorMappings.vendorId, quotation.vendorId),
                ),
              )
              .limit(1)
          )[0];
          if (!mapped) {
            throw new ForbiddenException(
              `Vendor ${quotation.vendorId} was never invited/mapped to RFQ ${quotation.rfqId} — its quotation cannot back a purchase order.`,
            );
          }
        }

        const status = String(quotation.status ?? '').toUpperCase();
        if (status !== 'SELECTED') {
          throw new ConflictException(
            `Quotation ${quotationId} has not been selected as the RFQ's winning quotation (status: ${quotation.status ?? '(none)'}). Award it first via POST /v1/quotations/${quotationId}/select.`,
          );
        }

        // One PO per quotation. Run under the row lock taken above so a second concurrent call
        // off the same quotation always sees the first's already-committed purchase_order row.
        const existingPo = (
          await tx
            .select({ purchaseOrderId: purchaseOrder.purchaseOrderId })
            .from(purchaseOrder)
            .where(eq(purchaseOrder.quotationId, quotationId))
            .limit(1)
        )[0];
        if (existingPo) {
          throw new ConflictException(
            `Quotation ${quotationId} already backs purchase order ${existingPo.purchaseOrderId}; a quotation can back only one purchase order.`,
          );
        }

        const qItems = await tx
          .select()
          .from(quotationItems)
          .where(eq(quotationItems.quotationId, quotationId));
        if (qItems.length === 0) {
          throw new ConflictException(`Quotation ${quotationId} has no line items to bind to a purchase order.`);
        }
        items = qItems.map((qi) => ({
          materialId: qi.materialId,
          orderedQty: qi.quotedQty,
          uomId: qi.uomId,
          rate: qi.quotedRate,
          amount:
            qi.quotedQty != null && qi.quotedRate != null
              ? Number(qi.quotedQty) * Number(qi.quotedRate)
              : null,
        }));
      }

      const total = items.reduce((sum, it) => sum + this.lineAmount(it), 0);

      const poId = uuidv7();
      const po = ensure(
        (
          await tx
            .insert(purchaseOrder)
            .values({
              purchaseOrderId: poId,
              poNumber: (body.poNumber && String(body.poNumber).trim()) || ('PO-' + new Date().toISOString().slice(0, 7).replace('-', '') + '-' + String(Date.now()).slice(-9)),
              vendorId: vendorId ?? null,
              quotationId: body.quotationId ?? null,
              purchaseRequestId: body.purchaseRequestId ?? null,
              orderDate: body.orderDate ?? null,
              deliveryLocationId: body.deliveryLocationId ?? null,
              currencyId: body.currencyId ?? null,
              totalAmount: String(total),
              status: 'DRAFT',
              createdBy: principal.userId,
              updatedBy: principal.userId,
            })
            .returning()
        )[0],
      );

      const insertedItems: (typeof purchaseOrderItems.$inferSelect)[] = [];
      for (const it of items) {
        const row = ensure(
          (
            await tx
              .insert(purchaseOrderItems)
              .values({
                purchaseOrderItemId: uuidv7(),
                purchaseOrderId: poId,
                materialId: it.materialId ?? null,
                orderedQty: it.orderedQty != null ? String(it.orderedQty) : null,
                uomId: it.uomId ?? null,
                rate: it.rate != null ? String(it.rate) : null,
                amount: String(this.lineAmount(it)),
                status: 'ACTIVE',
                createdBy: principal.userId,
                updatedBy: principal.userId,
              })
              .returning()
          )[0],
        );
        insertedItems.push(row);
      }

      return { purchaseOrder: po, items: insertedItems };
    });
  }

  async listPurchaseOrders(query: ListQuery): Promise<Page<Record<string, unknown>>> {
    // Enriched with vendor code/name (PROC-22 — no more raw uuid) + the original PO number when
    // this is a replacement (FAIL-04 display). Vendor identity is not the formula, so it's safe.
    const rows = (await this.db.execute(sql`
      select po.purchase_order_id as "purchaseOrderId", po.po_number as "poNumber",
             po.vendor_id as "vendorId", v.vendor_code as "vendorCode", v.vendor_name as "vendorName",
             po.quotation_id as "quotationId", po.purchase_request_id as "purchaseRequestId",
             po.order_date as "orderDate", po.total_amount as "totalAmount",
             po.replacement_of_po_id as "replacementOfPoId", op.po_number as "replacementOfPo",
             po.created_by as "createdBy", po.status as "status"
        from procurement.purchase_order po
        left join procurement.vendor_details v on v.vendor_id = po.vendor_id
        left join procurement.purchase_order op on op.purchase_order_id = po.replacement_of_po_id
       ${query.cursor ? sql`where po.purchase_order_id < ${query.cursor}` : sql``}
       order by po.purchase_order_id desc
       limit ${query.limit + 1}`)) as unknown as Array<Record<string, unknown>>;
    return paginate(Array.from(rows), query.limit, (r) => r.purchaseOrderId as string);
  }

  async getPurchaseOrder(id: string) {
    return (
      (
        await this.db
          .select()
          .from(purchaseOrder)
          .where(eq(purchaseOrder.purchaseOrderId, id))
          .limit(1)
      )[0] ?? null
    );
  }

  /* ── purchase_order_items ───────────────────────────────────────────── */

  /**
   * G2/V4 §113: adding a line to a PO that has moved beyond DRAFT is refused (409) — the
   * document has already been approved/issued/acknowledged against its current lines; changing
   * it now needs a new revision (POST /v1/purchase-orders/:id/amend), not a silent extra line.
   */
  async createPurchaseOrderItem(body: CreatePurchaseOrderItem, principal: AuthPrincipal) {
    if (body.purchaseOrderId) {
      const parent = (
        await this.db
          .select({ status: purchaseOrder.status })
          .from(purchaseOrder)
          .where(eq(purchaseOrder.purchaseOrderId, body.purchaseOrderId))
          .limit(1)
      )[0];
      if (!parent) throw new NotFoundException(`purchase_order not found: ${body.purchaseOrderId}`);
      const status = String(parent.status ?? '').toUpperCase();
      if (status !== 'DRAFT') {
        throw new ConflictException(
          `Purchase order ${body.purchaseOrderId} is ${status || '(none)'} — only a DRAFT purchase order can have items added. Amend it instead (POST /v1/purchase-orders/${body.purchaseOrderId}/amend) to change a non-DRAFT order.`,
        );
      }
    }
    return ensure(
      (
        await this.db
          .insert(purchaseOrderItems)
          .values({
            purchaseOrderId: body.purchaseOrderId ?? null,
            materialId: body.materialId ?? null,
            orderedQty: body.orderedQty != null ? String(body.orderedQty) : null,
            uomId: body.uomId ?? null,
            rate: body.rate != null ? String(body.rate) : null,
            amount: body.amount != null ? String(body.amount) : null,
            status: 'ACTIVE',
            createdBy: principal.userId,
            updatedBy: principal.userId,
          })
          .returning()
      )[0],
    );
  }

  async listPurchaseOrderItems(query: ListQuery): Promise<Page<Record<string, unknown>>> {
    // Enriched with PO number + material + ordered qty, and a composite `label` so the GRN
    // quantity-verification form can pick the exact PO line being received. Readers (Owner/
    // Procurement/Receiving) hold material reveal.
    const rows = (await this.db.execute(sql`
      select poi.purchase_order_item_id as "purchaseOrderItemId", poi.purchase_order_id as "purchaseOrderId",
             po.po_number as "poNumber", poi.material_id as "materialId", m.material_name as "materialName",
             poi.ordered_qty as "orderedQty", poi.rate as "rate", poi.uom_id as "uomId", poi.status as "status",
             coalesce(po.po_number, '') || ' · ' || coalesce(m.material_name, m.material_code, '?') || ' · ord ' || coalesce(poi.ordered_qty::text, '0') as "label"
        from procurement.purchase_order_items poi
        left join procurement.purchase_order po on po.purchase_order_id = poi.purchase_order_id
        left join masterdata.material m on m.material_id = poi.material_id
       ${query.cursor ? sql`where poi.purchase_order_item_id < ${query.cursor}` : sql``}
       order by poi.purchase_order_item_id desc
       limit ${query.limit + 1}`)) as unknown as Array<Record<string, unknown>>;
    return paginate(Array.from(rows), query.limit, (r) => r.purchaseOrderItemId as string);
  }

  async getPurchaseOrderItem(id: string) {
    return (
      (
        await this.db
          .select()
          .from(purchaseOrderItems)
          .where(eq(purchaseOrderItems.purchaseOrderItemId, id))
          .limit(1)
      )[0] ?? null
    );
  }

  /* ── po_approval_order ──────────────────────────────────────────────── */

  async createPoApprovalOrder(body: CreatePoApprovalOrder, principal: AuthPrincipal) {
    return ensure(
      (
        await this.db
          .insert(poApprovalOrder)
          .values({
            purchaseOrderId: body.purchaseOrderId ?? null,
            approverUserId: body.approverUserId ?? null,
            approvalLevel: body.approvalLevel ?? null,
            approvalStatus: body.approvalStatus ?? 'PENDING',
            remarks: body.remarks ?? null,
            status: 'ACTIVE',
            createdBy: principal.userId,
            updatedBy: principal.userId,
          })
          .returning()
      )[0],
    );
  }

  async listPoApprovalOrders(
    query: ListQuery,
  ): Promise<Page<typeof poApprovalOrder.$inferSelect>> {
    const rows = await this.db
      .select()
      .from(poApprovalOrder)
      .where(
        query.cursor ? lt(poApprovalOrder.poApprovalOrderId, query.cursor) : undefined,
      )
      .orderBy(desc(poApprovalOrder.poApprovalOrderId))
      .limit(query.limit + 1);
    return paginate(rows, query.limit, (r) => r.poApprovalOrderId);
  }

  async getPoApprovalOrder(id: string) {
    return (
      (
        await this.db
          .select()
          .from(poApprovalOrder)
          .where(eq(poApprovalOrder.poApprovalOrderId, id))
          .limit(1)
      )[0] ?? null
    );
  }

  /* ── vendor_po_ack ──────────────────────────────────────────────────── */

  async createVendorPoAck(body: CreateVendorPoAck, principal: AuthPrincipal) {
    return ensure(
      (
        await this.db
          .insert(vendorPoAck)
          .values({
            purchaseOrderId: body.purchaseOrderId ?? null,
            vendorId: body.vendorId ?? null,
            acknowledgedDt: new Date(),
            acceptedDeliveryDate: body.acceptedDeliveryDate ?? null,
            remarks: body.remarks ?? null,
            status: 'ACTIVE',
            createdBy: principal.userId,
            updatedBy: principal.userId,
          })
          .returning()
      )[0],
    );
  }

  async listVendorPoAcks(
    query: ListQuery,
  ): Promise<Page<typeof vendorPoAck.$inferSelect>> {
    const rows = await this.db
      .select()
      .from(vendorPoAck)
      .where(query.cursor ? lt(vendorPoAck.vendorPoAckId, query.cursor) : undefined)
      .orderBy(desc(vendorPoAck.vendorPoAckId))
      .limit(query.limit + 1);
    return paginate(rows, query.limit, (r) => r.vendorPoAckId);
  }

  async getVendorPoAck(id: string) {
    return (
      (
        await this.db
          .select()
          .from(vendorPoAck)
          .where(eq(vendorPoAck.vendorPoAckId, id))
          .limit(1)
      )[0] ?? null
    );
  }

  /* ── FLOW: PO approve → APPROVED (+ approval-threshold second level) ─── */

  /**
   * Resolve the CONFIGURED PO-approval second-level threshold for the organisation that owns
   * `po` (via the PO creator's iam.user_master.organization_id → iam.approval_matrix, policy_type
   * = PO_APPROVAL_THRESHOLD). Cross-schema read via raw SQL over the same procurement-cluster
   * client/transaction — the established pattern for the few legitimate cross-cluster joins in
   * this service (e.g. listPurchaseOrderItems' `left join masterdata.material` above); the
   * underlying Postgres connection is shared, only the drizzle TYPING is cluster-scoped.
   * Returns null when unconfigured (no organisation resolvable, or no matching policy row) —
   * callers must treat null as "no second-level requirement", never as zero/infinity.
   */
  private async poApprovalThreshold(
    tx: Tx,
    createdBy: string | null,
  ): Promise<number | null> {
    if (!createdBy) return null;
    let organizationId: string | null = null;
    try {
      const orgRows = (await tx.execute(sql`
        select u.organization_id as "organizationId"
          from iam.user_master u
         where u.user_id = ${createdBy}::uuid
         limit 1`)) as unknown as Array<{ organizationId: string | null }>;
      organizationId = orgRows[0]?.organizationId ?? null;
    } catch {
      // createdBy wasn't a valid uuid, or the user row doesn't exist — treat as unresolvable,
      // never as a reason to throw (approval must never hard-fail just because the threshold
      // lookup couldn't resolve an organisation).
      return null;
    }
    if (!organizationId) return null;

    const policyRows = (await tx.execute(sql`
      select threshold_amount as "thresholdAmount"
        from iam.approval_matrix
       where organization_id = ${organizationId}
         and policy_type = ${PO_APPROVAL_POLICY_TYPE}
         and coalesce(is_enabled, true) = true
       limit 1`)) as unknown as Array<{ thresholdAmount: string | null }>;
    const threshold = policyRows[0]?.thresholdAmount;
    return threshold != null ? Number(threshold) : null;
  }

  /**
   * POST /v1/purchase-orders/:id/approve. Below the organisation's CONFIGURED second-level
   * threshold (or when none is configured), one approval is enough: DRAFT/PENDING → APPROVED. At
   * or above a configured threshold, the FIRST approval only reaches PENDING_L2_APPROVAL; a
   * SECOND approval — by someone other than the creator AND other than the first approver — is
   * required to actually reach APPROVED. Both the PO row update and the status pre-check run as a
   * compare-and-swap (`WHERE status = :current`) so two concurrent approve calls can't both
   * register.
   */
  async approvePurchaseOrder(
    id: string,
    body: ApprovePurchaseOrder,
    principal: AuthPrincipal,
  ) {
    return this.db.transaction(async (tx) => {
      const po = (
        await tx
          .select()
          .from(purchaseOrder)
          .where(eq(purchaseOrder.purchaseOrderId, id))
          .limit(1)
      )[0];
      if (!po) throw new Error(`purchase_order not found: ${id}`);

      const current = String(po.status ?? '').toUpperCase();
      // State-machine guard (audit G/#3): only a DRAFT/PENDING/PENDING_L2_APPROVAL PO can be
      // approved — a direct API call must not re-approve or approve out of order.
      if (!['DRAFT', 'PENDING', 'PENDING_APPROVAL', 'PENDING_L2_APPROVAL'].includes(current)) {
        throw new ConflictException(`Purchase order cannot be approved from status ${current || '(none)'} (must be DRAFT/PENDING/PENDING_L2_APPROVAL).`);
      }

      // Segregation of duties (owner's approval matrix + system rule): the user who CREATED a PO
      // cannot approve it — even if they temporarily hold the approver role. The document stays
      // pending, rerouted to the next eligible approver (any other holder of the approve perm).
      if (po.createdBy && po.createdBy === principal.userId) {
        throw new ForbiddenException(
          'Segregation of duties: you created this purchase order, so you cannot approve it. It remains pending for another authorized approver (Procurement Head).',
        );
      }

      const configuredThreshold = await this.poApprovalThreshold(tx, po.createdBy ?? null);
      const overThreshold =
        configuredThreshold != null && Number(po.totalAmount ?? 0) >= configuredThreshold;
      const needsSecondLevel = overThreshold && current !== 'PENDING_L2_APPROVAL';

      if (current === 'PENDING_L2_APPROVAL') {
        // Second-level approver must differ from whoever registered the first approval.
        const firstApprover = (
          await tx
            .select({ approverUserId: poApprovalOrder.approverUserId })
            .from(poApprovalOrder)
            .where(eq(poApprovalOrder.purchaseOrderId, id))
            .orderBy(desc(poApprovalOrder.poApprovalOrderId))
            .limit(1)
        )[0];
        if (firstApprover?.approverUserId && firstApprover.approverUserId === principal.userId) {
          throw new ForbiddenException(
            'Segregation of duties: a purchase order over the approval threshold needs a SECOND, different approver — you already gave the first approval.',
          );
        }
      }

      const now = new Date();
      const targetStatus = needsSecondLevel ? 'PENDING_L2_APPROVAL' : 'APPROVED';

      const approval = ensure(
        (
          await tx
            .insert(poApprovalOrder)
            .values({
              poApprovalOrderId: uuidv7(),
              purchaseOrderId: id,
              // Security review R1 #1: approver identity is ALWAYS the authenticated principal,
              // never client-suppliable — approvePurchaseOrder no longer accepts approverUserId.
              approverUserId: principal.userId,
              approvalLevel: needsSecondLevel ? 1 : current === 'PENDING_L2_APPROVAL' ? 2 : 1,
              approvalStatus: 'APPROVED',
              approvedDt: now,
              remarks: body.remarks ?? null,
              status: 'ACTIVE',
              createdBy: principal.userId,
              updatedBy: principal.userId,
            })
            .returning()
        )[0],
      );

      const updated = ensure(
        (
          await tx
            .update(purchaseOrder)
            .set({ status: targetStatus, updatedBy: principal.userId })
            .where(and(eq(purchaseOrder.purchaseOrderId, id), eq(purchaseOrder.status, current)))
            .returning()
        )[0],
      );
      if (!updated) {
        throw new ConflictException(`Purchase order ${id} was moved off ${current} by a concurrent request; refusing this stale approval.`);
      }

      return { purchaseOrder: updated, approval, requiresSecondLevelApproval: needsSecondLevel };
    });
  }

  /**
   * Test_Cases E077 / E078: WHO may approve this PO next, worked out rather than left to whoever
   * opens the screen first. The next approval is level 2 when the PO sits in PENDING_L2_APPROVAL,
   * else level 1 (and `requiresSecondLevel` says whether a second will follow, from the same
   * configured threshold approvePurchaseOrder enforces). An eligible approver is an ACTIVE user
   * holding the approve permission (`procurement:purchase_order:write`, the route's own), who is
   * neither the PO's creator nor, at level 2, its first approver: the same independence the
   * approval itself enforces, so nobody is pointed at a person who would be refused. A suspended or
   * inactive user is unavailable and is not listed. When nobody is eligible, the approval goes up
   * the hierarchy (`escalateTo`): the owner role, the same target the stuck-PO escalation mails.
   * Read only: it assigns nobody silently and approves nothing.
   */
  async approvalRoute(id: string) {
    return this.db.transaction(async (tx) => {
      const po = (await tx.select().from(purchaseOrder).where(eq(purchaseOrder.purchaseOrderId, id)).limit(1))[0];
      if (!po) throw new NotFoundException(`purchase_order not found: ${id}`);
      const current = String(po.status ?? '').toUpperCase();
      if (!['DRAFT', 'PENDING', 'PENDING_APPROVAL', 'PENDING_L2_APPROVAL'].includes(current)) {
        const none: Array<{ userId: string; userName: string | null }> = [];
        return { purchaseOrderId: id, status: current, awaitingApproval: false, level: null, requiresSecondLevel: false, excluded: [] as Array<{ userId: string; why: string }>, eligible: none, escalateTo: none };
      }
      const level = current === 'PENDING_L2_APPROVAL' ? 2 : 1;
      const threshold = await this.poApprovalThreshold(tx, po.createdBy ?? null);
      const requiresSecondLevel = level === 1 && threshold != null && Number(po.totalAmount ?? 0) >= threshold;
      const excluded: Array<{ userId: string; why: string }> = [];
      if (po.createdBy) excluded.push({ userId: po.createdBy, why: 'created the purchase order' });
      if (level === 2) {
        const first = (await tx.select({ approverUserId: poApprovalOrder.approverUserId }).from(poApprovalOrder)
          .where(eq(poApprovalOrder.purchaseOrderId, id)).orderBy(desc(poApprovalOrder.poApprovalOrderId)).limit(1))[0];
        if (first?.approverUserId) excluded.push({ userId: first.approverUserId, why: 'gave the first approval' });
      }
      const notThese = excluded.map((e) => e.userId);
      // Approval is per organisation (the threshold is the creator's organisation's): the approvers
      // named are that organisation's. A creator with no organisation on file is approved by anyone eligible.
      let org: string | null = null;
      if (po.createdBy && /^[0-9a-f-]{36}$/i.test(po.createdBy)) {
        org = ((await tx.execute(sql`select organization_id::text as org from iam.user_master where user_id = ${po.createdBy}::uuid`)) as unknown as Array<{ org: string | null }>)[0]?.org ?? null;
      }
      const holders = (await tx.execute(sql`
        select distinct u.user_id::text as "userId", u.user_name as "userName"
          from iam.user_master u
          join iam.user_role_mapping urm on urm.user_id = u.user_id and coalesce(urm.status, 'ACTIVE') <> 'INACTIVE'
          join iam.role_master rm on rm.role_id = urm.role_id and coalesce(rm.status, 'ACTIVE') <> 'INACTIVE'
          join iam.role_permission_mapping rpm on rpm.role_id = rm.role_id and coalesce(rpm.status, 'ACTIVE') <> 'INACTIVE'
          join iam.permission_master pm on pm.permission_id = rpm.permission_id
         where pm.permission_code = 'procurement:purchase_order:write'
           and (${org}::uuid is null or u.organization_id = ${org}::uuid)
           and coalesce(u.is_active, true) = true and upper(coalesce(u.status, 'ACTIVE')) = 'ACTIVE'
         order by 2 nulls last, 1`)) as unknown as Array<{ userId: string; userName: string | null }>;
      const eligible = holders.filter((h) => !notThese.includes(h.userId));
      const escalateTo = eligible.length > 0 ? [] : ((await tx.execute(sql`
        select distinct u.user_id::text as "userId", u.user_name as "userName"
          from iam.user_master u
          join iam.user_role_mapping urm on urm.user_id = u.user_id and coalesce(urm.status, 'ACTIVE') <> 'INACTIVE'
          join iam.role_master rm on rm.role_id = urm.role_id
         where lower(rm.role_code) = 'owner'
           and (${org}::uuid is null or u.organization_id = ${org}::uuid)
           and coalesce(u.is_active, true) = true and upper(coalesce(u.status, 'ACTIVE')) = 'ACTIVE'
         order by 2 nulls last, 1`)) as unknown as Array<{ userId: string; userName: string | null }>)
        .filter((h) => !notThese.includes(h.userId));
      return { purchaseOrderId: id, status: current, awaitingApproval: true, level, requiresSecondLevel, excluded, eligible, escalateTo };
    });
  }

  /* ── FLOW: PO issue → ISSUED + emit procurement.po.issued ───────────── */

  async issuePurchaseOrder(id: string, principal: AuthPrincipal) {
    return this.db.transaction(async (tx) => {
      const po = (
        await tx
          .select()
          .from(purchaseOrder)
          .where(eq(purchaseOrder.purchaseOrderId, id))
          .limit(1)
      )[0];
      if (!po) throw new Error(`purchase_order not found: ${id}`);

      // State-machine guard (audit G/#3): a PO must be APPROVED before it can be ISSUED — this is
      // the exact gap where a direct API call could issue an unapproved order.
      {
        const st = String(po.status ?? '').toUpperCase();
        if (st !== 'APPROVED') {
          throw new ConflictException(`Purchase order must be APPROVED before it can be issued (current: ${st || '(none)'}).`);
        }
      }

      // Security review R1 #6: compare-and-swap on the update, mirroring approvePurchaseOrder —
      // without this, two concurrent issue calls on the same APPROVED PO could both pass the
      // read-time check above before either committed, and both flip to ISSUED and record a
      // duplicate `procurement.po.issued` outbox event.
      const updated = (
        await tx
          .update(purchaseOrder)
          .set({ status: 'ISSUED', updatedBy: principal.userId })
          .where(and(eq(purchaseOrder.purchaseOrderId, id), eq(purchaseOrder.status, 'APPROVED')))
          .returning()
      )[0];
      if (!updated) {
        throw new ConflictException(`Purchase order ${id} was moved off APPROVED by a concurrent request; refusing this stale issue.`);
      }

      await recordOutbox(
        tx,
        outbox,
        poIssued,
        { purchaseOrderId: id, vendorId: updated.vendorId },
        id,
      );
      /* ALEMBIC Books phase 2: the issued order, toward ALEMBIC's three-way match. */
      await emitPurchaseOrderFact(tx, 'procurement.po.issued', id);

      return updated;
    });
  }

  /* ── FLOW: PO acknowledge → ACKNOWLEDGED + vendor_po_ack row ─────────── */

  async acknowledgePurchaseOrder(
    id: string,
    body: AcknowledgePurchaseOrder,
    principal: AuthPrincipal,
  ) {
    return this.db.transaction(async (tx) => {
      const po = (
        await tx
          .select()
          .from(purchaseOrder)
          .where(eq(purchaseOrder.purchaseOrderId, id))
          .limit(1)
      )[0];
      if (!po) throw new Error(`purchase_order not found: ${id}`);

      // State-machine guard (audit G/#3): only an ISSUED PO can be acknowledged by the vendor.
      {
        const st = String(po.status ?? '').toUpperCase();
        if (st !== 'ISSUED') {
          throw new ConflictException(`Purchase order must be ISSUED before it can be acknowledged (current: ${st || '(none)'}).`);
        }
      }

      const ack = ensure(
        (
          await tx
            .insert(vendorPoAck)
            .values({
              vendorPoAckId: uuidv7(),
              purchaseOrderId: id,
              vendorId: po.vendorId,
              acknowledgedDt: new Date(),
              acceptedDeliveryDate: body.acceptedDeliveryDate ?? null,
              remarks: body.remarks ?? null,
              status: 'ACTIVE',
              createdBy: principal.userId,
              updatedBy: principal.userId,
            })
            .returning()
        )[0],
      );

      const updated = ensure(
        (
          await tx
            .update(purchaseOrder)
            .set({ status: 'ACKNOWLEDGED', updatedBy: principal.userId })
            .where(eq(purchaseOrder.purchaseOrderId, id))
            .returning()
        )[0],
      );

      return { purchaseOrder: updated, ack };
    });
  }

  /**
   * Test_Cases E080: the supplier changes its delivery date. Recorded as a new acknowledgement (the
   * old one stays, so the history of promises is kept), which every reader already takes as current
   * (latest acknowledgement wins: poLate, supplier performance). The production orders whose supply
   * rode on this PO (its PR's requirement names them) and the ALEMBIC requirements planned onto those
   * orders are worked out and carried on a `procurement.po.delivery_date_changed` event, so the plan
   * and the customer commitment are re-read on the new date instead of standing on the old one.
   * Only an issued, acknowledged or part-received PO has a delivery date to move.
   */
  async changeDeliveryDate(id: string, body: ChangeDeliveryDate, principal: AuthPrincipal) {
    return this.db.transaction(async (tx) => {
      const po = (await tx.select().from(purchaseOrder).where(eq(purchaseOrder.purchaseOrderId, id)).for('update').limit(1))[0];
      if (!po) throw new NotFoundException(`purchase_order not found: ${id}`);
      const st = String(po.status ?? '').toUpperCase();
      if (!['ISSUED', 'ACKNOWLEDGED', 'PARTIALLY_RECEIVED'].includes(st)) {
        throw new ConflictException(`Only an issued, acknowledged or part-received purchase order has a delivery date to change (current: ${st || '(none)'}).`);
      }
      const prev = (await tx.execute(sql`
        select accepted_delivery_date::text as d from procurement.vendor_po_ack
         where purchase_order_id = ${id} and accepted_delivery_date is not null
         order by acknowledged_dt desc nulls last, created_dt desc limit 1`)) as unknown as Array<{ d: string }>;
      const previousDate = prev[0]?.d ?? null;
      if (previousDate === body.acceptedDeliveryDate) {
        throw new ConflictException(`The supplier's accepted date is already ${previousDate}; nothing changed.`);
      }
      const ack = ensure((await tx.insert(vendorPoAck).values({
        vendorPoAckId: uuidv7(), purchaseOrderId: id, vendorId: po.vendorId, acknowledgedDt: new Date(),
        acceptedDeliveryDate: body.acceptedDeliveryDate, remarks: `Delivery date changed${previousDate ? ` from ${previousDate}` : ''}: ${body.reason.trim()}`,
        status: 'ACTIVE', createdBy: principal.userId, updatedBy: principal.userId,
      }).returning())[0]);
      const affected = (await tx.execute(sql`
        select distinct substring(sr.requirement_source from 'PRODUCTION_ORDER:(.*)$') as "productionOrderId"
          from procurement.purchase_request pr
          join procurement.stock_requirement sr on sr.stock_requirement_id = pr.stock_requirement_id
         where pr.purchase_request_id = ${po.purchaseRequestId ?? null}::uuid
           and sr.requirement_source like 'PRODUCTION_ORDER:%'`)) as unknown as Array<{ productionOrderId: string }>;
      const orderIds = affected.map((a) => a.productionOrderId).filter((x) => /^[0-9a-f-]{36}$/i.test(x));
      const refs = orderIds.length === 0 ? [] : ((await tx.execute(sql`
        select distinct order_ref as "orderRef" from bridge.production_requirement
         where production_order_id::text in (${sql.join(orderIds.map((o) => sql`${o}`), sql`, `)}) order by 1`)) as unknown as Array<{ orderRef: string }>).map((r) => r.orderRef);
      const payload = { purchaseOrderId: id, vendorId: po.vendorId ?? null, previousDate, newDate: body.acceptedDeliveryDate, affectedProductionOrderIds: orderIds, affectedOrderRefs: refs };
      await recordOutbox(tx, outbox, poDeliveryDateChanged, payload, id);
      /* QA-D-852: and to ALEMBIC, so the customer's commitment there is re-read on the new date. */
      await emitPurchaseOrderDeliveryDateChanged(tx, id, { previousDate, newDate: body.acceptedDeliveryDate, affectedOrderRefs: refs });
      return { purchaseOrder: po, ack, ...payload };
    });
  }

  /* ── FLOW: PO amend → new DRAFT revision linked to the original ─────── */

  /**
   * POST /v1/purchase-orders/:id/amend (G2/V4 §113). A PO that has moved beyond DRAFT cannot
   * have its items/fields edited directly (createPurchaseOrderItem above, EditService's
   * `purchase-orders` registry entry both refuse with 409) — this is the real path for that
   * change: a fresh DRAFT revision, carrying the original's vendor/quotation/PR links and
   * (unless overridden in `body`) its header fields + line items forward, linked back to the
   * original via `replacement_of_po_id`. The ORIGINAL is frozen to `AMENDED` (compare-and-swap,
   * so a concurrent amend/cancel on the same PO can't both win) so it can no longer be
   * approved/issued/acknowledged/amended/cancelled itself — the new revision is the one that
   * goes through approve → issue → acknowledge again, reusing `approvePurchaseOrder`'s existing
   * threshold logic unchanged ("re-approval per existing thresholds").
   */
  async amendPurchaseOrder(id: string, body: AmendPurchaseOrder, principal: AuthPrincipal) {
    return this.db.transaction(async (tx) => {
      const original = (
        await tx.select().from(purchaseOrder).where(eq(purchaseOrder.purchaseOrderId, id)).limit(1)
      )[0];
      if (!original) throw new NotFoundException(`purchase_order not found: ${id}`);

      const current = String(original.status ?? '').toUpperCase();
      if (current === 'DRAFT') {
        throw new ConflictException(
          `Purchase order ${id} is still DRAFT — edit it directly (PATCH /v1/masters/purchase-orders/${id} or the item endpoints); amendment is for a purchase order that has already moved beyond DRAFT.`,
        );
      }
      if (current === 'CANCELLED' || current === 'AMENDED') {
        throw new ConflictException(`Purchase order ${id} is ${current} and cannot be amended.`);
      }

      const existingItems = await tx
        .select()
        .from(purchaseOrderItems)
        .where(eq(purchaseOrderItems.purchaseOrderId, id));
      const sourceItems: PurchaseOrderItemInput[] =
        body.items && body.items.length
          ? body.items
          : existingItems.map((it) => ({
              materialId: it.materialId,
              orderedQty: it.orderedQty,
              uomId: it.uomId,
              rate: it.rate,
              amount: it.amount,
            }));
      if (!sourceItems.length) {
        throw new ConflictException(`Purchase order ${id} has no line items to carry into an amendment.`);
      }

      const total = sourceItems.reduce((sum, it) => sum + this.lineAmount(it), 0);
      const newId = uuidv7();
      const newPo = ensure(
        (
          await tx
            .insert(purchaseOrder)
            .values({
              purchaseOrderId: newId,
              poNumber: (original.poNumber || 'PO') + '-AMD-' + String(Date.now()).slice(-9),
              vendorId: original.vendorId,
              quotationId: original.quotationId,
              purchaseRequestId: original.purchaseRequestId,
              orderDate: body.orderDate ?? original.orderDate,
              deliveryLocationId: body.deliveryLocationId ?? original.deliveryLocationId,
              currencyId: body.currencyId ?? original.currencyId,
              totalAmount: String(total),
              replacementOfPoId: id,
              status: 'DRAFT',
              createdBy: principal.userId,
              updatedBy: principal.userId,
            })
            .returning()
        )[0],
      );

      const insertedItems: (typeof purchaseOrderItems.$inferSelect)[] = [];
      for (const it of sourceItems) {
        insertedItems.push(
          ensure(
            (
              await tx
                .insert(purchaseOrderItems)
                .values({
                  purchaseOrderItemId: uuidv7(),
                  purchaseOrderId: newId,
                  materialId: it.materialId ?? null,
                  orderedQty: it.orderedQty != null ? String(it.orderedQty) : null,
                  uomId: it.uomId ?? null,
                  rate: it.rate != null ? String(it.rate) : null,
                  amount: String(this.lineAmount(it)),
                  status: 'ACTIVE',
                  createdBy: principal.userId,
                  updatedBy: principal.userId,
                })
                .returning()
            )[0],
          ),
        );
      }

      // Freeze the original under a compare-and-swap (mirrors approvePurchaseOrder/
      // issuePurchaseOrder's own concurrency guard) so a second concurrent amend/cancel call
      // on the same PO can't both succeed.
      const frozenOriginal = (
        await tx
          .update(purchaseOrder)
          .set({ status: 'AMENDED', updatedBy: principal.userId })
          .where(and(eq(purchaseOrder.purchaseOrderId, id), eq(purchaseOrder.status, current)))
          .returning()
      )[0];
      if (!frozenOriginal) {
        throw new ConflictException(`Purchase order ${id} was moved off ${current} by a concurrent request; refusing this stale amendment.`);
      }

      await recordOutbox(
        tx,
        outbox,
        poAmended,
        { purchaseOrderId: newId, replacesPurchaseOrderId: id, vendorId: original.vendorId ?? null },
        newId,
      );
      /* ALEMBIC Books phase 2: the amendment, as a later revision of the ROOT order. */
      await emitPurchaseOrderFact(tx, 'procurement.po.amended', newId);

      return { purchaseOrder: newPo, items: insertedItems, amendedFrom: id, requiresReapproval: true };
    });
  }

  /* ── FLOW: PO cancel → CANCELLED (reason, audit, vendor notification) ── */

  /**
   * POST /v1/purchase-orders/:id/cancel (G2/V4 §113). Requires a reason (audited: stamped on
   * the row's `cancellation_reason` AND carried in the `procurement.po.cancelled` outbox event
   * a vendor-notification consumer reacts to). "Releases commitments": procurement has no
   * separate stock-reservation ledger tied to a PO the way sales does for inventory — the real,
   * checkable commitment here is physical receipt, so cancellation is refused once ANY goods
   * receipt already exists against the PO (cancelling then would orphan received stock; raise a
   * return/credit note against it instead). Absent a GRN, cancelling releases the PO's
   * outstanding demand on the vendor — which the notification event communicates.
   */
  async cancelPurchaseOrder(id: string, body: CancelPurchaseOrder, principal: AuthPrincipal) {
    return this.db.transaction(async (tx) => {
      const po = (
        await tx.select().from(purchaseOrder).where(eq(purchaseOrder.purchaseOrderId, id)).limit(1)
      )[0];
      if (!po) throw new NotFoundException(`purchase_order not found: ${id}`);

      const current = String(po.status ?? '').toUpperCase();
      if (current === 'CANCELLED') {
        throw new ConflictException(`Purchase order ${id} is already cancelled.`);
      }
      if (current === 'AMENDED') {
        throw new ConflictException(`Purchase order ${id} was superseded by an amendment and cannot be cancelled directly; act on the current revision instead.`);
      }

      const grns = (await tx.execute(
        sql`select 1 from inventory.grn_master where purchase_order_id = ${id} limit 1`,
      )) as unknown as unknown[];
      if (grns.length > 0) {
        throw new ConflictException(`Purchase order ${id} already has a goods receipt recorded against it and cannot be cancelled — raise a return/credit note instead.`);
      }

      const updated = (
        await tx
          .update(purchaseOrder)
          .set({ status: 'CANCELLED', cancellationReason: body.reason, updatedBy: principal.userId })
          .where(and(eq(purchaseOrder.purchaseOrderId, id), eq(purchaseOrder.status, current)))
          .returning()
      )[0];
      if (!updated) {
        throw new ConflictException(`Purchase order ${id} was moved off ${current} by a concurrent request; refusing this stale cancellation.`);
      }

      await recordOutbox(
        tx,
        outbox,
        poCancelled,
        { purchaseOrderId: id, vendorId: po.vendorId ?? null, reason: body.reason, cancelledBy: principal.userId },
        id,
      );
      /* ALEMBIC Books phase 2: the order withdrawn -- its bills stop matching against it. */
      await emitPurchaseOrderCancelled(tx, id, body.reason ?? null);

      return updated;
    });
  }
}
