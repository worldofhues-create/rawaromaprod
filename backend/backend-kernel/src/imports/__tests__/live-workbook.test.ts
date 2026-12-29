/**
 * VAULT-SHEET — the workbook writer's painted cells and lists-from-a-range: valid to a zip tool and an XML
 * parser, readable by the importer's own reader, and absent from every workbook that does not ask for them.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { ImportEngine, readImportFile, templateXlsx, writeWorkbook, type ImportContext, type ImportKindSpec, type WorkbookSheet } from '../index.js';

const SHEETS: WorkbookSheet[] = [
  { name: 'Recipe', rows: [['Product', 'Parts'], ['A & "B" <c>', '=1+1']], lists: [
    { col: 0, rows: 500, from: { sheet: "It's a list", col: 0, count: 2 }, title: 'Product & more', prompt: 'Choose "one" <here>.' },
    { col: 1, rows: 500, from: { sheet: 'Nothing', col: 0, count: 0 }, title: 'Empty', prompt: 'x' }] },
  { name: "It's a list", rows: [['Choose', 'Code'], ['a', 'WHITE-0001'], ['b', 'BLACK-0001']], fills: [{ row: 1, col: 1, hex: '#ffffff' }, { row: 2, col: 1, hex: '#101010' }, { row: 0, col: 0, hex: 'not a colour' }] },
];
/** The parts of a zip this writer made, by name. */
function parts(b: Buffer): Map<string, string> {
  const out = new Map<string, string>();
  for (let at = 0; b.readUInt32LE(at) === 0x04034b50;) {
    const size = b.readUInt32LE(at + 18), n = b.readUInt16LE(at + 26), data = at + 30 + n;
    out.set(b.subarray(at + 30, data).toString(), inflateRawSync(b.subarray(data, data + size)).toString()); at = data + size;
  }
  return out;
}

test('a list points at a range on another sheet, a list with nothing in it is left out, and painted cells have a readable text colour and a border', () => {
  const p = parts(writeWorkbook(SHEETS)), one = p.get('xl/worksheets/sheet1.xml')!, two = p.get('xl/worksheets/sheet2.xml')!, styles = p.get('xl/styles.xml')!;
  assert.match(one, /<dataValidations count="1"><dataValidation type="list" errorStyle="warning"[^>]* sqref="A2:A501"><formula1>'It''s a list'!\$A\$2:\$A\$3<\/formula1>/);
  assert.match(one, /<\/sheetData><dataValidations/, 'after the rows, where the format wants it');
  assert.match(two, /<c r="B2" t="inlineStr" s="2">/); assert.match(two, /<c r="B3" t="inlineStr" s="3">/); assert.match(two, /<c r="A2" t="inlineStr"><is>/);
  assert.match(styles, /<fgColor rgb="FFFFFFFF"\/>.*<fgColor rgb="FF101010"\/>/);
  const xfs = [...styles.matchAll(/<xf numFmtId="0" fontId="(\d)" fillId="(\d)" borderId="1"/g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(xfs, [['2', '2'], ['3', '3']], 'dark text on white, light text on black');
  assert.match(styles, /<border><left style="thin">/);
});

test('the importer\'s own reader still reads the first sheet, and a cell that looks like a formula stays text', () => {
  assert.deepEqual(readImportFile(writeWorkbook(SHEETS)), { ok: true, format: 'xlsx', table: [['Product', 'Parts'], ['A & "B" <c>', "'=1+1"]] });
});

test('a zip tool finds no fault with it and an XML parser reads every part (where the machine has them)', (t) => {
  if (!existsSync('/usr/bin/unzip') || !existsSync('/usr/bin/xmllint')) { t.diagnostic('unzip or xmllint is not on this machine: the two checks above stand alone'); return; }
  const dir = mkdtempSync(join(tmpdir(), 'live-workbook-'));
  try {
    const file = join(dir, 'book.xlsx'); writeFileSync(file, writeWorkbook(SHEETS));
    execFileSync('/usr/bin/unzip', ['-tq', file]);
    for (const [name, text] of parts(writeWorkbook(SHEETS))) execFileSync('/usr/bin/xmllint', ['--noout', '--nonet', '-'], { input: text, stdio: ['pipe', 'pipe', 'pipe'] }), assert.ok(name);
  } finally { rmSync(dir, { recursive: true }); }
});

const SPEC: ImportKindSpec = { kind: 'things', title: 'Things', permission: 'x:t:write', mirrors: [], exampleKey: 'code', instructions: [], naturalKey: 'Code', rule: '', refuses: [],
  columns: [{ key: 'code', header: 'Code', aliases: [], required: true, help: 'h', example: 'EXAMPLE' }] };
test('only a kind that builds its own sheets gets them, only as Excel; every other template is the one it had, with no colour and no list', async () => {
  const handler = (over = {}) => ({ spec: SPEC, plan: async () => [], ...over });
  const ctx = { principal: { userId: 'u', permissions: ['x:t:write'] }, today: '2026-12-29' } as unknown as ImportContext;
  const plain = new ImportEngine({} as never, 'x', [handler()] as never), live = new ImportEngine({} as never, 'x', [handler({ templateSheets: async () => SHEETS })] as never);
  for (const f of ['xlsx', 'csv']) assert.deepEqual(await plain.templateFor('things', f, ctx), plain.template('things', f, ctx.principal));
  assert.deepEqual(await live.templateFor('things', 'csv', ctx), plain.template('things', 'csv', ctx.principal));
  assert.equal((await live.templateFor('things', 'xlsx', ctx)).base64, writeWorkbook(SHEETS).toString('base64'));
  const p = parts(templateXlsx(SPEC));
  assert.doesNotMatch([...p.values()].join(''), /dataValidation|patternType="solid"/);
  assert.match(p.get('xl/styles.xml')!, /<fonts count="2">.*<fills count="2">.*<borders count="1">.*<cellXfs count="2">/);
});
