/**
 * RP-OPS: the on-box ops jobs name no account, no region and no host.
 *
 * In December 2026 the estate moved to a new AWS account in ap-southeast-2. The metrics and restore-drill
 * scripts still named the old account's bucket, its us-west-2 host and a master-secret ARN in an account
 * that no longer exists, so vault-metrics and both drills failed every run on an organization policy
 * that denies every other region, and nobody had a restore drill for the new estate. The account, the
 * bucket, the host and the secret are now read at run time (sts, rds describe-db-instances) and the
 * region comes from the environment. This keeps them that way.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../../..');
const DIRS = ['infra/aws/metrics', 'infra/aws/restore-drill', 'infra/aws/backup'];
const FORBIDDEN: [RegExp, string][] = [
  [/(?<![0-9])[0-9]{12}(?![0-9])/, 'a 12-digit AWS account id'],
  [/us-west-2|usw2/, 'the old region us-west-2'],
  [/ap-south-1/, 'ap-south-1, a region the organization denies'],
  [/\.[a-z0-9]{12}\.[a-z0-9-]+\.rds\.amazonaws\.com/, 'a fixed RDS endpoint'],
  [/arn:aws:secretsmanager:/, 'a fixed secret ARN'],
  [/\bsg-[0-9a-f]{8,}\b/, 'a fixed security group'],
];

const files = DIRS.flatMap((d) => readdirSync(join(ROOT, d)).map((f) => join(d, f)));

test('the ops scripts and units exist where this test looks', () => {
  for (const f of ['metrics/rawprod-metrics.sh', 'metrics/vault-metrics.sh', 'restore-drill/rawprod-drill.sh',
    'restore-drill/vault-drill.sh', 'backup/rawprod-backup.sh']) {
    assert.ok(files.includes(`infra/aws/${f}`), `missing infra/aws/${f}`);
  }
});

for (const f of files) {
  test(`${f} hard-codes no account, region, host, secret or security group`, () => {
    const lines = readFileSync(join(ROOT, f), 'utf8').split('\n');
    for (const [re, what] of FORBIDDEN) {
      const hit = lines.findIndex((l) => re.test(l));
      assert.equal(hit, -1, `${f}:${hit + 1} has ${what}: ${lines[hit]}`);
    }
  });
}

test('every script that calls aws takes its region from the environment, defaulting to ap-southeast-2', () => {
  for (const f of files.filter((x) => x.endsWith('.sh'))) {
    const s = readFileSync(join(ROOT, f), 'utf8');
    if (!/\baws\s/.test(s)) continue;
    assert.match(s, /AWS_DEFAULT_REGION="\$\{AWS_DEFAULT_REGION:-\$\{AWS_REGION:-ap-southeast-2\}\}"/, f);
  }
});
