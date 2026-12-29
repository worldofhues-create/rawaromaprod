/**
 * FLOOR-FAULTS-2 (owner's names): the staff system is "RAW OS", the company "Research-led Aroma Works", the
 * assistant "Rooh", and RAW as a logo is always the drawn mark. The desk screens of the three consoles still
 * said RawProd and Ruh and drew a RAC logo, so a training film showed staff three names for one system.
 * Only what a person can read is held here: comments, keys, routes, roles, stored values and class names are not.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const read = (p: string) => readFileSync(join(root, p), 'utf8');
const strip = (s: string) => s.replace(/<!--[\s\S]*?-->/g, '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/([;,{}()'])\s+\/\/ .*$/gm, '$1');
const pages = (dir: string) => readdirSync(join(root, dir)).filter((f) => /\.(js|html)$/.test(f) && f !== 'sw.js').map((f) => `${dir}/${f}`);
const ALL = [...pages('web'), 'web/ui-contract/aria-panel.js', ...pages('web-vault'), ...pages('web-platform')];

test('no console screen says Ruh or RawProd', () => {
  assert.ok(ALL.length > 40, `${ALL.length} files read`);
  for (const f of ALL) {
    const hit = strip(read(f)).split('\n').find((l) => /\bRuh\b|\bRawProd\b|\bRAWPROD\b/.test(l));
    assert.equal(hit, undefined, `${f}: ${hit?.trim().slice(0, 160)}`);
  }
});

test('the side menu, bottom bar, sign-in and welcome draw the RAW mark, never the RAC picture or RAC in type', () => {
  for (const [dir, js] of [['web', 'web/shell.js'], ['web-vault', 'web-vault/vault.js'], ['web-platform', 'web-platform/platform.js']] as const) {
    for (const f of [js, `${dir}/index.html`, `${dir}/rac-preload.js`, `${dir}/new-ui/rp-new-ui.css`]) {
      assert.doesNotMatch(strip(read(f)), /rac-icon-shell|rac-wordmark|rac-lockup|'RAC'/, f);
    }
    assert.match(read(js), /\/logo\/raw-logo-white\.svg/, js);
    assert.match(read(js), /\/logo\/raw-logo-abyss\.svg/, js);
    for (const m of ['raw-logo-abyss.svg', 'raw-logo-white.svg']) {
      assert.ok(existsSync(join(root, dir, 'logo', m)), `${dir}/logo/${m}`);
      assert.equal(read(`${dir}/logo/${m}`), read(`web/logo/${m}`), `${dir}/logo/${m} is the kiosk's own mark`);
    }
  }
});

test('what the server says to a person: Rooh and RAW OS, never Ruh, RawProd or ALEMBIC', () => {
  // The stored account name and the stored author of a draft are database values: they stay.
  const STORED = /userName: 'Ruh \(automation\)'|PROPOSER = 'Ruh'|@AnyAuthenticated/;
  for (const f of ['api/src/aria/aria-bridge.service.ts', 'api/src/ruh/ruh-insights.service.ts', 'api/src/ruh/ruh-detectors.ts', 'api/src/ruh/ruh-guards.service.ts',
    'api/src/ruh/ruh-guard.interceptor.ts', 'api/src/ruh/ruh-settings.service.ts', 'api/src/ruh/ruh-watch.service.ts', 'api/src/factory-setup/setup.service.ts',
    'api/src/factory-setup/alembic-drafts.client.ts', 'api/src/formula-setup/formula-setup.service.ts', 'cluster-formula/src/setup/formula-setup.controller.ts',
    'cluster-org/src/service-principal/service-principal.service.ts', 'cluster-org/src/auth/auth.service.ts', 'api/src/audit/audit.service.ts', 'api/src/bridge/importer.service.ts']) {
    const hit = strip(read('backend/' + f)).split('\n').find((l) => !STORED.test(l) && (/['"`][^'"`]*\bRuh\b/.test(l) || /['"`][^'"`]*(No RawProd|this RawProd|ALEMBIC SSO|ALEMBIC sales)/.test(l)));
    assert.equal(hit, undefined, `${f}: ${hit?.trim().slice(0, 160)}`);
  }
});
