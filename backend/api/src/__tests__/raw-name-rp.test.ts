/**
 * RAW-NAME, RawProd's side (owner, 20 Dec 2026): the company is "Research-led Aroma Works" (RAW), was
 * "Raw Aroma Chem" (also typed "Raw Aromachem", "RAW AROMA CHEM"); the staff system is "RAW OS", was
 * "RAC OS"; RAC becomes RAW in product codes for anything NEW. Anything already issued stays as issued
 * and keeps resolving. User-facing text only; internal identifiers stay. "Alembic" never shows.
 *
 * Bridge crossing guarded here: RAW OS sends product and variant codes beside the SKU (display, pack
 * wrap, Vault version names). From the release RAW OS issues RAW codes; RawProd must take both forms.
 * Before, the pack wrap refused "RAW 27 / 1150" as "No RAC product code", so every new product's pack
 * would have been unprintable at fill.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const read = (p: string) => readFileSync(join(root, p), 'utf8');
/** Code the user never reads (comments) removed, so only text that can reach a screen is checked. */
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/<!--[\s\S]*?-->/g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s\/\/ .*$/gm, '');
const OLD = /Raw Aroma ?Chem|RAW AROMA ?CHEM|Raw Aromachem|RAW Aromachem|RAW AROMACHEM|RAC OS/;

const WEB = ['web/shell.js', 'web/ws-floor-ops.js', 'web/ws-floord.js', 'web/ws-floorb.js', 'web/ws-mfg.js', 'web/ws-produce.js', 'web/doc-format.js',
  'web/rac-preload.js', 'web/index.html', 'web/pair.html', 'web/manifest.webmanifest',
  'web-platform/platform.js', 'web-platform/rac-preload.js', 'web-platform/index.html', 'web-platform/manifest.webmanifest',
  'web-vault/vault.js', 'web-vault/rac-preload.js', 'web-vault/index.html', 'web-vault/manifest.webmanifest'];

test('RAW-NAME: no console page, title, manifest or sign-in says the old company or staff-system name', () => {
  for (const f of WEB) assert.doesNotMatch(strip(read(f)), OLD, f);
});

test('RAW-NAME: the top bars, sign-in cards and welcome name Research-led Aroma Works and RAW OS', () => {
  const shell = read('web/shell.js'), plat = read('web-platform/platform.js'), vault = read('web-vault/vault.js');
  assert.match(shell, /RawProd<i>·<\/i>Research-led Aroma Works/);
  assert.match(plat, /'RawProd', h\('i', \{\}, \['·'\]\), 'Research-led Aroma Works'/);
  for (const s of [shell, plat, vault]) assert.match(s, /RAW OS sign-in/);
  assert.match(read('web/rac-preload.js'), /'Research-led Aroma Works'/);
  assert.match(read('web/brand-marks.js'), /name: 'Research-led Aroma Works'/); // REBRAND-2: doc-format.js reads it from the one brand source
});

const BACKEND = ['backend/backend-kernel/src/decorators/no-relay.decorator.ts', 'backend/api/src/notify/email-notifier.service.ts',
  'backend/api/src/platform-ops/platform-reads.service.ts', 'backend/api/src/floor-ops/packing.service.ts', 'backend/api/src/floor-ops/factory-returns.service.ts',
  'backend/api/src/floor-ops/blend.service.ts', 'backend/api/src/floor-ops/print.service.ts', 'backend/api/src/floor-ops/logistics.service.ts',
  'backend/api/src/floor/mixer-attendance.ts', 'backend/api/src/aria/aria-bridge.service.ts', 'backend/api/src/prodfloor/lot-trace.service.ts',
  'backend/cluster-production/src/produce/produce-queue.service.ts', 'backend/cluster-org/src/auth/auth.service.ts'];

test('RAW-NAME: server messages, emails and NEW label templates carry the new names', () => {
  for (const f of BACKEND) assert.doesNotMatch(strip(read(f)), OLD, f);
  assert.match(read('backend/api/src/floor-ops/packing.service.ts'), /export const BRAND = 'RESEARCH-LED AROMA WORKS';/);
  for (const f of ['factory-returns.service.ts', 'blend.service.ts', 'print.service.ts']) assert.match(read('backend/api/src/floor-ops/' + f), /brand: 'RESEARCH-LED AROMA WORKS'/, f);
});

test('RAW-NAME: no user-facing server message says ALEMBIC', () => {
  const said = [
    ['backend/api/src/bridge/importer.service.ts', /'an ALEMBIC order'|: ALEMBIC goods receipt|'cancelled by ALEMBIC'/],
    ['backend/api/src/planning/cover.service.ts', /No ALEMBIC order/],
    ['backend/cluster-production/src/planning/planning.service.ts', /An ALEMBIC requirement/],
    ['backend/api/src/factory-setup/catalogue.service.ts', /another ALEMBIC product|From the ALEMBIC catalogue/],
    ['backend/backend-kernel/src/events/continuity.ts', /recorded for ALEMBIC/],
    ['backend/api/src/prodfloor/reference-standard.service.ts', /recorded for ALEMBIC/],
    ['backend/cluster-org/src/auth/auth.service.ts', /sign-in via ALEMBIC/],
  ] as const;
  for (const [f, re] of said) assert.doesNotMatch(read(f), re, f);
});

const sb: Record<string, unknown> = { Buffer };
for (const f of ['qrcode.js', 'label-pdf-font.js', 'brand-marks.js', 'pack-art.js', 'label-render.js', 'rac-code.js', 'shell-fluke.js']) runInNewContext(read('web/' + f), sb);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const SF = sb.ShellFluke as any; const RC = sb.RacCode as any;

test('RAW-NAME bridge crossing: a NEW RAW code and an ISSUED RAC code both read on the floor', () => {
  assert.equal(RC.line('RAW 27 / 1150', 'RAW 27 / 1150 / 1K / ALIKE'), 'RAW 27 / 1150 · 1K · ALIKE 90%');
  assert.equal(RC.line('RAC 27 / 1150', 'RAC 27 / 1150 / 1K / ALIKE'), 'RAC 27 / 1150 · 1K · ALIKE 90%', 'issued codes unchanged');
  assert.equal(RC.version('RAW 27 / 1150 / ALIKE', 3), 'RAW 27 / 1150 / ALIKE / F3');
  assert.equal(RC.spec('RAW 27 / 1150', 2), 'RAW 27 / 1150 · spec v2');
  assert.equal(RC.parse('RAW 27 / 1150 / 1K / ALIKE').product, 'RAW 27 / 1150');
  assert.equal(RC.parse('RAX 27 / 1150'), null, 'only the two house prefixes');
});

const FULL = {
  productName: 'Ambergris Sand', accords: ['Amber'], productCode: 'RAW 27 / 1150', variantCode: 'RAW 27 / 1150 / 1K / ALIKE',
  genericName: 'Fragrance compound', packSize: '1 kg', netQuantity: { value: '1', unit: 'kg' },
  batch: { lotCode: 'L-7Q3K9XA', manufacturingDate: '2026-11-04', useByDate: '2028-11-03' },
  mrp: { rupees: '4,250.00', inclusiveOfAllTaxes: true, source: 'server-quote' },
  sds: { source: 'SDS rev 3', pictograms: ['GHS02'], signalWord: 'Warning', precautionary: 'Keep away from heat.', hazardStatements: 'H226', allergens: [], flammable: true },
  ifra: { onFile: true, certificateNo: 'C-1', amendment: '51st' },
  seller: { name: 'Research-led Aroma Works', address: '2 Shri Nagar Main, Indore, Madhya Pradesh', pin: '452018', consumerCarePhone: '+91 99810 37630', consumerCareEmail: 'care@house.in' },
};

test('RAW-NAME bridge crossing: the pack wrap takes a RAW code (was refused) and still takes an issued RAC code', () => {
  const codes = (f: unknown) => SF.compose(f).problems.map((p: { code: string }) => p.code);
  assert.ok(!codes(FULL).includes('code'), 'a RAW product code is a house code');
  const m = SF.compose(FULL).model;
  assert.equal(m.codeHead, 'RAW 27');
  assert.equal(SF.smallContent(SF.compose(FULL), { mode: 'production' }).brand, 'RESEARCH-LED AROMA WORKS', 'the house brand, which prints as the RAW logo (REBRAND-2)');
  assert.ok(!codes({ ...FULL, productCode: 'RAC 27 / 1150', variantCode: 'RAC 27 / 1150 / 1K / ALIKE' }).includes('code'));
  assert.equal(SF.compose({ ...FULL, productCode: 'RAC 27 / 1150', variantCode: 'RAC 27 / 1150 / 1K / ALIKE' }).model.codeHead, 'RAC 27');
  /* RP-J (RAW-NAME): RawProd still holds RAC product codes, and after RAW OS migration 2080 it is sent the RAW
     pack codes of those same products. The prefix is folded (RAC and RAW are one code, sameCode); the family and
     number still have to agree. This line asserted the opposite before RP-J ("the prefixes must agree"), which
     would have made every pack of every existing product unprintable at fill the day 2080 ran. */
  assert.ok(!codes({ ...FULL, productCode: 'RAC 27 / 1150' }).includes('code'), 'a RAW pack under its RAC product is accepted');
  assert.ok(!codes({ ...FULL, productCode: 'RAW 27 / 1150', variantCode: 'RAC 27 / 1150 / 1K / ALIKE' }).includes('code'), 'and an issued RAC pack under a RAW product');
  assert.ok(codes({ ...FULL, productCode: 'RAC 27 / 1151' }).includes('code'), 'a RAW pack of ANOTHER product number is still refused');
  assert.ok(codes({ ...FULL, productCode: 'RAC 28 / 1150' }).includes('code'), 'and of another family');
});

test('RAW-NAME bridge crossing: the Vault names a RAW formula version F{n}, as it does a RAC one', () => {
  const v = read('web-vault/vault.js');
  assert.match(v, /\/\^RA\[CW\] \\d\{2\} \\\/ \\d\{4\} \\\/ \(RESEMBLE\|ALIKE\|CLOSE\)\$\//);
});
