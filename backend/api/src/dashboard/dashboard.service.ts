/**
 * DashboardService — the ONE cross-cluster read that powers the rich role dashboards.
 *
 * Every number here is computed live from the DB (schema-per-cluster, one Postgres). Nothing is
 * hard-coded. It injects the shared `PG_CLIENT` pool and runs role-aware aggregate SQL across
 * schemas, then masks the result by the caller's permissions:
 *   - product identities (formula_name) surface ONLY for holders of `formula:actual:read` (owner).
 *   - real material codes surface ONLY for holders of `masterdata:material:reveal`; everyone else
 *     gets the RM alias. This mirrors the chain-of-custody: identity lives at the vault, the floor
 *     sees anonymised codes.
 * The payload feeds the hero cards, the planned-vs-actual donut, the super-admin chain-of-custody
 * flow graph, and the warehouse floor zone map.
 *
 * FORMULA DATA (lane fread-rp): the `formula` schema is NOT in this box's database (it lives on the
 * isolated Vault, vault-pg), so the formula joins this service used to make returned nothing in
 * production (runs table empty, trace 500). Formula labels now come from the Vault over the signed
 * internal channel (`VaultApiClient.formulaLabels`): formula CODE + version number + status and
 * lifecycle event TYPES only. The formula NAME never leaves the Vault (Vault-authority data —
 * formula-directory.service.ts in @ra/cluster-formula), so a caller who used to see the name here
 * (`formula:actual:read`) now sees the code; everyone else keeps the same masking as before.
 */
import { ForbiddenException, Inject, Injectable, Logger } from '@nestjs/common';
import { PG_CLIENT, type AuthPrincipal, indiaDay } from '@core/backend-kernel';
import { VaultApiClient, type FormulaLabels, type FormulaLabelsQuery } from '@ra/cluster-formula';
import type { Sql } from 'postgres';

/** Olfactive family of a real material, by name — drives class chips + zone placement. */
function classOf(name: string): 'natural' | 'aroma' | 'base' | 'solvent' {
  const s = (name || '').toLowerCase();
  if (/glycol|solvent|dipropylene|ethanol|alcohol|ipm|tec\b/.test(s)) return 'solvent';
  if (/ambrox|vanillin|coumarin|amber|musk|tonka/.test(s)) return 'base';
  if (/bergamot|lemon|orange|citrus|lime|grapefruit|neroli|petitgrain/.test(s)) return 'natural';
  if (/vetiver|cedar|patchouli|sandal|oud|rose|jasmin|absolute|\boil\b/.test(s)) return 'natural';
  return 'aroma';
}
/** Where a run sits on the line, from its order status. */
function stageOf(status: string): string {
  switch ((status || '').toUpperCase()) {
    case 'PLANNING': return 'Procurement';
    case 'HOLD': return 'QC';
    case 'INPROGRESS': return 'Compounding';
    case 'COMPLETED': return 'Packaging';
    default: return 'Filling';
  }
}
const num = (v: unknown): number => Number(v ?? 0) || 0;
/** The one Vault read this service makes (VaultApiClient in production; a stub in tests). */
export type FormulaLabelSource = Pick<VaultApiClient, 'formulaLabels'>;

/** A dashboard gives up on the Vault quickly and renders without formula labels. */
export const DASHBOARD_VAULT_TIMEOUT_MS = 4_000;

const NO_LABELS: FormulaLabels = { versions: [], formulas: [], recent: null };

@Injectable()
export class DashboardService {
  private readonly logger = new Logger(DashboardService.name);

  constructor(
    @Inject(PG_CLIENT) private readonly sql: Sql,
    @Inject(VaultApiClient) private readonly vault: FormulaLabelSource,
  ) {}

  /** Formula labels from the Vault; an unreachable Vault degrades to none (the dashboard's own
   *  resilience rule: one failed source never 500s the page). */
  private async labels(query: FormulaLabelsQuery): Promise<FormulaLabels> {
    try {
      return await this.vault.formulaLabels(query, { timeoutMs: DASHBOARD_VAULT_TIMEOUT_MS });
    } catch (err) {
      this.logger.warn(`formula labels unavailable from the Vault: ${(err as Error).message}`);
      return NO_LABELS;
    }
  }

  async snapshot(principal: AuthPrincipal) {
    const sql = this.sql;
    const perms = new Set(principal.permissions || []);
    const isOwner =
      (principal.roles || []).includes('owner') || (principal.roles || []).includes('super_admin');
    // Security review item 10: `formula:actual:` is a NEVER_IMPLICIT permission
    // (backend-kernel's PermissionsGuard.NEVER_IMPLICIT_PATTERNS) — owner/super_admin get NO
    // implicit vault-adjacent reveal, here any more than at the guard layer. Product identity
    // surfaces ONLY for a caller who explicitly holds formula:actual:read, never off the role
    // alone.
    const seeProduct = perms.has('formula:actual:read');
    const seeMaterial = isOwner || perms.has('masterdata:material:reveal');
    // Portal-audit WS7: supplier names + spend share are commercial procurement data — only
    // owner/procurement may see them (the spend-by-supplier panel renders for those roles only,
    // but the DATA must not travel to a filling/qc/warehouse client either).
    const seeSpend =
      isOwner || perms.has('procurement:purchase_order:read') || perms.has('procurement:vendor_details:read');

    // Each aggregate is one Q (a row array); the tuple cast keeps the 30 destructured names
    // exactly typed even though the resilience .map() below erases Promise.all's tuple inference.
    type Q = Array<Record<string, unknown>>;
    const [
      runs, poByStatus, spend, vendorCount, materialCount,
      qcByResult, grnCount, rmBatches, invAgg, zoneRacks,
      mixByStatus, oilAgg, fillCount, pkgByStatus, fgAgg,
      custCount, soByStatus, userAgg, roleCount, poNumbers, oilNumbers, fgNumbers,
      qcRecent,
      stockReqRows, prodQcByResult, dispatchByStatus, soNumbers, qcBatches,
      // Portal-audit WS7 resilience: each aggregate degrades to [] on failure (via .map(.catch)
      // below) so ONE bad sub-query can no longer 500 the home page for every role at once.
    ] = (await Promise.all(([
      // runs: production orders → output oil batch (the formula label comes from the Vault below)
      sql`select po.production_order_id id, po.order_qty qty, po.status, po.actual_start_dt sdt,
                 po.formula_version_id fvid, ob.batch_number batch
          from production.production_order po
          left join production.oil_batch_master ob on ob.production_order_id = po.production_order_id
          order by po.actual_start_dt desc nulls last limit 12`,
      sql`select status, count(*)::int c from procurement.purchase_order group by status`,
      sql`select v.vendor_name name, coalesce(sum(p.total_amount::numeric),0)::float amt
          from procurement.purchase_order p
          left join procurement.vendor_details v on v.vendor_id = p.vendor_id
          group by v.vendor_name order by amt desc`,
      sql`select count(*)::int c from procurement.vendor_details`,
      sql`select count(*)::int c from masterdata.material`,
      sql`select overall_result r, count(*)::int c from quality.qc_inspections group by overall_result`,
      sql`select count(*)::int c from inventory.grn_master`,
      sql`select b.batch_number batch, m.material_code mcode, m.material_name mname, a.alias_name alias
          from inventory.rm_batch_master b
          join masterdata.material m on m.material_id = b.material_id
          left join masterdata.rm_alias a on a.material_id = m.material_id
          order by b.batch_number`,
      sql`select count(*)::int c, coalesce(sum(quantity_on_hand::numeric),0)::float q
          from inventory.inventory_batch`,
      // The zones the warehouse really has, and what stands in them: finished goods by the bin they
      // were put away in, raw stock by the storage location it was received into.
      sql`select z.zone_code code, z.zone_name zname,
                 (select count(*)::int from location.rack_master r where r.zone_id = z.zone_id) racks,
                 (select count(*)::int from location.bin_master b join location.shelf_master s on s.shelf_id = b.shelf_id
                    join location.rack_master r on r.rack_id = s.rack_id where r.zone_id = z.zone_id) bins,
                 (select count(distinct f.bin_id)::int from location.fg_bin_stock f join location.bin_master b on b.bin_id = f.bin_id
                    join location.shelf_master s on s.shelf_id = b.shelf_id join location.rack_master r on r.rack_id = s.rack_id
                   where r.zone_id = z.zone_id and f.qty > 0) bins_used,
                 (select count(distinct f.finished_good_batch_id)::int from location.fg_bin_stock f join location.bin_master b on b.bin_id = f.bin_id
                    join location.shelf_master s on s.shelf_id = b.shelf_id join location.rack_master r on r.rack_id = s.rack_id
                   where r.zone_id = z.zone_id and f.qty > 0)
                 + (select count(*)::int from inventory.inventory_batch i join location.storage_location_master l on l.storage_location_id = i.storage_location_id
                     where l.zone_id = z.zone_id) batches
          from location.zone_master z order by z.zone_code`,
      sql`select status, count(*)::int c from production.secure_mixing_session group by status`,
      sql`select count(*)::int c, coalesce(sum(produced_qty::numeric),0)::float q
          from production.oil_batch_master`,
      sql`select count(*)::int c from packaging.filling_session`,
      sql`select status, count(*)::int c from packaging.package_order group by status`,
      sql`select count(*)::int c, coalesce(sum(produced_qty::numeric),0)::float q
          from packaging.finished_good_batch_master`,
      sql`select count(*)::int c from sales.customer_master`,
      sql`select status, count(*)::int c from sales.sales_order group by status`,
      sql`select count(*)::int total, count(*) filter (where is_active)::int active from iam.user_master`,
      sql`select count(*)::int c from iam.role_master`,
      sql`select po_number n from procurement.purchase_order order by order_date desc limit 3`,
      sql`select batch_number n from production.oil_batch_master order by produced_dt desc limit 3`,
      sql`select b.batch_number n, pm.product_name product, pm.formula_id fid
          from packaging.finished_good_batch_master b
          left join packaging.product_sku s on s.product_sku_id = b.product_sku_id
          left join packaging.product_master pm on pm.product_id = s.product_id
          order by b.batch_number limit 3`,
      sql`select overall_result r, inspection_dt dt from quality.qc_inspections order by inspection_dt desc limit 5`,
      // ── corrected 24-step chain-of-custody: the stages the 5-node graph used to skip ──
      sql`select sr.priority, m.material_code mcode, m.material_name mname, a.alias_name alias
          from procurement.stock_requirement sr
          left join masterdata.material m on m.material_id = sr.material_id
          left join masterdata.rm_alias a on a.material_id = m.material_id
          order by sr.priority limit 4`,
      sql`select result r, count(*)::int c from production.production_qc group by result`,
      sql`select status, count(*)::int c from sales.dispatch_master group by status`,
      sql`select so_number n, status from sales.sales_order order by so_number desc limit 3`,
      sql`select i.overall_result r, b.batch_number batch from quality.qc_inspections i
          left join inventory.rm_batch_master b on b.rm_batch_id = i.rm_batch_id
          order by i.inspection_dt desc limit 3`,
    ] as Array<Promise<unknown>>).map((p) => p.catch(() => [] as unknown[])))) as [
      Q, Q, Q, Q, Q, Q, Q, Q, Q, Q, Q, Q, Q, Q, Q,
      Q, Q, Q, Q, Q, Q, Q, Q, Q, Q, Q, Q, Q,
    ];

    // Formula labels for these runs / finished goods, the formula stage's codes and the latest
    // lifecycle events: one signed Vault call, codes/statuses/event types only (never a name).
    const vaultLabels = await this.labels({
      formulaVersionIds: runs.map((r) => r.fvid).filter((v): v is string => typeof v === 'string'),
      formulaIds: fgNumbers.map((x) => x.fid).filter((v): v is string => typeof v === 'string'),
      recent: true,
    });
    const versionLabel = new Map(vaultLabels.versions.map((v) => [v.formulaVersionId, v]));
    const formulaCode = new Map(vaultLabels.formulas.map((f) => [f.formulaId, f.formulaCode]));
    const runLabel = (fvid: unknown): string | null => {
      const v = typeof fvid === 'string' ? versionLabel.get(fvid) : undefined;
      if (!v?.formulaCode) return null;
      return v.versionNumber != null ? `${v.formulaCode} v${v.versionNumber}` : v.formulaCode;
    };
    const formulaCodes = vaultLabels.recent?.formulaCodes ?? [];
    const events = vaultLabels.recent?.events ?? [];

    // ── counts ────────────────────────────────────────────────────────────────
    const byStatus = (rows: readonly Record<string, unknown>[]) => {
      const o: Record<string, number> = {};
      for (const r of rows) o[String(r.status).toUpperCase()] = num(r.c);
      return o;
    };
    const po = byStatus(poByStatus);
    const pkg = byStatus(pkgByStatus);
    const so = byStatus(soByStatus);
    const mix = byStatus(mixByStatus);
    const qc = { pass: 0, fail: 0, pending: 0 };
    for (const r of qcByResult) {
      const k = String(r.r).toUpperCase();
      // inbound QC dispositions set overall_result to the disposition code (ACCEPT/REJECT/REWORK/HOLD),
      // so treat ACCEPT/PASS as pass, REJECT/FAIL as fail, and REWORK/HOLD/PENDING as still-pending.
      if (k === 'PASS' || k === 'ACCEPT') qc.pass += num(r.c);
      else if (k === 'FAIL' || k === 'REJECT') qc.fail += num(r.c);
      else qc.pending += num(r.c);
    }
    const passRate = qc.pass + qc.fail ? Math.round((qc.pass / (qc.pass + qc.fail)) * 100) : 0;
    const runsTotal = runs.length;
    const runsActive = runs.filter((r) => String(r.status).toUpperCase() === 'INPROGRESS').length;
    const runsHold = runs.filter((r) => String(r.status).toUpperCase() === 'HOLD').length;
    const runsPlanning = runs.filter((r) => String(r.status).toUpperCase() === 'PLANNING').length;
    const planned = runs.reduce((a, r) => a + num(r.qty), 0);
    const actual = num(oilAgg[0]?.q);
    // Bottles filled, from the fill tickets. This was the oil made, in grams, under the words "Units filled".
    const [filledAgg] = await sql`select sum(d.filled_qty) as q from packaging.filling_session_details d`;
    const planPct = planned ? Math.min(100, Math.round((actual / planned) * 100)) : 0;

    // ── runs table (product identity gated) ─────────────────────────────────────
    // A `formula:actual:read` holder sees the run's formula code + version (the name stays in the
    // Vault); everyone else sees it masked, as before. The class chip no longer reads a product
    // name (it used to, for every caller); it reads the code, which every caller may see.
    const runRows = runs.slice(0, 6).map((r, i) => ({
      run: 'V-' + String(i + 1).padStart(3, '0'),
      product: seeProduct ? (runLabel(r.fvid) ?? '—') : 'Protected ◆',
      stage: stageOf(String(r.status)),
      batch: r.batch ? String(r.batch) : '—',
      target: num(r.qty).toFixed(0) + ' kg',
      status: String(r.status || '').toLowerCase(),
      cls: classOf(runLabel(r.fvid) ?? ''),
    }));

    // ── corrected 24-step chain of custody (10 grouped stages, real codes, masked) ──────
    // Identity is visible up to Formula Selection; everything below the vault shows aliases.
    const matLabel = (b: Record<string, unknown>) =>
      seeMaterial ? String(b.mcode) : String(b.alias || b.mcode);
    const prodQc = { pass: 0, hold: 0, fail: 0 };
    for (const r of prodQcByResult) {
      const k = String(r.r).toUpperCase();
      if (k === 'PASS') prodQc.pass = num(r.c);
      else if (k === 'FAIL') prodQc.fail = num(r.c);
      else prodQc.hold += num(r.c);
    }
    const dispatch = byStatus(dispatchByStatus);
    const flow = {
      stockPlanning: {
        count: stockReqRows.length,
        codes: stockReqRows.slice(0, 2).map((r) => ({ code: matLabel(r), sub: String(r.priority || 'reorder').toLowerCase() + ' priority' })),
      },
      procurement: {
        count: Object.values(po).reduce((a, b) => a + b, 0) || poNumbers.length,
        codes: poNumbers.slice(0, 2).map((x) => ({ code: String(x.n), sub: 'PR → RFQ → quote → PO' })),
      },
      receiving: {
        count: rmBatches.length,
        codes: rmBatches.slice(0, 2).map((b) => ({ code: String(b.batch), sub: 'gate → GRN · ' + matLabel(b) })),
      },
      qc: {
        count: qc.pass + qc.fail + qc.pending, pass: qc.pass, fail: qc.fail, pending: qc.pending,
        codes: qcBatches.slice(0, 2).map((q) => ({ code: q.batch ? String(q.batch) : 'batch', sub: String(q.r || '').toLowerCase() })),
      },
      storage: {
        count: num(invAgg[0]?.c),
        // STOCK2-3: this added every lot's number across kg, g, L and pieces and called it units.
        codes: [{ code: num(invAgg[0]?.c) + ' batches', sub: 'zoned' }],
      },
      formula: {
        count: formulaCodes.length,
        codes: formulaCodes.slice(0, 2).map((code) => ({ code, sub: seeProduct ? 'recipe sealed' : 'protected ◆' })),
      },
      compounding: {
        count: num(mix['INPROGRESS']) || num(mix['ACTIVE']) || num(oilAgg[0]?.c),
        codes: oilNumbers.slice(0, 2).map((x) => ({ code: String(x.n), sub: 'pick → issue → mix' })),
      },
      productionQc: {
        count: prodQc.pass + prodQc.hold + prodQc.fail, pass: prodQc.pass, hold: prodQc.hold, fail: prodQc.fail,
        codes: oilNumbers.slice(0, 2).map((x, i) => ({ code: String(x.n), sub: i === 0 ? 'pass' : 'hold' })),
      },
      packaging: {
        count: num(fgAgg[0]?.c),
        codes: fgNumbers.slice(0, 2).map((x) => {
          // packaging.product_master's own name (this box's data), else the formula's code.
          const product = x.product ? String(x.product) : typeof x.fid === 'string' ? formulaCode.get(x.fid) ?? null : null;
          return { code: String(x.n), sub: seeProduct && product ? product : 'sealed & labelled' };
        }),
      },
      salesDispatch: {
        count: Object.values(so).reduce((a, b) => a + b, 0),
        dispatched: Object.values(dispatch).reduce((a, b) => a + b, 0),
        codes: soNumbers.slice(0, 2).map((x) => ({ code: String(x.n), sub: String(x.status || '').toLowerCase() })),
      },
    };

    // ── procurement spend by supplier (real PO value) ──────────────────────────
    const spendTotal = spend.reduce((a, s) => a + num(s.amt), 0) || 1;
    const spendByVendor = spend
      .filter((s) => s.name)
      .slice(0, 4)
      .map((s, i) => ({
        label: String(s.name),
        pct: Math.round((num(s.amt) / spendTotal) * 100),
        cls: (['aroma', 'base', 'natural', 'solvent'] as const)[i % 4],
      }));

    // ── warehouse zones: rows of location.zone_master, never a fixed list, and capacity is only ever
    // bins in use over bins, because no table records a zone's capacity. No bins, no percentage. ──
    const zones = zoneRacks.map((z) => {
      const bins = num(z.bins);
      const binsUsed = num(z.bins_used);
      return {
        code: String(z.code ?? ''), name: String(z.zname ?? z.code ?? ''), racks: num(z.racks), batches: num(z.batches),
        bins, binsUsed, capPct: bins ? Math.round((binsUsed / bins) * 100) : null,
      };
    });
    const allBins = zones.reduce((a, z) => a + z.bins, 0);
    const zoneCapAvg = allBins ? Math.round((zones.reduce((a, z) => a + z.binsUsed, 0) / allBins) * 100) : null;

    // ── activity feed (real events, newest first) ──────────────────────────────
    type Feed = { text: string; dot: string; ts: string };
    const feed: Feed[] = [];
    // Formula lifecycle events: the event TYPE only ("version approved") — an approver's remarks
    // stay in the Vault (they are free text about a recipe).
    for (const e of events) {
      const t = String(e.eventType || '').replace(/_/g, ' ').toLowerCase();
      // Same timestamp format as the QC rows below (String(Date)), so the feed sorts as before.
      feed.push({ text: t, dot: '#34A56F', ts: e.eventDt ? String(new Date(e.eventDt)) : '' });
    }
    for (const q of qcRecent.slice(0, 3)) {
      const r = String(q.r).toUpperCase();
      feed.push({
        text: 'QC ' + (r === 'PASS' ? 'pass' : r === 'FAIL' ? 'fail' : 'pending') + ' recorded against batch',
        dot: r === 'FAIL' ? '#D85A38' : r === 'PASS' ? '#34A56F' : '#D9A53B',
        ts: q.dt ? String(q.dt) : '',
      });
    }
    feed.sort((a, b) => (a.ts < b.ts ? 1 : -1));

    // ── pipeline (units in flight across the floor — real per-stage counts) ─────
    const pipeline: [string, number][] = [
      ['Planning', runsPlanning],
      ['Procurement', spend.length ? num(po['ORDERED']) + num(po['DRAFT']) + runsTotal : runsTotal],
      ['Receiving', rmBatches.length],
      ['QC', qc.pending],
      ['Compounding', num(mix['INPROGRESS']) || runsActive],
      ['Storage', num(invAgg[0]?.c)],
      ['Filling', num(fillCount[0]?.c)],
      ['Packaging', num(fgAgg[0]?.c)],
    ];

    return {
      reveal: { product: seeProduct, material: seeMaterial },
      counts: {
        runsActive, runsHold, runsPlanning, runsTotal,
        qcQueue: qc.pending, qcPass: qc.pass, qcFail: qc.fail, qcPassRate: passRate,
        posOpen: num(po['ORDERED']) + num(po['DRAFT']) + num(po['PENDING_APPROVAL']),
        posPending: num(po['PENDING_APPROVAL']) + num(po['DRAFT']),
        posTotal: Object.values(po).reduce((a, b) => a + b, 0),
        vendors: num(vendorCount[0]?.c), materials: num(materialCount[0]?.c),
        grns: num(grnCount[0]?.c), rmBatches: rmBatches.length,
        invOnHand: num(invAgg[0]?.c) /* STOCK2-3: lots, not a sum across kg, g, L and pieces */, skusStored: num(invAgg[0]?.c),
        zones: zones.length, racks: zoneRacks.reduce((a, z) => a + num(z.racks), 0),
        mixing: num(mix['INPROGRESS']) || num(mixByStatus[0]?.c), oilBatches: num(oilAgg[0]?.c),
        fillSessions: num(fillCount[0]?.c),
        packageOrders: Object.values(pkg).reduce((a, b) => a + b, 0), fgBatches: num(fgAgg[0]?.c),
        unitsPacked: Math.round(num(fgAgg[0]?.q)), unitsFilled: Math.round(num(filledAgg?.q)),
        customers: num(custCount[0]?.c), salesOrders: Object.values(so).reduce((a, b) => a + b, 0),
        usersTotal: num(userAgg[0]?.total), usersActive: num(userAgg[0]?.active), roles: num(roleCount[0]?.c),
        zoneCapAvg,
      },
      planActual: { planned: Math.round(planned), actual: Math.round(actual), pct: planPct },
      qc,
      runs: runRows,
      flow,
      spendByVendor: seeSpend ? spendByVendor : [],
      zones,
      feed: feed.slice(0, 6),
      pipeline,
    };
  }

  /**
   * Reverse traceability (M10): finished-good batch → product → oil batch → production run →
   * materials → RM batch → GRN → vendor. Walks real FKs (FG → package_order → oil_batch →
   * production_order → ingredients → rm_batch → grn → vendor), all in this box's database; the
   * only formula datum (the product's formula code, when the product has no name of its own)
   * comes from the Vault over the signed channel. The route itself is
   * unguarded (any authenticated caller may run a trace); THIS masking is the actual
   * boundary. §107: no role gets product/material identity implicitly, `owner` included —
   * `seeProduct`/`seeMaterial` are computed from the caller's REAL, explicitly-held
   * permissions only, same rule permissions.guard.ts enforces for `formula:actual:read`
   * itself. A caller lacking the permission gets the alias/'Protected ◆' masked view.
   *
   * Security review item 3: `platform_super_admin` is refused outright, as defense-in-depth
   * on top of the edge `@Permissions('packaging:finished_good_batch_master:read')` gate it
   * doesn't hold anyway — tenant business data (who bought what, which vendor supplied it)
   * never goes to a platform-operations role, regardless of what the permission catalogue
   * says today or says tomorrow. Without `masterdata:material:reveal`, the response also
   * OMITS vendor identity and the per-material list entirely (a masked `materialCount`
   * instead) — the vendor+batch/GRN combination, even alongside a masked material alias,
   * still correlates "which supplier fed which finished good" in a way plain alias-masking
   * elsewhere in this codebase doesn't need to guard against.
   */
  async traceFinishedGood(id: string, principal: AuthPrincipal) {
    if ((principal.roles || []).includes('platform_super_admin')) {
      throw new ForbiddenException('Traceability is tenant business data — not available to a platform-operations role.');
    }
    const sql = this.sql;
    const perms = new Set(principal.permissions || []);
    const seeProduct = perms.has('formula:actual:read');
    const seeMaterial = perms.has('masterdata:material:reveal');

    const head = (
      await sql`select fg.batch_number fgno, fg.package_order_id, po.oil_batch_id,
                       ps.sku_code, pm.product_name, pm.formula_id
                from packaging.finished_good_batch_master fg
                left join packaging.package_order po on po.package_order_id = fg.package_order_id
                left join packaging.product_sku ps on ps.product_sku_id = fg.product_sku_id
                left join packaging.product_master pm on pm.product_id = ps.product_id
                where fg.finished_good_batch_id = ${id} limit 1`
    )[0] as Record<string, unknown> | undefined;
    if (!head) return null;

    // The product label for a caller allowed to see it: packaging.product_master's own name (this
    // box's data), else the formula's CODE from the Vault (the formula name never leaves the Vault).
    // Asked only when it is shown; an unreachable Vault leaves it '—' rather than failing the trace.
    let formulaCode: string | null = null;
    if (seeProduct && !head.product_name && typeof head.formula_id === 'string') {
      const labels = await this.labels({ formulaVersionIds: [], formulaIds: [head.formula_id] });
      formulaCode = labels.formulas.find((f) => f.formulaId === head.formula_id)?.formulaCode ?? null;
    }

    // Who received this batch — customer + sales order (forward end of the chain). Not secret
    // (the buyer isn't the recipe), so shown to anyone allowed to run the trace.
    const cust = (
      await sql`select c.customer_name, c.customer_code, so.so_number, dm.dispatch_date
                from sales.dispatch_items di
                join sales.dispatch_master dm on dm.dispatch_id = di.dispatch_id
                left join sales.customer_master c on c.customer_id = dm.customer_id
                left join sales.sales_order so on so.sales_order_id = dm.sales_order_id
                where di.finished_good_batch_id = ${id}
                order by dm.dispatch_date desc nulls last limit 1`
    )[0] as Record<string, unknown> | undefined;

    const oil = head.oil_batch_id
      ? ((
          await sql`select ob.batch_number oilno, ob.production_order_id, ob.produced_qty
                    from production.oil_batch_master ob where ob.oil_batch_id = ${head.oil_batch_id as string} limit 1`
        )[0] as Record<string, unknown> | undefined)
      : undefined;

    const mats = oil?.production_order_id
      ? ((await sql`select distinct on (poi.material_id, b.rm_batch_id) poi.material_id, poi.required_qty,
                           m.material_code, m.material_name, a.alias_name,
                           b.batch_number rmbatch, g.grn_number, v.vendor_name, v.vendor_code
                    from production.production_order_ingredients poi
                    left join masterdata.material m on m.material_id = poi.material_id
                    left join masterdata.rm_alias a on a.material_id = poi.material_id
                    -- The lot actually issued to THIS order, never just any lot of the material: a recall
                    -- follows this line. Nothing issued means no lot shown, not a guess.
                    left join production.material_issue mi on mi.production_order_id = poi.production_order_id
                    left join production.material_issue_item mii on mii.material_issue_id = mi.material_issue_id and mii.material_id = poi.material_id
                    left join inventory.inventory_batch ib on ib.inventory_batch_id = mii.inventory_batch_id
                    left join inventory.rm_batch_master b on b.rm_batch_id = ib.rm_batch_id
                    left join inventory.grn_items gi on gi.grn_item_id = b.grn_item_id
                    left join inventory.grn_master g on g.grn_id = gi.grn_id
                    left join procurement.vendor_details v on v.vendor_id = g.vendor_id
                    where poi.production_order_id = ${oil.production_order_id as string}
                    order by poi.material_id, b.rm_batch_id`) as Record<string, unknown>[])
      : [];

    return {
      reveal: { product: seeProduct, material: seeMaterial },
      customer: cust
        ? {
            name: String(cust.customer_name || cust.customer_code || '—'),
            soNumber: cust.so_number ? String(cust.so_number) : null,
          }
        : null,
      finishedGood: {
        batch: String(head.fgno || '—'), sku: String(head.sku_code || '—'),
        product: seeProduct ? String(head.product_name || formulaCode || '—') : 'Protected ◆',
      },
      oilBatch: oil ? { batch: String(oil.oilno || '—'), qty: num(oil.produced_qty) } : null,
      // One row per lot: a material issued from two lots lists both, or a recall would miss one.
      // Security review item 3: the per-material list (vendor + rm batch + GRN, even keyed by
      // a masked alias) correlates "which supplier fed which finished good" — omitted for a
      // caller without `masterdata:material:reveal`, replaced with just a count.
      materials: seeMaterial
        ? mats.map((r) => ({
            material: String(r.material_code || r.material_name || '—'),
            rmBatch: r.rmbatch ? String(r.rmbatch) : '—',
            grn: r.grn_number ? String(r.grn_number) : '—',
            vendor: r.vendor_name ? String(r.vendor_name) : r.vendor_code ? String(r.vendor_code) : '—',
          }))
        : [],
      materialCount: new Set(mats.map((r) => r.material_id)).size,
    };
  }

  /**
   * Module 12 dashboard alerts — pending approvals, QC failures, low stock, expiry warnings, all
   * computed live from the DB and filtered to the categories the caller's role cares about. (The
   * email-send half of M12 is a separate outbox-consumer service.)
   */
  async alerts(principal: AuthPrincipal) {
    const sql = this.sql;
    const roles = new Set(principal.roles || []);
    const isOwner = roles.has('owner') || roles.has('super_admin');
    const [prPend, poPend, qcFail, prodQcFail, pkgQcFail, lowStock, expiring] = await Promise.all([
      sql`select count(*)::int c from procurement.purchase_request where upper(status) = 'SUBMITTED'`,
      sql`select count(*)::int c from procurement.purchase_order where upper(status) in ('DRAFT','PENDING','PENDING_APPROVAL')`,
      sql`select count(*)::int c from quality.qc_inspections where upper(overall_result) in ('FAIL', 'REJECT')`,
      sql`select count(*)::int c from production.production_qc where upper(result) in ('FAIL','HOLD')`,
      sql`select count(*)::int c from packaging.packaging_qc where upper(overall_result) = 'FAIL'`,
      sql`select count(*)::int c from procurement.stock_requirement where status is null or upper(status) <> 'CLOSED'`,
      sql`select count(*)::int c from inventory.rm_batch_master where expiry_date is not null and expiry_date <= ${indiaDay()}::date + 30`,
    ]);
    const all = [
      { kind: 'approval', severity: 'med', title: 'Pending approvals', count: num(prPend[0]?.c) + num(poPend[0]?.c), sub: 'PRs + POs awaiting sign-off', for: ['admin', 'procurement'] },
      { kind: 'qc', severity: 'high', title: 'QC failures', count: num(qcFail[0]?.c) + num(prodQcFail[0]?.c) + num(pkgQcFail[0]?.c), sub: 'inbound · production · packaging', for: ['qc', 'packaging'] },
      { kind: 'stock', severity: 'med', title: 'Low stock / reorder', count: num(lowStock[0]?.c), sub: 'open stock requirements', for: ['procurement', 'warehouse'] },
      { kind: 'expiry', severity: 'high', title: 'Expiry warnings', count: num(expiring[0]?.c), sub: 'RM batches expiring within 30 days', for: ['warehouse', 'receiving'] },
    ];
    // The produce counts read lane-produce tables (2026-09-29-produce.sql); if the migration has not
    // reached this database yet, the rest of the bell still answers.
    all.push(...(await this.produceAlerts().catch(() => [])));
    all.push(...(await this.floorAlerts().catch(() => [])));
    const alerts = all
      .filter((a) => a.count > 0 && (isOwner || a.for.some((r) => roles.has(r))))
      .map(({ for: _f, ...a }) => a);
    return { alerts, total: alerts.reduce((s, a) => s + a.count, 0) };
  }

  /**
   * The hand-offs inside the factory: a batch that has left one station and waits for the next one's person.
   * Their home screen said "Nothing needs action" while the batch stood there, because "My work" counted
   * orders, failures and shelves only. Counts, never a batch or a material.
   */
  private async floorAlerts(): Promise<Array<{ kind: string; severity: string; title: string; count: number; sub: string; for: string[] }>> {
    const [c] = await this.sql`
      with last as (
        select distinct on (oil_batch_id) oil_batch_id, coalesce(stage, 'QC1') as stage, decision from quality.batch_qc_round order by oil_batch_id, round_no desc
      ), live as (
        select ob.oil_batch_id, upper(coalesce(ob.status, 'ACTIVE')) as status, last.stage, last.decision
          from production.oil_batch_master ob left join last on last.oil_batch_id = ob.oil_batch_id
         where upper(coalesce(ob.status, 'ACTIVE')) not in ('FAILED', 'HOLD', 'REJECTED', 'CLOSED')
      )
      select (select count(*) from quality.qc_inspections where rm_batch_id is not null and upper(coalesce(overall_result, 'PENDING')) = 'PENDING')::int as to_test,
             (select count(*) from live join production.floor_blend b on b.oil_batch_id = live.oil_batch_id and b.ended_at is not null where live.decision is null)::int as to_qc1,
             (select count(*) from live where stage = 'QC1' and decision = 'APPROVE' and status = 'ACTIVE'
                and not exists (select 1 from production.maceration_run m where m.oil_batch_id = live.oil_batch_id))::int as to_macerate,
             (select count(*) from live join production.maceration_run m on m.oil_batch_id = live.oil_batch_id and m.status = 'MACERATING' where live.stage = 'QC1'
                and (m.early_release_at is not null or m.started_at + make_interval(days => m.min_days + m.extend_days) <= now()))::int as to_qc2,
             (select count(*) from live where stage = 'QC2' and decision = 'APPROVE'
                and not exists (select 1 from packaging.package_order p where p.oil_batch_id = live.oil_batch_id and upper(coalesce(p.status, '')) <> 'CANCELLED'))::int as to_pack,
             (select count(*) from packaging.package_order p where upper(coalesce(p.status, '')) in ('MATERIALS_ISSUED', 'IN_PROGRESS')
                and not exists (select 1 from packaging.filling_session s where s.package_order_id = p.package_order_id and s.session_end_dt is not null))::int as to_fill,
             (select count(*) from packaging.package_order p where upper(coalesce(p.status, 'DRAFT')) = 'DRAFT')::int as to_issue,
             (select count(*) from inventory.inventory_batch i join inventory.rm_batch_master r on r.rm_batch_id = i.rm_batch_id
               where i.quantity_on_hand > 0 and i.storage_location_id is null and inventory.rm_lot_qc_result(r.rm_batch_id) in ('ACCEPT', 'PASS', 'LEGACY_RELEASE'))::int as to_shelve`;
    return [
      { kind: 'test', severity: 'med', title: 'Lots to test', count: num(c?.to_test), sub: 'received, waiting for incoming QC', for: ['qc'] },
      { kind: 'rawputaway', severity: 'med', title: 'Raw lots to put away', count: num(c?.to_shelve), sub: 'passed testing, no bin on file: scan the bin and print the lot label', for: ['warehouse'] },
      { kind: 'batchqc', severity: 'med', title: 'Batches for QC 1', count: num(c?.to_qc1), sub: 'blended, with a READY FOR QC label', for: ['qc'] },
      { kind: 'macerate', severity: 'med', title: 'Batches to macerate', count: num(c?.to_macerate), sub: 'passed QC 1: start maturation', for: ['compounding', 'production'] },
      { kind: 'batchqc', severity: 'med', title: 'Batches for QC 2', count: num(c?.to_qc2), sub: 'maceration is done', for: ['qc'] },
      { kind: 'pack', severity: 'med', title: 'Batches to pack', count: num(c?.to_pack), sub: 'passed QC 2, no packing order yet', for: ['packaging'] },
      { kind: 'pack', severity: 'med', title: 'Packing orders to start', count: num(c?.to_issue), sub: 'materials not issued yet, so filling cannot begin', for: ['packaging'] },
      { kind: 'fill', severity: 'med', title: 'Orders to fill', count: num(c?.to_fill), sub: 'materials issued, filling not finished', for: ['filling'] },
    ];
  }

  /**
   * Lane produce (owner requirement 2026-09-29): "alerts to PRODUCE" in every console's bell —
   * high-value and overdue requirements still to make, products blocked for want of an approved
   * formula, batches that failed QC (labelling blocked), and the put-aways / picks waiting at the
   * shelves. Live counts; the toast/sound feed is GET /v1/produce/alerts.
   */
  private async produceAlerts(): Promise<Array<{ kind: string; severity: string; title: string; count: number; sub: string; for: string[] }>> {
    const sql = this.sql;
    const factory = ['production', 'compounding', 'qc', 'packaging', 'warehouse', 'filling'];
    const [open] = await sql`
      select count(*) filter (where (r.priority_reason = 'high_value' or r.order_value_inr >= 25000) and r.production_order_id is null)::int as high_value,
             count(*) filter (where r.needed_by < now() and not exists (
               select 1 from production.oil_batch_master b join packaging.package_order po on po.oil_batch_id = b.oil_batch_id
                 join packaging.finished_good_batch_master f on f.package_order_id = po.package_order_id
                 join location.fg_bin_stock st on st.finished_good_batch_id = f.finished_good_batch_id and st.qty > 0
                where b.production_order_id = r.production_order_id))::int as overdue,
             count(*) filter (where r.production_order_id is null and r.produce_block_reason is not null)::int as blocked
        from bridge.production_requirement r
       where r.lifecycle_status = 'ACCEPTED'`;
    const [coa] = await sql`select count(*) filter (where status = 'REJECTED' or (status = 'TESTED' and overall_result = 'FAIL'))::int as failed from production.batch_coa`;
    const [shelf] = await sql`
      select count(*) filter (where kind = 'PUTAWAY')::int as putaway, count(*) filter (where kind = 'PICK')::int as pick
        from location.shelf_task where status = 'OPEN'`;
    return [
      { kind: 'produce', severity: 'high', title: 'High-value orders to produce', count: num(open?.high_value), sub: 'sales orders of ₹25,000+ not yet planned', for: factory },
      { kind: 'produce', severity: 'high', title: 'Overdue to produce', count: num(open?.overdue), sub: 'past their need-by date, not yet on a shelf', for: factory },
      { kind: 'formula', severity: 'high', title: 'Blocked: no approved formula', count: num(open?.blocked), sub: 'a formulator must seal and approve one', for: ['production', 'formulator', 'vault_approver'] },
      { kind: 'coa', severity: 'high', title: 'Batches failed QC', count: num(coa?.failed), sub: 'labelling is blocked until a re-test passes', for: ['qc', 'production', 'packaging'] },
      { kind: 'putaway', severity: 'med', title: 'Awaiting put-away', count: num(shelf?.putaway), sub: 'released finished goods to shelve', for: ['warehouse', 'packaging'] },
      { kind: 'pick', severity: 'med', title: 'Awaiting pick', count: num(shelf?.pick), sub: 'picks for sales orders at the shelves', for: ['warehouse', 'sales'] },
    ];
  }

  /** The email-notification log (what the worker generated/dispatched). Owner-gated at the route. */
  async notifications(limit = 50): Promise<{ items: unknown[]; nextCursor: null }> {
    const rows = await this.sql.unsafe(
      `select notification_log_id as "notificationLogId", event_type as "eventType", recipient,
              subject, status, created_dt as "createdDt"
       from platform.notification_log order by created_dt desc limit ${Math.min(Math.max(1, limit), 200)}`,
    );
    return { items: rows, nextCursor: null };
  }
}
