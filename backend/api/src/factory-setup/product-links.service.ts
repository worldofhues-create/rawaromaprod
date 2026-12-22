/**
 * ProductLinksService (MAP-RP-1) — RAW OS asks, over the signed catalogue endpoint, how far each
 * product has come at the factory (`op: 'links'`) and which products the factory holds (`op: 'held'`).
 * Read-only. The answer is WORDS FROM A FIXED LIST and nothing else:
 *
 *   held      the product and its factory SKU exist and are in use
 *   recipe    none      no formula is linked
 *             linked    a formula is linked; it has no approved version, or its approved version uses
 *                       an ingredient that is no longer in use
 *             approved  the Vault says there is an approved version and every ingredient is in use
 *             null      the Vault did not answer, or could not tell
 *   packing   listed    every pack of the product has a list of its bottle, cap, label and carton
 *             none      at least one pack has none (a list on 1 of 8 packs is not a list for the other 7)
 *   quality   approved | drafted (Ruh's draft waits for a person) | none
 *
 * A recipe is a formula id on this box and a yes/no from the Vault. Its name, its code, a material
 * and a percentage are never selected here, so they cannot be in the answer, a log or an error.
 */
import { Inject, Injectable, Optional } from '@nestjs/common';
import type { Sql } from 'postgres';
import { PG_CLIENT } from '@core/backend-kernel';
import { MAX_RETIRED_IDS, VaultApiClient } from '@ra/cluster-formula';

export interface ProductLinkAnswer {
  sku_code: string;
  held: boolean;
  recipe: 'none' | 'linked' | 'approved' | null;
  packing: 'none' | 'listed';
  quality: 'none' | 'drafted' | 'approved';
}

/** RAW OS waits 60 s for the whole answer; the Vault unseals each approved recipe once per restart. */
const VAULT_TIMEOUT_MS = 30_000;
const LABEL_CHUNK = 200;

@Injectable()
export class ProductLinksService {
  constructor(
    @Inject(PG_CLIENT) private readonly sql: Sql,
    @Optional() @Inject(VaultApiClient) private readonly vault?: Pick<VaultApiClient, 'formulaLabels'>,
  ) {}

  /**
   * The bulk SKU of a product (its row under `alias`, its product under p): the one RAW OS maps to. A pack SKU carries a
   * size or a net content; a product made by hand before the bridge may carry a size on its only SKU,
   * so the SKU the catalogue linked, or the one named as the product is, is bulk whatever its size.
   */
  bulk(alias: 's' | 'q') {
    const a = this.sql.unsafe(alias);
    return this.sql`((${a}.net_content_mg is null and coalesce(btrim(${a}.pack_size), '') = '') or ${a}.sku_code = p.product_code
      or exists (select 1 from bridge.catalogue_item ci where ci.product_sku_id = ${a}.product_sku_id))`;
  }

  async heldCodes(): Promise<string[]> {
    const rows = await this.sql<{ sku_code: string }[]>`
      select s.sku_code from packaging.product_sku s join packaging.product_master p on p.product_id = s.product_id
       where s.sku_code is not null and upper(coalesce(s.status, 'ACTIVE')) = 'ACTIVE' and upper(coalesce(p.status, 'ACTIVE')) = 'ACTIVE'
         and ${this.bulk('s')}
       order by s.sku_code`;
    return rows.map((r) => r.sku_code);
  }

  async links(codes: readonly string[]): Promise<ProductLinkAnswer[]> {
    const rows = await this.sql<{ sku_code: string; held: boolean; formula_id: string | null; listed: boolean; quality: ProductLinkAnswer['quality'] }[]>`
      select s.sku_code,
             upper(coalesce(s.status, 'ACTIVE')) = 'ACTIVE' and upper(coalesce(p.status, 'ACTIVE')) = 'ACTIVE' as held,
             p.formula_id::text as formula_id,
             coalesce((select bool_and(k.lines > 0) filter (where not k.bulk or not k.has_packs)
                from (select ${this.bulk('q')} as bulk,
                             bool_or(not ${this.bulk('q')}) over () as has_packs,
                             (select count(*) from packaging.packaging_bom_master b
                               where b.product_sku_id = q.product_sku_id and upper(coalesce(b.status, 'ACTIVE')) = 'ACTIVE') as lines
                        from packaging.product_sku q
                       where q.product_id = p.product_id and upper(coalesce(q.status, 'ACTIVE')) = 'ACTIVE') k), false) as listed,
             case when exists (select 1 from production.product_qc_spec x where x.product_id = p.product_id) then 'approved'
                  when exists (select 1 from production.setup_proposal sp where sp.kind = 'qc_spec' and sp.status = 'proposed' and sp.product_id = p.product_id) then 'drafted'
                  else 'none' end as quality
        from packaging.product_sku s join packaging.product_master p on p.product_id = s.product_id
       where s.sku_code = any(${[...new Set(codes)]}::text[])`;
    const by = new Map(rows.map((r) => [r.sku_code, r]));
    const recipes = await this.recipes([...new Set(rows.map((r) => r.formula_id).filter((f): f is string => !!f))]);
    return codes.map((code) => {
      const r = by.get(code);
      if (!r) return { sku_code: code, held: false, recipe: 'none', packing: 'none', quality: 'none' };
      return {
        sku_code: code, held: r.held,
        recipe: r.formula_id === null ? 'none' : recipes.get(r.formula_id) ?? null,
        packing: r.listed ? 'listed' : 'none', quality: r.quality,
      };
    });
  }

  /** Per linked formula: approved or linked, by the Vault's word. A formula not in the map is unknown. */
  async recipes(formulaIds: string[]): Promise<Map<string, 'linked' | 'approved' | null>> {
    const out = new Map<string, 'linked' | 'approved' | null>();
    if (formulaIds.length === 0 || !this.vault) return out;
    const retired = (await this.sql<{ id: string }[]>`
      select material_id::text as id from masterdata.material where upper(coalesce(status, 'ACTIVE')) <> 'ACTIVE' limit ${MAX_RETIRED_IDS + 1}`).map((r) => r.id);
    const canAsk = retired.length <= MAX_RETIRED_IDS;
    try {
      for (let i = 0; i < formulaIds.length; i += LABEL_CHUNK) {
        const ids = formulaIds.slice(i, i + LABEL_CHUNK);
        const res = await this.vault.formulaLabels(
          { formulaIds: ids, formulaVersionIds: [], ...(retired.length > 0 && canAsk ? { retiredMaterialIds: retired } : {}) }, { timeoutMs: VAULT_TIMEOUT_MS });
        const said = new Map(res.formulas.map((f) => [f.formulaId, f]));
        for (const id of ids) {
          const f = said.get(id);
          /* Nothing is out of use: the approval alone answers. Otherwise the Vault has to say so, and
             one that cannot (an older release, a recipe it could not open) is "not known", never "yes". */
          const active = retired.length === 0 ? true : f?.ingredientsActive ?? null;
          out.set(id, !f?.approvedVersion ? 'linked' : active === null ? null : active ? 'approved' : 'linked');
        }
      }
    } catch {
      /* The Vault did not answer: what it had not said stays unknown. Its message is not logged. */
    }
    return out;
  }
}
