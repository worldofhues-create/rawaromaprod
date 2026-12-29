/**
 * PLT-4 — a second factory or organization joins: "Open a new site".
 *
 * Before this the Platform console's Organizations screen only listed iam.org_master. Opening a second
 * site meant a hand-written INSERT, and nothing said what else had to be in place before it could run.
 *
 *   server   GET /v1/platform/sites, GET /v1/platform/sites/:code, POST /v1/platform/sites
 *            (backend/api/src/platform-ops/site-setup.service.ts): the organization (status SETUP) and its
 *            site (location.location_master, typed SITE) in one transaction; a checklist computed on every
 *            read from the tables that already hold each thing.
 *   console  web-platform/platform.js: the Organizations screen shows each site's checklist, and a
 *            three-step "Open a new site" wizard.
 *   who      reading: platformops:console:read. Opening: that AND platform:flag:write. Only
 *            platform_super_admin and owner hold both; no new permission, no grant changed.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConflictException, BadRequestException, NotFoundException } from '@nestjs/common';
import { ensureSchema, testClient, closeTestClient } from '../../../test-support/db.js';
import { META_PERMISSIONS } from '../../../backend-kernel/src/decorators/metadata.keys.js';
import { SiteSetupService, SETUP_STATUS, type CheckItem } from '../platform-ops/site-setup.service.js';
import { PlatformOpsController } from '../platform-ops/platform-ops.controller.js';
import { ROLES, PLATFORM_OPS_ROLES } from '../../../../scripts/ra-roles.js';
import { assertCacheAtLeast } from './sw-cache.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../../..');
const sql = () => testClient();
const principal = { userId: '0190f3a2-7c1e-7000-8000-00000000a001' } as never;
// Codes unique to this file's run, so a re-run against the same test database starts clean.
const tag = Date.now().toString(36).toUpperCase().slice(-5);
const ORG = `PLT4-${tag}`;
const SITE = `P4S-${tag}`;

before(ensureSchema);
after(closeTestClient);

const svc = () => new SiteSetupService(sql() as never);
const item = (row: { checklist: CheckItem[] }, key: string): CheckItem => row.checklist.find((c) => c.key === key)!;

test('PLT-4: opening a site writes the organization (SETUP, never ACTIVE) and its SITE-typed location in one go', async () => {
  const o = await svc().open({ organizationCode: ` ${ORG.toLowerCase()} `, organizationName: '  RAW   Pune  ', siteCode: SITE.toLowerCase(), siteName: 'Pune factory' }, principal);
  assert.equal(o.organizationCode, ORG, 'codes are upper-cased as the per-site tables key them');
  assert.equal(o.organizationName, 'RAW Pune');
  assert.equal(o.status, SETUP_STATUS);
  assert.equal(o.sites.length, 1);
  const s = o.sites[0]!;
  assert.equal(s.siteCode, SITE);
  assert.equal(s.siteName, 'Pune factory');
  assert.equal(s.openedBy, '0190f3a2-7c1e-7000-8000-00000000a001');
  assert.equal(s.ready, false);
  const [loc] = await sql()`select l.organization_id::text as org, t.type_code from location.location_master l
                             join location.location_type_master t on t.location_type_id = l.location_type_id where l.location_code = ${SITE}`;
  assert.equal(loc!.org, o.organizationId);
  assert.equal(loc!.type_code, 'SITE');
});

test('PLT-4: a fresh site lists all five things to set, and the two the system cannot place per site are never "done"', async () => {
  const s = await svc().checklistFor(SITE.toLowerCase());
  assert.deepEqual(s.checklist.map((c) => c.key), ['people', 'rules', 'label_printer', 'stations', 'sales_link']);
  assert.equal(item(s, 'people').state, 'missing');
  assert.equal(item(s, 'rules').state, 'missing');
  assert.equal(item(s, 'label_printer').state, 'missing');
  assert.equal(item(s, 'stations').state, 'not_per_site');
  assert.equal(item(s, 'sales_link').state, 'not_per_site');
  assert.equal(s.ready, false);
});

test('PLT-4: the checklist reads what is really there: a person, a rule for the site, a paired printer', async () => {
  const before = await svc().checklistFor(SITE);
  await sql()`insert into iam.user_master (organization_id, user_name, email, is_active) values (${before.organizationId}::uuid, 'Pune lead', ${`lead-${tag}@plt4.test`}, true)`;
  await sql()`insert into iam.user_master (organization_id, user_name, email, is_active) values (${before.organizationId}::uuid, 'Left', ${`left-${tag}@plt4.test`}, false)`;
  await sql()`insert into platform.operating_rule (operating_rule_id, site, rule_key, value, reason, set_by)
              values (gen_random_uuid(), ${SITE}, 'qc.retest_days', '30'::jsonb, 'PLT-4 test', 'test'),
                     (gen_random_uuid(), 'SOMEWHERE-ELSE', 'qc.retest_days', '30'::jsonb, 'PLT-4 test', 'test')`;
  // A printer registered but not paired yet is named as waiting, and does not count.
  await sql()`insert into platform.device_master (kind, station, site, name) values ('label_printer', 'PACK-1', ${SITE}, 'Pune pack printer')`;
  let s = await svc().checklistFor(SITE);
  assert.equal(item(s, 'people').state, 'done');
  assert.equal(item(s, 'people').count, 1, 'an inactive person does not count');
  assert.equal(item(s, 'rules').state, 'done');
  assert.equal(item(s, 'rules').count, 1, 'another site\'s rule does not count');
  assert.equal(item(s, 'label_printer').state, 'missing');
  assert.match(item(s, 'label_printer').detail, /1 label printer is registered at .* but not paired yet/);

  await sql()`update platform.device_master set paired_at = now(), status = 'active' where site = ${SITE} and kind = 'label_printer'`;
  s = await svc().checklistFor(SITE);
  assert.equal(item(s, 'label_printer').state, 'done');
  assert.equal(s.ready, false, 'stations and the sales link are not per site yet, so the site is still not ready');
});

test('PLT-4: a taken code is refused in any letter case, and nothing half-written is left behind', async () => {
  await assert.rejects(svc().open({ organizationCode: ORG.toLowerCase(), organizationName: 'Again', siteCode: `NEW-${tag}`, siteName: 'New' }, principal), ConflictException);
  await assert.rejects(svc().open({ organizationCode: `OTHER-${tag}`, organizationName: 'Other', siteCode: SITE.toLowerCase(), siteName: 'Dup' }, principal), ConflictException);
  const [n] = await sql()`select count(*)::int as n from iam.org_master where organization_code = ${`OTHER-${tag}`}`;
  assert.equal(n!.n, 0, 'the organization of a refused opening is not written');
});

test('PLT-4: bad input is refused in words before anything is written', async () => {
  await assert.rejects(svc().open({ organizationCode: 'x', organizationName: 'Ok name', siteCode: 'GOOD', siteName: 'Ok' }, principal), BadRequestException);
  await assert.rejects(svc().open({ organizationCode: 'GOOD-ORG', organizationName: 'Ok name', siteCode: 'has space', siteName: 'Ok' }, principal), BadRequestException);
  await assert.rejects(svc().open({ organizationCode: 'GOOD-ORG', organizationName: 'Ok name', siteCode: 'GOOD', siteName: '' }, principal), BadRequestException);
  await assert.rejects(svc().open(null, principal), BadRequestException);
  await assert.rejects(svc().checklistFor('NO-SUCH-SITE'), NotFoundException);
});

test('PLT-4: the list carries every organization, and this one with its site and checklist', async () => {
  const all = await svc().list();
  const o = all.find((x) => x.organizationCode === ORG);
  assert.ok(o, 'the opened organization is listed');
  assert.deepEqual(o!.sites.map((s) => s.siteCode), [SITE]);
  assert.equal(o!.sites[0]!.checklist.length, 5);
});

test('PLT-4: reading needs the console read; opening also needs platform:flag:write, and only the two platform roles hold both', () => {
  const perms = (m: string) => Reflect.getMetadata(META_PERMISSIONS, (PlatformOpsController.prototype as never as Record<string, object>)[m]!);
  assert.deepEqual(perms('siteList'), ['platformops:console:read']);
  assert.deepEqual(perms('siteChecklist'), ['platformops:console:read']);
  assert.deepEqual(perms('openSite'), ['platformops:console:read', 'platform:flag:write']);
  const holders = ROLES.filter((r) => r.select('platformops:console:read') && r.select('platform:flag:write')).map((r) => r.code).sort();
  assert.deepEqual(holders, [...PLATFORM_OPS_ROLES].sort(), 'no other role can open a site');
});

test('PLT-4: the migration grants the app role by parameter and its rollback revokes nothing older routes rely on', () => {
  const up = readFileSync(join(ROOT, 'scripts/migrations/2026-12-21-plt4-site-setup-grants.sql'), 'utf8');
  assert.match(up, /-- @target: main/);
  assert.match(up, /current_setting\('rawprod\.app_role', true\)/);
  assert.match(up, /grant select, insert on iam\.org_master to %I/);
  assert.match(up, /grant select, insert on location\.location_master, location\.location_type_master to %I/);
  assert.doesNotMatch(up, /grant[^;]*(update|delete)/i, 'opening a site never needs to rewrite or remove one');
  const down = readFileSync(join(ROOT, 'scripts/migrations/rollback/2026-12-21-plt4-site-setup-grants.down.sql'), 'utf8');
  assert.doesNotMatch(down.split('\n').filter((l) => !/^\s*--/.test(l)).join('\n'), /revoke/i);
  assert.match(down, /delete from public\.schema_migrations where id like '2026-12-21-plt4-site-setup-grants%'/);
});

test('PLT-4: the console opens a site through the wizard only for those who may, and shows the checklist', () => {
  const js = readFileSync(join(ROOT, 'web-platform/platform.js'), 'utf8');
  assert.match(js, /api\('\/v1\/platform\/sites'\)/, 'the screen reads the sites with their checklists');
  assert.match(js, /api\('\/v1\/platform\/sites', \{ method: 'POST', body: \{ organizationCode: /);
  assert.match(js, /var canOpen = hasPerm\('platform:flag:write'\);/);
  assert.match(js, /canOpen \? h\('button', \{[^}]*onclick: openSiteDialog \}, \['Open a new site'\]\) : null/);
  assert.match(js, /not_per_site: 'Not per site yet'/);
  assert.match(js, /Step 1 of 3\./);
  assert.match(js, /Step 3 of 3\./);
  const sw = readFileSync(join(ROOT, 'web-platform/sw.js'), 'utf8');
  assertCacheAtLeast(sw, 'platform-shell', 36); // shipped in v36: any later bump keeps the old copy evicted
  assert.match(sw, /v36: PLT-4/);
});
