/**
 * RP-NEW-UI: RawProd's consoles draw their welcome, sign-in, pairing pad, TV board and kiosk on RAC OS's new UI.
 * They cannot depend on @alembic/ui (static, build-free, another repo), so its tokens.css and motion.css are COPIED,
 * verbatim, into web/new-ui, web-vault/new-ui and web-platform/new-ui, with VENDORED.json naming the commit they came
 * from and their checksums. This holds every copy to those checksums, so a hand edit here (a second design system
 * growing inside RawProd) fails, and holds RawProd's own rp-new-ui.css to the tokens: it declares no keyframe of its
 * own, and every token it reads is one the vendored file defines.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const read = (p: string) => readFileSync(join(root, p));
const sha = (p: string) => createHash('sha256').update(read(p)).digest('hex');
const DIRS = ['web', 'web-vault', 'web-platform'];
const V = JSON.parse(read('web/new-ui/VENDORED.json').toString()) as { files: Record<string, { sha256: string; source: string }> };

for (const dir of DIRS) {
  for (const [name, f] of Object.entries(V.files)) {
    test(`${dir}/new-ui/${name} is @alembic/ui's ${f.source}, byte for byte`, () => assert.equal(sha(`${dir}/new-ui/${name}`), f.sha256));
  }
  test(`${dir}/new-ui: RawProd's own sheet and the provenance are the same in every console`, () => {
    for (const name of ['rp-new-ui.css', 'VENDORED.json']) assert.equal(sha(`${dir}/new-ui/${name}`), sha(`web/new-ui/${name}`), name);
  });
  test(`${dir}/index.html loads the tokens, the motion and then RawProd's sheet`, () => {
    const html = read(`${dir}/index.html`).toString();
    const [tok, mot, own] = ['tokens.css', 'motion.css', 'rp-new-ui.css'].map((n) => html.indexOf(`href="/new-ui/${n}"`)) as [number, number, number];
    assert.ok(tok > 0 && mot > 0 && own > 0, 'all three linked');
    assert.ok(tok < mot && mot < own, 'in that order');
  });
}

test('rp-new-ui.css reads only tokens the vendored tokens.css defines, and declares no keyframes', () => {
  const css = read('web/new-ui/rp-new-ui.css').toString();
  const tokens = read('web/new-ui/tokens.css').toString();
  const used = [...new Set([...css.matchAll(/var\((--rl-[a-z0-9-]+)/g)].map((m) => m[1]))];
  assert.ok(used.length > 10);
  for (const t of used) assert.ok(tokens.includes(`${t}:`), `${t} is not an @alembic/ui token`);
  assert.doesNotMatch(css, /@keyframes/);
});

test('the pairing page loads the same three sheets', () => {
  const html = read('web/pair.html').toString();
  for (const n of ['tokens.css', 'motion.css', 'rp-new-ui.css']) assert.ok(html.includes(`href="/new-ui/${n}"`), n);
});
