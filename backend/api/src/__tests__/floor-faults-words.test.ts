/* FLOOR-FAULTS: the sheets staff download and fill describe themselves in plain words. Every import kind (the factory's and
 * the Vault's): no "Create only.", and no name from the database (product_code) in what a person reads. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as kinds from '../imports/kind-specs.js';
import { FORMULAS } from '../../../cluster-formula/src/imports/formula-import.kind.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../../..');
type Spec = { kind: string; rule: string; naturalKey: string; instructions: string[]; refuses: string[]; columns: Array<{ header: string; help: string }> };
const specs = [...Object.values(kinds), FORMULAS].filter((s): s is Spec & typeof FORMULAS => !!s && typeof s === 'object' && 'rule' in s && 'columns' in s);

test('no import says "Create only" or names a database field to a person', () => {
  assert.ok(specs.length >= 8, `only ${specs.length} kinds were found to check`);
  for (const s of specs) {
    const said = [s.rule, s.naturalKey, ...s.instructions, ...s.refuses, ...s.columns.flatMap((c) => [c.header, c.help])];
    for (const words of said) {
      assert.doesNotMatch(words, /create only/i, `${s.kind}: ${words}`);
      assert.doesNotMatch(words, /\b[a-z]+_[a-z]+/, `${s.kind}: ${words}`);
    }
  }
});

test('the Vault upload help names the columns as the sheet shows them', () => {
  const src = readFileSync(join(ROOT, 'web-vault/vault.js'), 'utf8');
  const help = /var RECIPE_HELP = ([\s\S]*?);\n/.exec(src)![1]! + /var IMPORT_HELP = \{([\s\S]*?)\n  \};/.exec(src)![1]!.replace(/^\s+\w+: /gm, '');
  assert.doesNotMatch(help, /\b[a-z]+_[a-z]+/);
  assert.match(help, /Product code \(or Formula code\)/);
});
