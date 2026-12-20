/**
 * DV-3 (gap-audit rawprod.md DV-3, review-full.md CONFIRMED): the factory's internet drops for two hours.
 *
 * Before: the floor screens knew only `navigator.onLine`. An ISP drop leaves the tablet on the plant's
 * Wi-Fi, so `onLine` stays true: no banner, every Complete button stayed live, and each press answered
 * "Can't connect. Try again." with nothing telling the floor the whole server was unreachable or what to
 * do. The floor handbook had no internet-down or power-cut page.
 *
 * Now: a failed channel to the server marks it unreachable (the tunnel is the one choke point), a probe
 * of /health while it is down clears it, and the floor's banner and disabled buttons read that as well as
 * `onLine`. Nothing is queued for later replay (a replayed weighing would bypass the fresh scale reading
 * and the second person); the screens say so and point to the handbook page, which now exists.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const shell = strip(readFileSync(join(root, 'web/shell.js'), 'utf8'));
const ops = strip(readFileSync(join(root, 'web/ws-floor-ops.js'), 'utf8'));
const floor = strip(readFileSync(join(root, 'web/ws-floor.js'), 'utf8'));

test('DV-3: a failed channel marks the server unreachable; any answer, or a /health probe, marks it back', () => {
  const tunnel = shell.slice(shell.indexOf('async function tunnel('), shell.indexOf('async function uploadFile('));
  assert.match(tunnel, /reach\(false\);\s*throw new Error\('channel'\)/, 'the thrown channel failure is recorded');
  assert.match(tunnel, /reach\(true\)/, 'a server answer clears it');
  assert.match(shell, /function reach\(ok\)/);
  assert.match(shell, /window\.RA_REACH = ok/);
  assert.match(shell, /dispatchEvent\(new Event\('ra:reach'\)\)/);
  assert.match(shell, /fetch\(API \+ '\/health', \{ cache: 'no-store' \}\)/, 'while down, /health is probed so the screens recover by themselves');
});

test('DV-3: the floor banner and the Complete buttons read the server being unreachable, not only Wi-Fi', () => {
  assert.match(ops, /var off = !navigator\.onLine \|\| window\.RA_REACH === false;/);
  assert.match(ops, /window\.addEventListener\('ra:reach', netBanner\)/);
  assert.match(ops, /x\.disabled !== off/);
  assert.match(ops, /Floor handbook: No internet/);
  assert.match(ops, /was not saved: do it again/, 'when it is back, the floor is told nothing pressed meanwhile was kept');
  assert.doesNotMatch(ops, /if \(method && method !== 'GET' && !navigator\.onLine\)/, 'the write guard no longer trusts onLine alone');
  assert.match(floor, /Floor handbook: No internet/);
});

test('DV-3: the console banner reads the same state', () => {
  assert.match(shell, /navigator\.onLine === false \|\| window\.RA_REACH === false/);
});

test('DV-3: the floor handbook has a no-internet and power-cut page, listed in the index, with no offline queue', () => {
  const p = join(root, 'docs/floor-handbook/no-internet.md');
  assert.ok(existsSync(p), 'docs/floor-handbook/no-internet.md');
  const page = readFileSync(p, 'utf8');
  assert.match(page, /# No internet, or no power/);
  assert.match(page, /Power cut/);
  assert.match(page, /Nothing is kept for later/i);
  assert.match(page, /second person/i);
  assert.match(readFileSync(join(root, 'docs/floor-handbook/README.md'), 'utf8'), /\[no-internet\.md\]\(no-internet\.md\)/);
});
