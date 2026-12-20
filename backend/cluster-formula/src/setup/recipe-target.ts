/**
 * RP-J (RAW-NAME) — a recipe sheet's product_code / formula_code target, matched across the RAC -> RAW rename.
 *
 * The Vault holds the product and formula codes it was given (RAC 27 / 1150, RAC 27 / 1150 / ALIKE). After
 * RAW OS migration 2080 the same products are written RAW 27 / 1150, and a formulator's sheet may carry
 * either. Both are the same code: the twins come from the pinned module's currentCode / legacyCode and the
 * match is its sameCode (packages/contracts/src/rac/code.ts), never a string replace of our own. Family,
 * number and grade must still agree, and a code of any other grammar is matched exactly, as before.
 */
import { currentCode, legacyCode, sameCode } from '@core/contracts/rac';

/** The lower-cased spellings to look a typed target up by: itself, and its RAW and RAC twins when it is a house code. */
export function codeTwins(code: string): string[] {
  const up = String(code ?? '').trim().toUpperCase();
  return [...new Set([String(code ?? '').toLowerCase(), currentCode(up).toLowerCase(), (legacyCode(up) ?? up).toLowerCase()])];
}

/** One key per code across the rename (the RAC twin, by legacyCode), upper case; any other code as typed, upper case. */
export function targetKey(code: string): string {
  const up = String(code ?? '').trim().toUpperCase();
  return legacyCode(up) ?? up;
}

/** Is the code the Vault holds the one the sheet names? Case aside, and RAC and RAW as one prefix. */
export function sameTarget(held: string | null | undefined, typed: string): boolean {
  const h = String(held ?? '');
  return h.toLowerCase() === String(typed ?? '').toLowerCase() || sameCode(h, typed);
}
