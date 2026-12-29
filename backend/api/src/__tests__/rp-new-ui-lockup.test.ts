/**
 * RP-NEW-UI: the welcome every RawProd console plays (rac-preload.js, `data-logo`) shows the RAC lockup. The brand kit's
 * own lockup reads FRAGRANCE ARCHITECTS; the owner replaced that line with FROM MATTER TO ESSENCE (RAC OS
 * docs/brand/LOGO_PLACEMENTS.md, C33b), and RAC OS draws it as apps/web/public/brand/rac/rac-lockup-shell-fluke-ink.png.
 * The film found RawProd's preloader still showing the old line. The three consoles carry that exact file, byte for
 * byte, and never the kit's (or any) FRAGRANCE ARCHITECTS picture again. No Hue Cycle line is in it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const sha = (p: string) => createHash('sha256').update(readFileSync(join(root, p))).digest('hex');
/* RAC OS's FROM MATTER TO ESSENCE lockup, ink, 360 x 420 */
const NEW_LOCKUP = '89f05e2550f736adae02299f1527809561b56bdd814f849dad4b3b102984bf3b';
/* the kit's FRAGRANCE ARCHITECTS lockup that shipped at 15f49c8 */
const OLD_LOCKUP_PREFIX = '9c41842f';

for (const dir of ['web', 'web-vault', 'web-platform']) {
  test(`${dir}: the welcome's lockup reads FROM MATTER TO ESSENCE (RAC OS's file, byte for byte)`, () => {
    const h = sha(`${dir}/logo/rac-lockup-shell-fluke-ink.png`);
    assert.ok(!h.startsWith(OLD_LOCKUP_PREFIX), `${dir} still ships the FRAGRANCE ARCHITECTS lockup`);
    assert.equal(h, NEW_LOCKUP);
  });
  /* Part 2: the welcome is now RAC OS's Console Entry preloader, ported. It draws the lockup itself from the white
     mark (`data-logo`: since FLOOR-FAULTS the RAW mark, which is the whole word, so no letters are typed) and Entry's line, so no picture of any lockup line can come back through it. */
  test(`${dir}: the welcome is RAC OS's Entry preloader, drawn from the white mark, with no FRAGRANCE ARCHITECTS`, () => {
    assert.match(readFileSync(join(root, dir, 'index.html'), 'utf8'), /data-logo="\/logo\/raw-logo-white\.svg"/);
    const pre = readFileSync(join(root, dir, 'rac-preload.js'), 'utf8');
    assert.equal(pre, readFileSync(join(root, 'web/rac-preload.js'), 'utf8'), 'the same welcome in all three consoles');
    assert.match(pre, /'BECAUSE EVERY GREAT FRAGRANCE', 'STARTS RAW\.'/);
    assert.match(pre, /'Research-led Aroma Works'/); // RAW-NAME (owner, 20 Dec 2026)
    assert.doesNotMatch(pre, /FRAGRANCE ARCHITECTS|Hue Cycle/i);
    assert.match(pre, /lock: 4900, lockOut: 6900, desc: 7300, sheen: 8500, out: 9800/, "Entry's first-visit timings");
  });
}
