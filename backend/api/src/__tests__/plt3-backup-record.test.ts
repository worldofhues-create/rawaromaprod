/**
 * PLT-3 (RawProd side) — every backup run leaves its outcome in RawProd's own database, and the public
 * /health that RAW OS polls says when the last good one was.
 *
 * Before this infra/aws/backup/rawprod-backup.sh wrote straight to S3 and kept no record: a run that
 * failed said so on the deploy's terminal and nowhere else, and RAW OS's Platform -> Health could not
 * tell a factory whose last restore point was an hour old from one whose last was a month old.
 *
 *   the script   inserts a platform.backup_run row when it starts (kind, where it is going), and closes it
 *                when it ends: ok, bytes, or the failure in words. Recording is best effort: a database
 *                that refuses the row never fails the backup, and the script's one stdout line for
 *                ship.sh is unchanged. The URL is never printed.
 *   /health      `backup: { lastOkAt, lastRunAt, ok }` (contract agreed with RAW OS: additive, exact
 *                names): lastRunAt and ok are the latest FINISHED run's; lastOkAt the latest good one's.
 *                A run still going is not yet an outcome. Absent where the table is not (the Vault box).
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureSchema, testClient, closeTestClient } from '../../../test-support/db.js';
import { HealthController } from '../../../backend-kernel/src/health/health.controller.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../../..');
const BACKUP = join(ROOT, 'infra/aws/backup/rawprod-backup.sh');
const sql = () => testClient();
const dirs: string[] = [];

before(ensureSchema);
after(async () => { dirs.forEach((d) => rmSync(d, { recursive: true, force: true })); await closeTestClient(); });

test('PLT-3: /health says when the last backup ran, whether it was good, and when the last good one was', async () => {
  const health = new HealthController(sql() as never);
  await sql()`delete from platform.backup_run`;
  const none = await health.check();
  assert.deepEqual(none.backup, { lastOkAt: null, lastRunAt: null, ok: null }, 'the table is there and holds no run: every field null');

  const now = Date.now(); // one instant, so the times written are the times expected
  const t = (h: number) => new Date(now - h * 3_600_000).toISOString();
  await sql()`insert into platform.backup_run (kind, started_at, finished_at, ok, location, bytes)
              values ('rawprod_pg_dump', ${t(50)}::timestamptz, ${t(49.9)}::timestamptz, true, 's3://b/rawprod/pg_dump/a.dump', 1800000)`;
  await sql()`insert into platform.backup_run (kind, started_at, finished_at, ok, location, detail)
              values ('rawprod_pg_dump', ${t(2)}::timestamptz, ${t(1.9)}::timestamptz, false, 's3://b/rawprod/pg_dump/b.dump', 'pg_dump failed')`;
  // a run still going: not an outcome yet
  await sql()`insert into platform.backup_run (kind, started_at, location) values ('rawprod_pg_dump', now(), 's3://b/rawprod/pg_dump/c.dump')`;

  const h = await health.check();
  assert.equal(h.status, 'ok', 'a failed backup does not make the API degraded: the reader judges it');
  assert.equal(h.backup!.ok, false, 'the latest finished run failed');
  assert.equal(h.backup!.lastRunAt, new Date(t(1.9)).toISOString());
  assert.equal(h.backup!.lastOkAt, new Date(t(49.9)).toISOString());
  assert.deepEqual(Object.keys(h.backup!).sort(), ['lastOkAt', 'lastRunAt', 'ok'], 'the agreed names, nothing else (no bucket, no key)');
  assert.doesNotMatch(JSON.stringify(h), /s3:|pg_dump failed/);
});

test('PLT-3: the migration creates the table, grants the app role a read, and rolls back', () => {
  const up = readFileSync(join(ROOT, 'scripts/migrations/2026-12-20-plt3-backup-run.sql'), 'utf8');
  assert.match(up, /-- @target: main/);
  assert.match(up, /create table if not exists platform\.backup_run/);
  assert.match(up, /grant select on platform\.backup_run to %I/);
  const down = readFileSync(join(ROOT, 'scripts/migrations/rollback/2026-12-20-plt3-backup-run.down.sql'), 'utf8');
  assert.match(down, /drop table if exists platform\.backup_run/);
  assert.match(down, /delete from public\.schema_migrations where id like '2026-12-20-plt3-backup-run%'/);
});

// ── the on-box script ────────────────────────────────────────────────────────────────────────────

function stub(bin: string, name: string, body: string) {
  writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(join(bin, name), 0o755);
}

/** The backup script with pg_dump, pg_restore, aws and psql stubbed; psql's arguments and stdin kept. */
function rig(opt: { bytes?: number; psql?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'plt3-backup-'));
  dirs.push(dir);
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const calls = join(dir, 'calls'), psqlLog = join(dir, 'psql');
  writeFileSync(calls, ''); writeFileSync(psqlLog, '');
  writeFileSync(join(dir, 'migrate.env'), 'DATABASE_URL=postgres://owner:not-a-real-secret@db/rawprod\n');
  stub(bin, 'pg_dump', `echo "pg_dump" >> "${calls}"\nhead -c ${opt.bytes ?? 600000} /dev/zero > "$4"`);
  stub(bin, 'pg_restore', `echo "pg_restore" >> "${calls}"\nprintf ';\\n1; 0 0 TABLE public t owner\\n2; 0 0 TABLE DATA public t owner\\n'`);
  stub(bin, 'aws', `echo "aws $*" >> "${calls}"`);
  stub(bin, 'psql', opt.psql ?? `{ echo "== psql $*"; cat; } >> "${psqlLog}"\necho 0190f3a2-7c1e-7000-8000-000000000001`);
  const run = () => {
    const r = spawnSync('bash', [BACKUP], { encoding: 'utf8', env: { PATH: `${bin}:/usr/bin:/bin`, RAWPROD_BACKUP_ENVFILE: join(dir, 'migrate.env') } });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  return { run, calls: () => readFileSync(calls, 'utf8'), psql: () => readFileSync(psqlLog, 'utf8') };
}

test('PLT-3: a good run is recorded when it starts and closed ok when it ends, and ship.sh still reads one line', () => {
  const b = rig();
  const x = b.run();
  assert.equal(x.code, 0, x.err);
  assert.match(x.out, /^rawprod-backup OK bucket=\S+ key=rawprod\/pg_dump\/\d{8}T\d{6}Z\.dump bytes=600000 sha256=[0-9a-f]{64} entries=\d+ tables=1\n$/, 'stdout is the one line, nothing from psql');
  const p = b.psql();
  const ins = p.indexOf('insert into platform.backup_run'), upd = p.indexOf('update platform.backup_run');
  assert.ok(ins >= 0 && upd > ins, 'a row at the start, closed at the end');
  assert.match(p, /kind=rawprod_pg_dump/);
  assert.match(p, /loc=s3:\/\/alembic-backups-470779420292-ap-southeast-2\/rawprod\/pg_dump\/\d{8}T\d{6}Z\.dump/);
  assert.match(p, /id=0190f3a2-7c1e-7000-8000-000000000001/);
  assert.match(p, /ok=true/);
  assert.match(p, /bytes=600000/);
  assert.ok(b.calls().indexOf('aws s3 cp') >= 0, 'the upload happened before the run was closed ok');
  assert.doesNotMatch(`${x.out}${x.err}`, /not-a-real-secret/);
});

test('PLT-3: a failed run is closed failed with the reason in words', () => {
  const b = rig({ bytes: 1000 });
  const x = b.run();
  assert.notEqual(x.code, 0);
  assert.match(x.err, /rawprod-backup FAILED: the archive is 1000 bytes, under the floor of 500000/);
  const p = b.psql();
  assert.match(p, /ok=false/);
  assert.match(p, /detail=the archive is 1000 bytes, under the floor of 500000/);
  assert.doesNotMatch(b.calls(), /aws s3 cp/);
  assert.doesNotMatch(`${x.out}${x.err}`, /not-a-real-secret/);
});

test('PLT-3: a database that refuses the record never fails the backup, and says so once on stderr', () => {
  const b = rig({ psql: `echo "psql: error: connection to server at db failed: postgres://owner:not-a-real-secret@db" >&2\nexit 2` });
  const x = b.run();
  assert.equal(x.code, 0, x.err);
  assert.match(x.out, /^rawprod-backup OK /);
  assert.match(x.err, /this run is not recorded in platform\.backup_run/);
  assert.doesNotMatch(`${x.out}${x.err}`, /not-a-real-secret/);
});
