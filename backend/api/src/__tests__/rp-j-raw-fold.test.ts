/**
 * RP-J (RAW-NAME) — RawProd takes RAW OS's new RAW codes BEFORE RAW OS's migration 2080 goes live.
 *
 * RawProd holds RAC product codes (product_master.product_code, material_code, the Vault's formula
 * product links). After 2080, RAW OS writes and sends the SAME codes with the prefix RAW. Every place
 * RawProd matches one code against another compares on the folded prefix, by the pinned module's own
 * fold (packages/contracts/src/rac: sameCode, currentCode, legacyCode, racQueryAlias), never by a
 * string replace of its own. Family and number still have to agree: another product is still refused.
 *
 * The pack wrap's check is in raw-name-rp.test.ts and the browser fold's agreement with sameCode in
 * contract-guard-rac-codes.test.ts. This file holds the server search, material search, the recipe
 * import's product and formula targets, and the label's code font.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { codeNeedles } from '../search/search.service.js';
import { rankMaterials } from '../../../cluster-masterdata/src/rank-materials.ts';
import { codeTwins, sameTarget, targetKey } from '../../../cluster-formula/src/setup/recipe-target.ts';

/* search.service.ts matches each needle inside the row text normalised by this same SQL rule. */
const rowNorm = (s: string) => s.toUpperCase().replace(/[\s/.\u00b7_-]+/g, '');
const finds = (row: string, q: string) => codeNeedles(q).some((n) => rowNorm(row).includes(n));

test('RP-J search: a RAW code in any spelling finds the RAC code RawProd holds; another number does not', () => {
  for (const q of ['RAW 27 / 1150', 'RAW-27-1150', 'raw271150', 'RAW 27 / 1150 / 1K / ALIKE', 'RAC 27 / 1150']) {
    assert.ok(finds('{"product_code":"RAC 27 / 1150 / 1K / ALIKE"}', q), q);
  }
  assert.ok(finds('{"product_code":"RAW 27 / 1150"}', 'RAC 27 / 1150'), 'and an issued RAC code finds a RAW one');
  for (const q of ['RAW 27 / 1151', 'RAW-28-1150', 'raw271151']) assert.ok(!finds('{"product_code":"RAC 27 / 1150"}', q), q);
  assert.deepEqual(codeNeedles('ambergris'), [], 'a word is not a code: the ilike match alone serves it');
  assert.ok(!codeNeedles('STRAWBERRY1').includes('STRACBERRY1'), 'RAW inside a word is not a prefix');
});

test('RP-J material search: a RAW code finds the RAC material; another number is not ranked first', () => {
  const rows = [
    { materialId: 'a', materialCode: 'RAC 60 / 1032', materialName: 'RAC Ambergris', uomId: null },
    { materialId: 'b', materialCode: 'RAC 60 / 1033', materialName: 'RAC Cedarwood', uomId: null },
  ];
  const top = (q: string) => rankMaterials(rows as never, [], q, 5)[0]?.materialId;
  for (const q of ['RAW 60 / 1032', 'RAW601032', 'RAW-60-1032']) assert.equal(top(q), 'a', q);
  assert.equal(top('RAW 60 / 1033'), 'b', 'the other number finds its own material');
});

test('RP-J recipe import: a RAW product or formula code finds the RAC one the Vault holds; another number does not', () => {
  assert.ok(codeTwins('raw 27 / 1150').includes('rac 27 / 1150'));
  assert.ok(codeTwins('RAC 27 / 1150 / ALIKE').includes('raw 27 / 1150 / alike'));
  assert.deepEqual(codeTwins('blend-a1b2c3'), ['blend-a1b2c3'], 'a code of another grammar is matched exactly, as before');
  assert.ok(sameTarget('RAC 27 / 1150', 'raw 27 / 1150'));
  assert.ok(sameTarget('RAC 27 / 1150 / ALIKE', 'RAW 27 / 1150 / ALIKE'));
  assert.ok(sameTarget('BLEND-A1B2C3', 'blend-a1b2c3'), 'case-insensitive, as before');
  assert.ok(!sameTarget('RAC 27 / 1150', 'raw 27 / 1151'));
  assert.ok(!sameTarget('RAC 27 / 1150 / ALIKE', 'RAW 27 / 1150 / CLOSE'));
  assert.equal(targetKey('raw 27 / 1150 / alike'), targetKey('RAC 27 / 1150 / ALIKE'), 'the formula import groups both spellings as one formula');
  assert.notEqual(targetKey('RAW 27 / 1151 / ALIKE'), targetKey('RAC 27 / 1150 / ALIKE'));
  assert.equal(targetKey('Blend-A1'), 'BLEND-A1');
});

test('RP-J label: a RAW code prints in JetBrains Mono, as a RAC code does', () => {
  const sb: Record<string, unknown> = { Buffer };
  for (const f of ['qrcode.js', 'label-pdf-font.js', 'label-render.js']) runInNewContext(readFileSync(new URL('../../../../web/' + f, import.meta.url), 'utf8'), sb);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const LR = sb.RaLabel as any;
  const mono = (code: string) => {
    const body = LR.render(LR.build({ title: 'Ambergris Sand', lines: [['Code', code]], code: 'B-2611-0007' }, '100x50'), 'html').body.replace(/&#39;/g, "'");
    return new RegExp(`JetBrains Mono[^>]*>Code: ${code.replace(/\//g, '\\/')}<`).test(body);
  };
  assert.ok(mono('RAC 27 / 1150'));
  assert.ok(mono('RAW 27 / 1150'));
  assert.ok(!mono('DEMO-PRD-1'), 'anything else stays in Manrope');
});
