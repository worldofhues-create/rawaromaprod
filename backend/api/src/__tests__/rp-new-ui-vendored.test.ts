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

/* RP-NEW-UI part 3: the Vault's own console is drawn by web-vault/new-ui/rp-vault.css, the Vault's own sheet. It is
 * held to the same two files as rp-new-ui.css and, being a whole desk rather than five surfaces, more tightly: it
 * writes no colour of its own at all. A hex or an rgb() here is a colour that is not the brand's. */
test('rp-vault.css: only @alembic/ui tokens, no colour literal, no keyframes, and loaded last', () => {
  const css = read('web-vault/new-ui/rp-vault.css').toString().replace(/\/\*[\s\S]*?\*\//g, '');
  const tokens = read('web-vault/new-ui/tokens.css').toString();
  const used = [...new Set([...css.matchAll(/var\((--rl-[a-z0-9-]+)/g)].map((m) => m[1]))];
  assert.ok(used.length > 25, `only ${used.length} tokens read: the scan has stopped reaching them`);
  for (const t of used) assert.ok(tokens.includes(`${t}:`), `${t} is not an @alembic/ui token`);
  assert.doesNotMatch(css, /@keyframes/);
  assert.deepEqual(css.match(/#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/g) ?? [], [], 'a colour written by hand');
  // Every animation it names is one the vendored motion.css defines.
  const motion = read('web-vault/new-ui/motion.css').toString();
  for (const m of css.matchAll(/animation:([a-zA-Z][\w-]*)/g)) assert.ok(motion.includes(`@keyframes ${m[1]}`), `${m[1]} is not a motion.css keyframe`);
  // Only the two faces, by token.
  assert.deepEqual([...new Set([...css.matchAll(/font-family:([^;}]+)/g)].map((m) => m[1]!.trim()))].filter((f) => !/^var\(--rl-font-(ui|mono)\)$/.test(f)), []);
  const html = read('web-vault/index.html').toString();
  const at = html.indexOf('href="/new-ui/rp-vault.css"');
  assert.ok(at > html.lastIndexOf('rel="stylesheet" href="/aria-panel.css"') && at > html.indexOf('href="/new-ui/rp-new-ui.css"'), 'after every other sheet');
  assert.equal(html.lastIndexOf('rel="stylesheet"') < at && html.indexOf('rel="stylesheet"', at) === -1, true, 'it is the last sheet');
});

/* The old shell pinned a dock to the bottom edge (on a phone, a tab bar) and said "Alembic" in the bar and the
 * rail. The owner's rules: nothing pinned to the bottom of a phone, and the staff never read that name. */
test('the Vault draws the new shell: a navigation column and a top bar, no dock, and never the word Alembic', () => {
  const js = read('web-vault/vault.js').toString().replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"\\])\/\/.*$/gm, '$1');
  const shell = js.slice(js.indexOf('function renderShell('), js.indexOf('function skeletonCard('));
  assert.ok(shell.length > 1000);
  assert.match(shell, /class: 'vx-nav', id: 'pv-rail'/);
  assert.match(shell, /h\('h1', \{ id: 'vault-title' \}, \[label\]\)/);
  assert.match(shell, /class: 'secure-banner'/, 'the secure-zone strip stays');
  assert.doesNotMatch(js, /qdock|dock-handle|rail-off'\)|bar-brand/);
  assert.doesNotMatch(js, /['>]Alembic[<']/);
  const css = read('web-vault/new-ui/rp-vault.css').toString().replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(css, /position:\s*(fixed|sticky)/, 'the Vault\'s sheet pins nothing');
  assert.match(css, /\.toast\{top:[^}]*bottom:auto/, 'a toast arrives at the top');
  assert.match(css, /body \.ra-install\{[^}]*bottom:auto/, 'the install card leaves the bottom corner');
});

test('the pairing page loads the same three sheets', () => {
  const html = read('web/pair.html').toString();
  for (const n of ['tokens.css', 'motion.css', 'rp-new-ui.css']) assert.ok(html.includes(`href="/new-ui/${n}"`), n);
});
