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
    assert.match(readFileSync(join(root, dir, 'index.html'), 'utf8'), /data-logo="\/logo\/rac-lockup-shell-fluke-ink\.png"/);
  });
}
