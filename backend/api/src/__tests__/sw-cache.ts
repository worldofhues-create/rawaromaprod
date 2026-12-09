/**
 * RP-NEW-UI: a console's service-worker cache name, READ FROM THE SHIPPED sw.js, for the tests that check "this
 * feature's files are behind a bumped cache". They used to pin the name by value (`ra-shell-v147`), so every later
 * bump turned them red: at 15f49c8, production's SHA, eight of them failed against the shipped v149, and a suite
 * that is always red is one nobody reads.
 *
 * What they check is unchanged and no weaker: the sw.js declares exactly one `const CACHE = '<prefix>-v<n>'`, under
 * that console's own prefix, and n is at least the version the feature shipped under, so the bump that evicted the
 * old copy of its files is still in force. That a precached file never changes without a later bump is
 * walk-rp-sw-cache.test.ts's rule, on commits.
 */
import assert from 'node:assert/strict';

/** The cache name `sw` declares, asserted to be `<prefix>-v<n>` with n >= `atLeast`. Returns the name. */
export function assertCacheAtLeast(sw: string, prefix: string, atLeast: number): string {
  const all = [...sw.matchAll(/const CACHE = '([^']+)'/g)];
  assert.equal(all.length, 1, 'the service worker declares exactly one cache name');
  const name = all[0]?.[1] ?? '';
  const m = new RegExp(`^${prefix.replace(/[-]/g, '\\-')}-v(\\d+)$`).exec(name);
  assert.ok(m, `the cache name ${name} is not ${prefix}-v<n>`);
  assert.ok(Number(m[1] ?? -1) >= atLeast, `${name} is older than ${prefix}-v${atLeast}, the bump these files shipped under`);
  return name;
}
