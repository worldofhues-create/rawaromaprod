/**
 * SetupGapsService (MAP-RP-3, MAP-RP-4) — what a new ingredient or product still lacks before a batch
 * can use it, and each product's packing lists. Read-only, over the shared PG_CLIENT, like the setup
 * checklist it feeds; the steps themselves are the existing routes (material edit, formula setup, the
 * quality spec, POST /v1/packaging-boms and its edit).
 *
 * A recipe is said as linked or approved, by ProductLinksService's own rule. Never its code or content.
 */
import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { Sql } from 'postgres';
import { PG_CLIENT } from '@core/backend-kernel';
import { MATERIAL_GAPS_SQL, UNFINISHED } from '@ra/cluster-masterdata';
import { ProductLinksService } from './product-links.service.js';

/** The steps a product takes, in order. recipe_approval: a recipe is linked and is not approved yet. */
export type ProductStep = 'pack' | 'recipe' | 'recipe_approval' | 'spec' | 'packing_list';
export interface MaterialGapRow { materialId: string; materialCode: string | null; materialName: string | null; missing: string[] }
export interface ProductGapRow { productId: string; productCode: string | null; productName: string | null; missing: ProductStep[]; packs: number; packsListed: number; drafted: boolean; vaultAnswered: boolean }
export interface SetupGaps { materials: MaterialGapRow[]; materialTotal: number; products: ProductGapRow[]; productTotal: number }

const SHOWN = 50;

@Injectable()
export class SetupGapsService {
  constructor(@Inject(PG_CLIENT) private readonly sql: Sql, private readonly links: ProductLinksService) {}

  async gaps(o: { materials: boolean; products: boolean; productId: string | null }): Promise<SetupGaps> {
    const materials = o.materials
      ? await this.sql.unsafe<(MaterialGapRow & { total: number })[]>(
        `select m.material_id::text as "materialId", m.material_code as "materialCode", m.material_name as "materialName", ${MATERIAL_GAPS_SQL} as missing, count(*) over ()::int as total
           from masterdata.material m where m.status = '${UNFINISHED}' order by m.created_dt desc nulls last limit ${SHOWN}`)
      : [];
    const products = o.products ? await this.products(o.productId) : { rows: [], total: 0 };
    return {
      materials: materials.map(({ total: _t, ...m }) => m), materialTotal: materials[0]?.total ?? 0,
      products: products.rows, productTotal: products.total,
    };
  }

  /** Newest first: the goods just added are the ones somebody is in the middle of. */
  private async products(productId: string | null): Promise<{ rows: ProductGapRow[]; total: number }> {
    const rows = await this.sql<{ id: string; code: string | null; name: string | null; formula_id: string | null; spec: boolean; drafted: boolean; skus: number; packs: number; listed: number; total: number }[]>`
      select t.*, count(*) over ()::int as total from (
        select p.product_id::text as id, p.product_code as code, p.product_name as name, p.formula_id::text as formula_id, p.created_dt,
               exists (select 1 from production.product_qc_spec x where x.product_id = p.product_id) as spec,
               exists (select 1 from production.setup_proposal sp where sp.kind = 'qc_spec' and sp.status = 'proposed' and sp.product_id = p.product_id) as drafted,
               k.skus, k.packs, k.listed
          from packaging.product_master p
          left join lateral (${this.packCounts()}) k on true
         where upper(coalesce(p.status, 'ACTIVE')) = 'ACTIVE' and (${productId}::uuid is null or p.product_id = ${productId}::uuid)) t
       where ${productId}::uuid is not null or t.formula_id is null or not t.spec or t.skus = 0 or t.listed < t.packs
       order by t.created_dt desc nulls last limit ${SHOWN}`;
    const recipe = await this.links.recipes([...new Set(rows.map((r) => r.formula_id).filter((f): f is string => !!f))]);
    return {
      total: rows[0]?.total ?? 0,
      rows: rows.map((r) => {
        const said = r.formula_id ? recipe.get(r.formula_id) ?? null : null;
        const missing: ProductStep[] = [];
        if (r.skus === 0) missing.push('pack');
        if (!r.formula_id) missing.push('recipe'); else if (said === 'linked') missing.push('recipe_approval');
        if (!r.spec) missing.push('spec');
        if (r.skus === 0 || r.listed < r.packs) missing.push('packing_list');
        return { productId: r.id, productCode: r.code, productName: r.name, missing, packs: r.packs, packsListed: r.listed, drafted: r.drafted, vaultAnswered: !r.formula_id || said !== null };
      }),
    };
  }

  /** For product p: its SKUs in use, the packs among them (the bulk SKU counts only when it is alone,
   *  as ProductLinksService counts), and how many packs have a live list. */
  private packCounts() {
    return this.sql`
      select count(*)::int as skus, count(*) filter (where z.is_pack)::int as packs, count(*) filter (where z.is_pack and z.lines > 0)::int as listed
        from (select not ${this.links.bulk('q')} or not bool_or(not ${this.links.bulk('q')}) over () as is_pack,
                     (select count(*) from packaging.packaging_bom_master b where b.product_sku_id = q.product_sku_id and upper(coalesce(b.status, 'ACTIVE')) = 'ACTIVE') as lines
                from packaging.product_sku q where q.product_id = p.product_id and upper(coalesce(q.status, 'ACTIVE')) = 'ACTIVE') z`;
  }

  /** Every product with packs, and how many of them have a list. */
  async packingLists() {
    const items = await this.sql`
      select p.product_id::text as "productId", p.product_code as "productCode", p.product_name as "productName", k.packs, k.listed as "packsListed"
        from packaging.product_master p cross join lateral (${this.packCounts()}) k
       where upper(coalesce(p.status, 'ACTIVE')) = 'ACTIVE' and k.packs > 0
       order by (k.listed < k.packs) desc, p.product_code limit 5000`;
    return { items, nextCursor: null };
  }

  /** One product by its own code or any of its factory SKU codes: each pack with every line, live or not. */
  async packingList(code: string) {
    const [found] = await this.sql<{ id: string; code: string | null; name: string | null }[]>`
      select p.product_id::text as id, p.product_code as code, p.product_name as name from packaging.product_master p
       where upper(p.product_code) = upper(${code})
          or exists (select 1 from packaging.product_sku s where s.product_id = p.product_id and upper(s.sku_code) = upper(${code}))
       order by (upper(p.product_code) = upper(${code})) desc limit 1`;
    if (!found) throw new NotFoundException(`The factory has no product with the code ${code}.`);
    const packs = await this.sql`
      select w.id as "productSkuId", w.sku_code as "skuCode", w.pack_size as "packSize",
             coalesce((select json_agg(json_build_object('packagingBomId', b.packaging_bom_id, 'itemCode', coalesce(m.material_code, i.packaging_material_code), 'itemName', coalesce(m.material_name, i.packaging_material_name),
                                'requiredQty', b.required_qty::float8, 'status', b.status) order by b.packaging_bom_id)
                         from packaging.packaging_bom_master b left join masterdata.material m on m.material_id = b.packaging_material_id
                         left join packaging.packaging_material_master i on i.packaging_material_id = b.packaging_material_id
                        where b.product_sku_id = w.id), '[]'::json) as lines
        from (select q.product_sku_id as id, q.sku_code, q.pack_size, q.net_content_mg,
                     not ${this.links.bulk('q')} or not bool_or(not ${this.links.bulk('q')}) over () as is_pack
                from packaging.product_sku q join packaging.product_master p on p.product_id = q.product_id
               where q.product_id = ${found.id}::uuid and upper(coalesce(q.status, 'ACTIVE')) = 'ACTIVE') w
       where w.is_pack order by w.net_content_mg nulls last, w.sku_code`;
    return { productId: found.id, productCode: found.code, productName: found.name, packs };
  }
}
