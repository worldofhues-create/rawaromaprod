/** MAP-RP-3 — ws-product-setup.js is served, cached and wired, and says nothing in developer words (static;
 *  the screens are driven in e2e/specs/factory/product-setup.spec.ts). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertCacheAtLeast } from './sw-cache.js';

const read = (p: string) => readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../../..', p), 'utf8');

test('loaded after ws-formula-setup.js, cached offline, and its call is through the tunnel', () => {
  const html = read('web/index.html'), sw = read('web/sw.js'), js = read('web/ws-product-setup.js');
  assert.ok(html.indexOf('/ws-product-setup.js') > html.indexOf('/ws-formula-setup.js') && html.indexOf('/ws-formula-setup.js') > 0);
  assert.match(sw, /'\/ws-product-setup\.js'/);
  assertCacheAtLeast(sw, 'ra-shell', 177);
  assert.ok(!/\bfetch\(/.test(js));
});

test('a product\'s quality spec opens by its code; the checklist and the saved forms ask what is missing', () => {
  assert.match(read('web/ws-product-setup.js'), /openRef = \{ '\/v1\/product-qc-specs': openQualitySpec \}/);
  const shell = read('web/shell.js');
  assert.match(shell, /window\.RA\.openRef\[item\[3\]\]/);
  assert.equal((shell.match(/window\.RA\.afterSave\(endpoint/g) ?? []).length, 2, 'after a create and after an edit');
  assert.match(read('web/ws-setup.js'), /window\.RA\.renderGaps\(\$\('sv-gaps'\)\)/);
});
