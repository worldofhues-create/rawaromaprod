/**
 * PROD-A-4 — floor codes, lot barcodes and scan-resolve (production-floor plan §3, §12.2).
 *
 *   Family colours  The admin's ingredient family -> colour table (citrus = yellow …). A family's
 *                   colour cannot be changed once codes are printed under it: every label in the
 *                   rack would then say the wrong colour.
 *   Floor codes     One per material: the family colour + a RANDOM number inside the family
 *                   (YELLOW-0417). Random, not alphabetical or by CAS, so the code says nothing
 *                   beyond the family. Every label prints the colour NAME and its initial too, so
 *                   colour is never the only signal (colour-blind safety).
 *   Lot barcodes    The payload printed on a raw lot is only an opaque id (L-7Q3K9XA): no name, no
 *                   CAS, no percentage. It means nothing off this system.
 *   Scan-resolve    A scan is answered under the scanner's own permissions. The floor sees floor
 *                   code, colour, bin, lot, quantity left, expiry and the hazard line; only a holder
 *                   of masterdata:material:reveal also gets the real material.
 *
 * Hazard: no raw-material classification is sourced on this box yet, so every lot answers
 * "Classification pending: handle as hazardous". It never prints a pictogram it does not hold.
 */
import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import type { Sql, TransactionSql } from 'postgres';
import { indiaDay, PG_CLIENT, writeWorkbook, XLSX_MIME, type AuthPrincipal, type ImportDownload } from '@core/backend-kernel';
import { massFactorMg } from '@core/data-kernel';
import { codeListSheets, codeText, type CodeListRow, type FamilyRow } from './code-list.js';
import { scanCode } from './scan-code.js';
import { receiptReasonsOf } from '../prodfloor/receipt-reasons.js';

export const REVEAL = 'masterdata:material:reveal';
export const HAZARD_PENDING = 'Classification pending: handle as hazardous';
/** Crockford base32 without I, L, O, U: nothing a person can misread off a smudged label. */
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const LOT_BARCODE_RE = /^L-[0-9A-HJKMNP-TV-Z]{7}$/;

export interface FamilyInput {
  familyCode: string;
  familyName: string;
  colourName: string;
  colourHex: string;
  initial?: string;
}

export interface FloorCode {
  materialId: string;
  code: string;
  familyCode: string;
  colourName: string;
  colourHex: string;
  initial: string;
  number: number;
}

/** Stored quantity → integer mg, when its unit is a mass unit we know. null otherwise (never a guess). */
export function qtyToMg(qty: string | number | null, uomCode: string | null): number | null {
  if (qty === null || qty === undefined || qty === '') return null;
  const factor = massFactorMg(uomCode);
  if (factor === null) return null;
  // numeric(18,4) text: exact decimal → mg without float drift.
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(String(qty).trim());
  if (!m) return null;
  const frac = (m[3] ?? '').padEnd(4, '0').slice(0, 4);
  const tenThousandths = BigInt(m[2]!) * 10000n + BigInt(frac);
  const mg = (tenThousandths * BigInt(factor)) / 10000n;
  return Number(m[1] === '-' ? -mg : mg);
}

export { codeText };

@Injectable()
export class FloorCodeService {
  /** Injectable for tests: the 7 barcode characters. (STK-19: floor-code numbers are issued in order, not drawn.) */
  drawBarcode: () => string = () => {
    const b = randomBytes(7);
    let s = '';
    for (let i = 0; i < 7; i++) s += CROCKFORD[b[i]! % 32];
    return `L-${s}`;
  };

  constructor(@Inject(PG_CLIENT) private readonly sql: Sql) {}

  async families() {
    return this.sql`
      select f.family_code as "familyCode", f.family_name as "familyName", f.colour_name as "colourName", f.colour_hex as "colourHex",
             f.initial, f.updated_by as "updatedBy", f.updated_dt::text as "updatedDt",
             (select count(*)::int from masterdata.floor_code c where c.family_code = f.family_code) as "codes"
        from masterdata.floor_family_colour f order by f.family_code`;
  }

  /** Every material on file with its floor code and colour, and whether the shop's catalogue filed it. */
  async codeRows(): Promise<CodeListRow[]> {
    return this.sql<CodeListRow[]>`
      select m.material_code as "materialCode", m.material_name as "materialName", u.uom_code as unit, m.status,
             f.family_name as "familyName", f.colour_name as "colourName", f.colour_hex as "colourHex", c.number,
             exists (select 1 from bridge.catalogue_item i where i.material_id = m.material_id and i.material_owned) as "shopProduct"
        from masterdata.material m
        left join platform.uom_master u on u.uom_id = m.uom_id
        left join masterdata.floor_code c on c.material_id = m.material_id
        left join masterdata.floor_family_colour f on f.family_code = c.family_code`;
  }

  /** The codes and the colour table, as a workbook. */
  async codeList(): Promise<ImportDownload> {
    const rows = await this.codeRows();
    const families = (await this.families()) as unknown as FamilyRow[];
    return { fileName: 'ingredient-codes-and-colours.xlsx', mime: XLSX_MIME, base64: writeWorkbook(codeListSheets(rows, families)).toString('base64') };
  }

  async setFamily(input: FamilyInput, principal: AuthPrincipal) {
    const familyCode = String(input.familyCode ?? '').trim().toLowerCase().replace(/[^a-z0-9_]+/g, '_');
    const familyName = String(input.familyName ?? '').trim();
    const colourName = String(input.colourName ?? '').trim();
    const colourHex = String(input.colourHex ?? '').trim();
    if (!familyCode || !familyName) throw new BadRequestException('Give the family a code and a name.');
    if (!/^[A-Za-z]+$/.test(colourName)) throw new BadRequestException('The colour needs a plain name in letters (e.g. Yellow): it is printed on every label.');
    if (!/^#[0-9A-Fa-f]{6}$/.test(colourHex)) throw new BadRequestException('The colour needs a hex value like #E8C547.');
    const initial = String(input.initial ?? colourName.charAt(0)).trim().toUpperCase();
    if (!/^[A-Z]$/.test(initial)) throw new BadRequestException('The initial is one letter.');
    const [existing] = await this.sql<{ colour_name: string; colour_hex: string; codes: number }[]>`
      select colour_name, colour_hex, (select count(*)::int from masterdata.floor_code c where c.family_code = f.family_code) as codes
        from masterdata.floor_family_colour f where family_code = ${familyCode}`;
    if (existing && existing.codes > 0 && (existing.colour_name.toLowerCase() !== colourName.toLowerCase() || existing.colour_hex.toLowerCase() !== colourHex.toLowerCase())) {
      throw new ConflictException(`${existing.codes} code(s) are already printed as ${existing.colour_name}. Changing the colour would make those labels wrong; add a new family instead.`);
    }
    try {
      await this.sql`
        insert into masterdata.floor_family_colour (family_code, family_name, colour_name, colour_hex, initial, updated_by)
        values (${familyCode}, ${familyName}, ${colourName}, ${colourHex.toUpperCase()}, ${initial}, ${principal.userId})
        on conflict (family_code) do update set family_name = excluded.family_name, colour_name = excluded.colour_name,
          colour_hex = excluded.colour_hex, initial = excluded.initial, updated_by = excluded.updated_by, updated_dt = now()`;
    } catch (e) {
      if ((e as { code?: string }).code === '23505') throw new ConflictException(`Another family is already ${colourName}. Each family needs its own colour.`);
      throw e;
    }
    return { familyCode, familyName, colourName, colourHex: colourHex.toUpperCase(), initial };
  }

  async codeFor(materialId: string): Promise<FloorCode | null> {
    const [r] = await this.sql<{ family_code: string; number: number; colour_name: string; colour_hex: string; initial: string }[]>`
      select c.family_code, c.number, f.colour_name, f.colour_hex, f.initial
        from masterdata.floor_code c join masterdata.floor_family_colour f on f.family_code = c.family_code
       where c.material_id = ${materialId}`;
    if (!r) return null;
    return { materialId, code: codeText(r.colour_name, r.number), familyCode: r.family_code, colourName: r.colour_name, colourHex: r.colour_hex, initial: r.initial, number: r.number };
  }

  /**
   * File a material under a family: the family's next number, in order. Idempotent.
   * STOCK-FIX-RP (STK-19): numbers were drawn at random from 1 to 9999, so a family's codes read in no
   * order and a person could not tell which came first or find a gap. The family row is locked while
   * its next number is taken, so two assigns in one family cannot take the same number.
   */
  async assignCode(materialId: string, familyCode: string, principal: AuthPrincipal): Promise<FloorCode> {
    const have = await this.codeFor(materialId);
    if (have) {
      if (have.familyCode !== familyCode) throw new ConflictException(`This material is already ${have.code}. A code is never re-issued under another family.`);
      return have;
    }
    const [mat] = await this.sql`select 1 from masterdata.material where material_id = ${materialId}`;
    if (!mat) throw new NotFoundException('No such material.');
    await this.sql.begin((tx) => this.assignCodeTx(tx, materialId, familyCode, principal.userId));
    const out = await this.codeFor(materialId);
    if (!out || out.familyCode !== familyCode) throw new ConflictException(`This material is already ${out?.code ?? 'coded'}. A code is never re-issued under another family.`);
    return out;
  }

  /** The in-transaction half of assignCode (the material import files many in one transaction). */
  async assignCodeTx(tx: TransactionSql, materialId: string, familyCode: string, userId: string): Promise<void> {
    const [fam] = await tx`select 1 from masterdata.floor_family_colour where family_code = ${familyCode} for update`;
    if (!fam) throw new NotFoundException(`No family "${familyCode}". Add it to the colour table first.`);
    const [mine] = await tx`select 1 from masterdata.floor_code where material_id = ${materialId}`;
    if (mine) return; // a concurrent assign for the same material won
    const [next] = await tx<{ n: number }[]>`select coalesce(max(number), 0)::int + 1 as n from masterdata.floor_code where family_code = ${familyCode}`;
    const n = next?.n ?? 1;
    if (n > 9999) throw new ConflictException('This family has no free numbers left.');
    await tx`insert into masterdata.floor_code (material_id, family_code, number, created_by) values (${materialId}, ${familyCode}, ${n}, ${userId})`;
  }

  /** The opaque barcode for a lot, minted once. */
  async lotBarcode(inventoryBatchId: string, principal: AuthPrincipal | null): Promise<string> {
    const [have] = await this.sql<{ barcode: string }[]>`select barcode from inventory.lot_barcode where inventory_batch_id = ${inventoryBatchId}`;
    if (have) return have.barcode;
    const [lot] = await this.sql`select 1 from inventory.inventory_batch where inventory_batch_id = ${inventoryBatchId}`;
    if (!lot) throw new NotFoundException('No such lot.');
    for (let attempt = 0; attempt < 20; attempt++) {
      const code = this.drawBarcode();
      const rows = await this.sql`insert into inventory.lot_barcode (barcode, inventory_batch_id, created_by)
        values (${code}, ${inventoryBatchId}, ${principal?.userId ?? 'system'}) on conflict do nothing returning barcode`;
      if (rows.length) return code;
      const [again] = await this.sql<{ barcode: string }[]>`select barcode from inventory.lot_barcode where inventory_batch_id = ${inventoryBatchId}`;
      if (again) return again.barcode;
    }
    throw new ConflictException('Could not mint a lot barcode. Try again.');
  }

  /** Scan a lot label. Answered under the scanner's permissions. */
  async resolve(raw: string, principal: AuthPrincipal) {
    const barcode = scanCode(raw).toUpperCase(); // SCAN-3: ]Q1 / ]C0 prefixes and suffixes off
    if (!LOT_BARCODE_RE.test(barcode)) throw new BadRequestException('That is not a lot label. Lot labels read L- and seven characters.');
    const [r] = await this.sql<{
      inventory_batch_id: string; material_id: string | null; qty: string | null; uom_code: string | null; batch_number: string | null;
      expiry_date: string | null; bin_code: string | null; qc: string | null; rm_batch_id: string | null; material_name: string | null; material_code: string | null;
      legacy: Record<string, unknown> | null; supplier_lot_ref: string | null; certificate_ref: string | null; grn_number: string | null;
      supplier_lot_ref_absent_reason: string | null; certificate_ref_absent_reason: string | null;
    }[]>`
      select ib.inventory_batch_id::text, ib.material_id::text, ib.quantity_on_hand::text as qty, u.uom_code, rb.batch_number,
             rb.expiry_date::text, b.bin_code, qc.overall_result as qc, ib.rm_batch_id::text, m.material_name, m.material_code,
             inventory.rm_lot_legacy_release(ib.rm_batch_id) as legacy,
             rb.supplier_lot_ref, rb.certificate_ref, gm.grn_number, rr.supplier_lot_ref_absent_reason, rr.certificate_ref_absent_reason
        from inventory.lot_barcode lb
        join inventory.inventory_batch ib on ib.inventory_batch_id = lb.inventory_batch_id
        left join inventory.rm_batch_master rb on rb.rm_batch_id = ib.rm_batch_id
        left join inventory.grn_items gi on gi.grn_item_id = rb.grn_item_id
        left join inventory.grn_master gm on gm.grn_id = gi.grn_id
        left join platform.uom_master u on u.uom_id = ib.uom_id
        left join location.bin_master b on b.bin_id = ib.storage_location_id
        left join masterdata.material m on m.material_id = ib.material_id
        left join lateral (select inventory.rm_lot_qc_result(ib.rm_batch_id) as overall_result) qc on true
        left join lateral (${receiptReasonsOf(this.sql)}) rr on true
       where lb.barcode = ${barcode}`;
    if (!r) throw new NotFoundException('This lot label is not known here.');
    const fc = r.material_id ? await this.codeFor(r.material_id) : null;
    const today = indiaDay(); // REV-7: a lot expiring today in India is not usable at 01:00
    const expired = !!r.expiry_date && r.expiry_date < today;
    const released = !!r.rm_batch_id && ['ACCEPT', 'PASS', 'LEGACY_RELEASE'].includes(String(r.qc ?? '').toUpperCase());
    // FLOOR-QC-IN-1 / FLOOR-TEMP-1: a released lot on hold (recall, temperature excursion) read RELEASED
    // and pickable here while the pick station refused it. The hold and its reason are the answer.
    const [hold] = r.rm_batch_id ? await this.sql<{ reason: string; source: string }[]>`
      select reason, source from inventory.lot_hold where subject_type = 'RM_LOT' and subject_id = ${r.rm_batch_id} and released_dt is null` : [];
    const out: Record<string, unknown> = {
      kind: 'lot',
      barcode,
      inventoryBatchId: r.inventory_batch_id,
      floorCode: fc?.code ?? null,
      colourName: fc?.colourName ?? null,
      colourHex: fc?.colourHex ?? null,
      initial: fc?.initial ?? null,
      bin: r.bin_code,
      lot: r.batch_number,
      quantityLeftMg: qtyToMg(r.qty, r.uom_code),
      quantityLeft: r.qty === null ? null : `${r.qty} ${r.uom_code ?? ''}`.trim(),
      expiry: r.expiry_date,
      expired,
      pickable: released && !hold && !expired && Number(r.qty ?? 0) > 0,
      status: expired ? 'EXPIRED' : hold ? 'ON_HOLD' : released ? 'RELEASED' : 'QUARANTINE',
      holdReason: hold?.reason ?? null,
      // FLOOR-QC-IN-1-LEGACY: released by QC before the sample rule -- the badge, with the original release
      // date and releaser from the record it was taken from. Null for every other lot, and once a newer
      // inspection is QC's word.
      legacyRelease: released && String(r.qc).toUpperCase() === 'LEGACY_RELEASE' ? r.legacy : null,
      hazard: HAZARD_PENDING,
      // C25e: what came with the lot at goods receipt, as captured there: the supplier's own lot reference
      // and the reference of the supplier's certificate of analysis. Null means none was recorded at the
      // GRN, said as such on the screen; never filled in from anything else.
      supplierLot: r.supplier_lot_ref ?? null,
      supplierCoa: r.certificate_ref ?? null,
      // FA-1b: the receiver's words for why there is none (a CoA owed by the vendor reads as such), or null.
      supplierLotAbsentReason: r.supplier_lot_ref ? null : (r.supplier_lot_ref_absent_reason ?? null),
      supplierCoaAbsentReason: r.certificate_ref ? null : (r.certificate_ref_absent_reason ?? null),
      grn: r.grn_number ?? null,
    };
    // FLOOR-1 (R8): a child lot names the lot it was split from (or came back from the verifier as).
    const [split] = await this.sql<{ parent: string | null; kind: string }[]>`
      select plb.barcode as parent, ls.kind from inventory.lot_split ls
        left join inventory.lot_barcode plb on plb.inventory_batch_id = ls.parent_inventory_batch_id
       where ls.child_inventory_batch_id = ${r.inventory_batch_id}`;
    out.splitFrom = split?.parent ?? null;
    out.splitKind = split?.kind ?? null;
    if ((principal.permissions ?? []).includes(REVEAL)) {
      out.materialId = r.material_id;
      out.materialName = r.material_name;
      out.materialCode = r.material_code;
    }
    return out;
  }
}
