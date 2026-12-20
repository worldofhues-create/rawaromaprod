// PLT-3b: the nightly RawProd backup. Until this, infra/aws/backup/rawprod-backup.sh ran only from
// infra/aws/ship.sh before a deploy, so /health's backup.lastOkAt meant "the last deploy's backup": after
// a quiet week the newest restore point of the factory's orders, lots and stock was a week old.
//
// infra/aws/systemd/rawprod-backup.service + rawprod-backup.timer run it every night, and
// infra/aws/deploy.sh installs and enables them on the MAIN box after a green deploy. deploy.sh is run for
// real here against a throwaway checkout (the host-lock.test.ts harness): sudo, systemctl, curl, psql, pnpm,
// sleep and flock are stubbed, git is real, and the unit directory and library directory are temp dirs.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../../..');
const SCRIPT = join(ROOT, 'infra/aws/deploy.sh');
const SERVICE = join(ROOT, 'infra/aws/systemd/rawprod-backup.service');
const TIMER = join(ROOT, 'infra/aws/systemd/rawprod-backup.timer');
const BACKUP = join(ROOT, 'infra/aws/backup/rawprod-backup.sh');
const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function stub(bin: string, name: string, body: string) {
  writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(join(bin, name), 0o755);
}

interface Opts { failHealth?: boolean; failEnable?: boolean }

function host(o: Opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'plt3b-'));
  dirs.push(dir);
  const bin = join(dir, 'bin');
  const app = join(dir, 'app');
  const etc = join(dir, 'etc');
  const units = join(dir, 'etc-systemd-system');
  const lib = join(dir, 'usr-local-lib-rawaroma');
  const calls = join(dir, 'calls');
  [bin, app, etc].forEach((d) => mkdirSync(d));
  writeFileSync(calls, '');

  const git = (...args: string[]) => execFileSync('git', ['-C', app, ...args], { encoding: 'utf8' }).trim();
  const commit = (m: string) => { git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '--allow-empty', '-m', m); return git('rev-parse', 'HEAD'); };
  git('init', '--quiet');
  mkdirSync(join(app, 'scripts/migrations'), { recursive: true });
  writeFileSync(join(app, 'scripts/migrations/0001.sql'), '-- one\n');
  const before = commit('before PLT-3b: no backup units');
  // The commit under test carries this checkout's own units and script, byte for byte.
  mkdirSync(join(app, 'infra/aws/systemd'), { recursive: true });
  mkdirSync(join(app, 'infra/aws/backup'), { recursive: true });
  writeFileSync(join(app, 'infra/aws/systemd/rawprod-backup.service'), readFileSync(SERVICE));
  writeFileSync(join(app, 'infra/aws/systemd/rawprod-backup.timer'), readFileSync(TIMER));
  writeFileSync(join(app, 'infra/aws/backup/rawprod-backup.sh'), readFileSync(BACKUP));
  const withUnits = commit('PLT-3b');
  git('checkout', '--quiet', '--detach', before);

  stub(bin, 'sudo', `echo "sudo $*" >> "${calls}"\nwhile [[ "$1" == -* || "$1" == rawprod || "$1" == env || "$1" == *=* ]]; do shift; done\nexec "$@"`);
  stub(bin, 'pnpm', `echo "pnpm $*" >> "${calls}"`);
  stub(bin, 'systemctl', `echo "systemctl $*" >> "${calls}"\n${o.failEnable ? '[ "$1" = enable ] && exit 1' : ''}\nexit 0`);
  stub(bin, 'systemd-run', `echo "systemd-run $*" >> "${calls}"`);
  stub(bin, 'curl', o.failHealth ? 'printf 502' : 'printf 200');
  stub(bin, 'psql', "printf '%s\\n' 0001.sql");
  stub(bin, 'sleep', '');
  stub(bin, 'flock', 'exit 0');
  writeFileSync(join(etc, 'migrate.env'), 'DATABASE_URL=postgres://stub/db\n');
  writeFileSync(join(etc, 'previous-sha'), `${before}\n`);
  writeFileSync(join(dir, 'DEPLOYED_SHA'), `${before}\n`);
  writeFileSync(join(dir, 'meminfo'), `MemTotal: 3916000 kB\nMemAvailable: ${2000 * 1024} kB\n`);

  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: dir,
    RAWPROD_APP_DIR: app,
    RAWPROD_STATE_DIR: etc,
    RAWPROD_STATE_FILE_DIR: dir,
    RAWPROD_PNPM: join(bin, 'pnpm'),
    RAWPROD_NODE_BIN: dirname(process.execPath),
    RAWPROD_HOST_LOCK: join(dir, 'host.lock'),
    RAWPROD_MEMINFO: join(dir, 'meminfo'),
    RAWPROD_SYSTEMD_DIR: units,
    RAWPROD_LIB_DIR: lib,
  };
  const run = (args: string[], extra: Record<string, string> = {}) => {
    const r = spawnSync('bash', [SCRIPT, ...args], { cwd: '/', encoding: 'utf8', env: { ...env, ...extra } });
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
  };
  const lines = () => readFileSync(calls, 'utf8').split('\n').filter(Boolean);
  return {
    dir, units, lib, before, withUnits, run, lines,
    deployed: () => readFileSync(join(dir, 'DEPLOYED_SHA'), 'utf8').trim(),
    clearCalls: () => writeFileSync(calls, ''),
  };
}

test('PLT-3b: a green main deploy installs both units and a root-owned copy of the script, then enables the timer', () => {
  const h = host();
  const r = h.run([h.withUnits]);
  assert.equal(r.code, 0, r.out);
  assert.equal(h.deployed(), h.withUnits);
  assert.deepEqual(readFileSync(join(h.units, 'rawprod-backup.service')), readFileSync(SERVICE));
  assert.deepEqual(readFileSync(join(h.units, 'rawprod-backup.timer')), readFileSync(TIMER));
  const script = join(h.lib, 'rawprod-backup.sh');
  assert.deepEqual(readFileSync(script), readFileSync(BACKUP));
  assert.equal(statSync(script).mode & 0o777, 0o755);
  assert.match(r.out, /nightly backup: rawprod-backup\.timer enabled \(units updated\)/);

  // Order: the API restarted and was healthy, then the units, then daemon-reload, then enable --now.
  const l = h.lines();
  const at = (re: RegExp) => { const i = l.findIndex((x) => re.test(x)); assert.ok(i >= 0, `${re} not in:\n${l.join('\n')}`); return i; };
  const api = at(/^systemctl restart rawprod-api\.service$/);
  const reload = at(/^systemctl daemon-reload$/);
  const enable = at(/^systemctl enable --now rawprod-backup\.timer$/);
  assert.ok(api < reload && reload < enable, l.join('\n'));
  // Never started by hand: the timer starts the service at 21:00 UTC, not the deploy.
  assert.equal(l.filter((x) => /rawprod-backup\.service/.test(x)).length, 0, l.join('\n'));
});

test('PLT-3b: deploying again with the same units changes nothing on disk and does not reload systemd', () => {
  const h = host();
  assert.equal(h.run([h.withUnits]).code, 0);
  h.clearCalls();
  const r = h.run([h.withUnits]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /units unchanged/);
  assert.deepEqual(h.lines().filter((x) => x.startsWith('systemctl daemon-reload')), []);
  assert.deepEqual(h.lines().filter((x) => x.startsWith('systemctl enable')), ['systemctl enable --now rawprod-backup.timer']);
});

test('PLT-3b: a red deploy never touches the nightly backup', () => {
  const h = host({ failHealth: true });
  const r = h.run([h.withUnits]);
  assert.notEqual(r.code, 0);
  assert.match(r.out, /HEALTH CHECK FAILED/);
  assert.equal(existsSync(join(h.units, 'rawprod-backup.timer')), false);
  assert.equal(existsSync(join(h.lib, 'rawprod-backup.sh')), false);
  assert.equal(h.lines().filter((x) => /daemon-reload|rawprod-backup/.test(x)).length, 0, h.lines().join('\n'));
});

test('PLT-3b: the vault role installs no backup unit (its restore point is RDS point-in-time recovery)', () => {
  const h = host();
  writeFileSync(join(h.dir, 'etc/vault-migrate.env'), 'FORMULA_DATABASE_URL=postgres://stub/vault\n');
  const r = h.run([h.withUnits], { RAWPROD_ROLE: 'vault', RAWPROD_STAGED: '0' });
  assert.equal(r.code, 0, r.out);
  assert.equal(existsSync(h.units), false);
  assert.equal(existsSync(h.lib), false);
  assert.equal(h.lines().filter((x) => /rawprod-backup|daemon-reload/.test(x)).length, 0, h.lines().join('\n'));
});

test('PLT-3b: rolling back to a commit older than PLT-3b leaves the installed timer as it is', () => {
  const h = host();
  assert.equal(h.run([h.withUnits]).code, 0);
  h.clearCalls();
  const r = h.run([h.before]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /this commit carries no rawprod-backup units; what is installed is left as it is/);
  assert.equal(existsSync(join(h.units, 'rawprod-backup.timer')), true);
  assert.equal(existsSync(join(h.lib, 'rawprod-backup.sh')), true);
  assert.equal(h.lines().filter((x) => /rawprod-backup|daemon-reload/.test(x)).length, 0, h.lines().join('\n'));
});

test('PLT-3b: a timer that will not enable fails the run loudly, after the deploy itself was recorded', () => {
  const h = host({ failEnable: true });
  const r = h.run([h.withUnits]);
  assert.notEqual(r.code, 0);
  assert.match(r.out, /DEPLOYED and recorded, but the nightly backup timer is NOT in place: systemctl enable --now rawprod-backup\.timer failed/);
  assert.equal(h.deployed(), h.withUnits, 'the application deploy is green and recorded; only the timer is missing');
});

test('PLT-3b: the units say nightly at 02:30 IST, catch up after downtime, and run the root-owned copy', () => {
  const timer = readFileSync(TIMER, 'utf8');
  const service = readFileSync(SERVICE, 'utf8');
  assert.match(timer, /^OnCalendar=\*-\*-\* 21:00:00 UTC$/m);
  assert.match(timer, /^Persistent=true$/m);
  const delay = /^RandomizedDelaySec=(\d+)min$/m.exec(timer);
  assert.ok(delay && Number(delay[1]) > 0 && Number(delay[1]) <= 10, 'a small randomised delay');
  assert.match(timer, /^Unit=rawprod-backup\.service$/m);
  assert.match(timer, /^WantedBy=timers\.target$/m);
  assert.match(service, /^Type=oneshot$/m);
  assert.match(service, /^ExecStart=\/usr\/local\/lib\/rawaroma\/rawprod-backup\.sh$/m);
  assert.doesNotMatch(service, /^ExecStart=.*\/srv\/rawprod/m, 'never a file the app user can rewrite');
  assert.doesNotMatch(service, /^User=/m, 'root: it reads the mode-600 migrate.env and uploads with the instance profile');
  // deploy.sh installs to the path the unit runs, and ship.sh installs its own copy to the same path.
  assert.match(readFileSync(SCRIPT, 'utf8'), /^LIB_DIR="\$\{RAWPROD_LIB_DIR:-\/usr\/local\/lib\/rawaroma\}"$/m);
  assert.match(readFileSync(join(ROOT, 'infra/aws/ship.sh'), 'utf8'), /install -m 755 -o root -g root "\$tmp" \/usr\/local\/lib\/rawaroma\/rawprod-backup\.sh/);
});
