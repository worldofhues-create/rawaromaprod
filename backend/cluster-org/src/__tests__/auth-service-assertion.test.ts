/**
 * PB-04 / SB-02 — AuthService.loginWithAssertion (the one-login identity bridge's minting
 * half) and the retirement of password sign-in. Real Postgres, same pattern
 * security-service.test.ts already uses (backend/test-support/db.ts) — `rolesFor`/
 * `permissionsFor` are real Drizzle joins over iam.user_master / role_master /
 * permission_master / role_permission_mapping / user_role_mapping and a fake db would not
 * prove the mapping is actually wired.
 *
 *   TEST_DATABASE_URL=postgres://apple@localhost:5432/rawprod_id_test (lane L-ID's own
 *   throwaway database — never shared with another lane's test DB).
 */
import { test, before, after as afterAll } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, generateKeyPairSync, sign as edSign } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { uuidv7 } from '@core/data-kernel';
import { ConfigService, DomainError, FlagsService, JwtService } from '@core/backend-kernel';
import { AuthService } from '../auth/auth.service.js';
import { RolePermissionResolver } from '../auth/role-permission.resolver.js';
import { ensureSchema, orgDb, orgSchema, testClient, closeTestClient, principal } from '../../../test-support/db.js';

const {
  userMaster, roleMaster, permissionMaster, rolePermissionMapping, userRoleMapping,
  vaultRoleGrantRequest,
} = orgSchema;

let db: ReturnType<typeof orgDb>;

before(async () => {
  await ensureSchema();
  db = orgDb();
});

afterAll(async () => {
  await closeTestClient();
});

const sid = () => randomUUID().slice(0, 8);

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const { privateKey: otherPrivate } = generateKeyPairSync('ed25519');
const VERIFY_KEY_B64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');

function b64url(b: Buffer): string {
  return b.toString('base64url');
}

/** Sign an ALEMBIC-shaped assertion, the same wire format
 * `apps/api/src/auth/rawprod-assertion.ts` produces in the ALEMBIC repository. */
function signAssertion(claims: Record<string, unknown>, key = privateKey): string {
  const header = { alg: 'EdDSA', typ: 'JWT' };
  const headerB64 = b64url(Buffer.from(JSON.stringify(header), 'utf8'));
  const payloadB64 = b64url(Buffer.from(JSON.stringify(claims), 'utf8'));
  const sig = edSign(null, Buffer.from(`${headerB64}.${payloadB64}`, 'utf8'), key);
  return `${headerB64}.${payloadB64}.${b64url(sig)}`;
}

function claimsFor(email: string, overrides: Record<string, unknown> = {}) {
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    iss: 'alembic', aud: 'rawprod', sub: `staff:${email}`,
    tenant_id: 't1', org_id: 't1', email, roles: ['admin'], target: 'factory',
    iat: nowSec, exp: nowSec + 45, jti: randomUUID(),
    auth_time: nowSec - 30,
    ...overrides,
  };
}

/** A ConfigService NOT built through Nest DI — same shortcut
 * security-service.test.ts's direct `new SecurityService(...)` takes, and the pattern
 * ConfigService's own constructor is written for (`source: NodeJS.ProcessEnv = process.env`). */
function testConfig(overrides: Record<string, string> = {}): ConfigService {
  return new ConfigService({
    NODE_ENV: 'test',
    APP_ENV: 'dev',
    DATABASE_URL: 'postgres://apple@localhost:5432/rawprod_id_test',
    JWT_SECRET: 'a'.repeat(32),
    ALEMBIC_ASSERTION_VERIFY_KEY: VERIFY_KEY_B64,
    ...overrides,
  } as NodeJS.ProcessEnv);
}

function makeService(configOverrides: Record<string, string> = {}): AuthService {
  const config = testConfig(configOverrides);
  const jwt = new JwtService(config);
  return new AuthService(db, jwt, testClient(), config);
}

async function makeActiveUser(opts: {
  readonly email: string; readonly isActive?: boolean;
  readonly roleCode?: string; readonly permissionCode?: string;
}): Promise<string> {
  const userId = uuidv7();
  await db.insert(userMaster).values({
    userId, email: opts.email, userName: opts.email,
    isActive: opts.isActive ?? true, createdBy: 'test', updatedBy: 'test',
  });
  if (opts.roleCode) {
    const roleId = uuidv7();
    await db.insert(roleMaster).values({
      roleId, roleCode: opts.roleCode, roleName: opts.roleCode,
      status: 'ACTIVE', createdBy: 'test', updatedBy: 'test',
    });
    await db.insert(userRoleMapping).values({
      userRoleMappingId: uuidv7(), userId, roleId, status: 'ACTIVE',
      createdBy: 'test', updatedBy: 'test',
    });
    if (opts.permissionCode) {
      const permissionId = uuidv7();
      await db.insert(permissionMaster).values({
        permissionId, permissionCode: opts.permissionCode, permissionName: opts.permissionCode,
        status: 'ACTIVE', createdBy: 'test', updatedBy: 'test',
      });
      await db.insert(rolePermissionMapping).values({
        roleId, permissionId, status: 'ACTIVE', createdBy: 'test', updatedBy: 'test',
      } as never);
    }
  }
  return userId;
}

/** S4 finding N2 — opens a live PENDING `vault_role_grant_request` for `userId` directly
 *  (this file has no `SecurityService` instance; `security-service.test.ts` proves the
 *  request-opening path itself). A fresh `formulator`-coded role, per row, avoids the
 *  role_code unique index colliding across tests. */
async function makePendingVaultGrant(userId: string): Promise<void> {
  const roleId = uuidv7();
  const code = `formulator-${sid()}`;
  await db.insert(roleMaster).values({
    roleId, roleCode: code, roleName: code, status: 'ACTIVE', createdBy: 'test', updatedBy: 'test',
  });
  await db.insert(vaultRoleGrantRequest).values({
    vaultRoleGrantRequestId: uuidv7(),
    userId,
    roleId,
    grantStatus: 'PENDING',
    expiresDt: new Date(Date.now() + 60 * 60 * 1000),
    status: 'ACTIVE',
    createdBy: 'test',
    updatedBy: 'test',
  });
}

test('valid assertion for a provisioned, active user mints a session with that '
  + "user's REAL roles/permissions (not the assertion's roles claim)", async () => {
  const email = `admin-${sid()}@rawaroma.local`;
  const roleCode = `role-${sid()}`;
  const permCode = `perm-${sid()}`;
  await makeActiveUser({ email, roleCode, permissionCode: permCode });

  const svc = makeService();
  const token = signAssertion(claimsFor(email, { roles: ['some-unrelated-alembic-role'] }));
  const result = await svc.loginWithAssertion(token);

  assert.equal(result.user.email, email);
  assert.ok(result.accessToken);
  assert.ok(result.refreshToken);

  // The MINTED token's roles come from user_master's OWN grants, never from the assertion's
  // `roles` claim (which named an unrelated ALEMBIC role above), and the permissions the
  // server resolves from those roles are that user's own grants too. The (non-vault)
  // permission is NOT carried inline: the token holds roles, the server resolves the rest.
  const config = testConfig();
  const jwt = new JwtService(config);
  const claims = await jwt.verifyAccess(result.accessToken);
  assert.ok(claims.roles.includes(roleCode));
  assert.ok(!claims.roles.includes('some-unrelated-alembic-role'));
  assert.ok((await new RolePermissionResolver(db).resolve(claims)).includes(permCode));
  const raw = JSON.parse(Buffer.from(result.accessToken.split('.')[1]!, 'base64url').toString('utf8'));
  assert.ok(!(raw.perms ?? []).includes(permCode));
});

test('UNKNOWN USER — no auto-provisioning; refused with a clear message', async () => {
  const svc = makeService();
  const email = `nobody-${sid()}@rawaroma.local`;
  const token = signAssertion(claimsFor(email));
  await assert.rejects(
    () => svc.loginWithAssertion(token),
    (err: any) => {
      assert.equal(err.code, 'AUTH_UNKNOWN_USER');
      assert.match(err.message, new RegExp(email));
      return true;
    },
  );
});

test('SUSPENDED USER — isActive=false is refused', async () => {
  const email = `suspended-${sid()}@rawaroma.local`;
  await makeActiveUser({ email, isActive: false });
  const svc = makeService();
  const token = signAssertion(claimsFor(email));
  await assert.rejects(
    () => svc.loginWithAssertion(token),
    (err: any) => {
      assert.equal(err.code, 'AUTH_FORBIDDEN');
      return true;
    },
  );
});

test('REPLAYED JTI — the same assertion presented twice is refused the second time', async () => {
  const email = `replay-${sid()}@rawaroma.local`;
  await makeActiveUser({ email, roleCode: `role-${sid()}` });
  const svc = makeService();
  const token = signAssertion(claimsFor(email));

  const first = await svc.loginWithAssertion(token);
  assert.ok(first.accessToken);

  await assert.rejects(
    () => svc.loginWithAssertion(token),
    (err: any) => {
      assert.equal(err.code, 'AUTH_ASSERTION_REPLAYED');
      return true;
    },
  );
});

test('BAD SIGNATURE — signed by a key other than ALEMBIC_ASSERTION_VERIFY_KEY is refused', async () => {
  const email = `badsig-${sid()}@rawaroma.local`;
  await makeActiveUser({ email });
  const svc = makeService();
  const token = signAssertion(claimsFor(email), otherPrivate);
  await assert.rejects(
    () => svc.loginWithAssertion(token),
    (err: any) => {
      assert.equal(err.code, 'AUTH_ASSERTION_INVALID');
      return true;
    },
  );
});

test('EXPIRED — an assertion past its exp is refused', async () => {
  const email = `expired-${sid()}@rawaroma.local`;
  await makeActiveUser({ email });
  const svc = makeService();
  const nowSec = Math.floor(Date.now() / 1000);
  const token = signAssertion(claimsFor(email, { iat: nowSec - 120, exp: nowSec - 60 }));
  await assert.rejects(
    () => svc.loginWithAssertion(token),
    (err: any) => {
      assert.equal(err.code, 'AUTH_ASSERTION_INVALID');
      return true;
    },
  );
});

test('WRONG AUDIENCE — an assertion minted for a different service is refused', async () => {
  const email = `wrongaud-${sid()}@rawaroma.local`;
  await makeActiveUser({ email });
  const svc = makeService();
  const token = signAssertion(claimsFor(email, { aud: 'some-other-service' }));
  await assert.rejects(
    () => svc.loginWithAssertion(token),
    (err: any) => {
      assert.equal(err.code, 'AUTH_ASSERTION_INVALID');
      return true;
    },
  );
});

test('no ALEMBIC_ASSERTION_VERIFY_KEY configured -> feature-disabled, not a crash', async () => {
  const svc = makeService({ ALEMBIC_ASSERTION_VERIFY_KEY: '' });
  const token = signAssertion(claimsFor('whoever@rawaroma.local'));
  await assert.rejects(
    () => svc.loginWithAssertion(token),
    (err: any) => {
      assert.equal(err.code, 'FEATURE_DISABLED');
      return true;
    },
  );
});

/* ── PASSWORD SIGN-IN IS RETIRED FOR LAUNCH ──────────────────────────────── */

test('password login is refused in production mode, unconditionally', async () => {
  const svc = makeService({ APP_ENV: 'prod', PASSWORD_LOGIN_ENABLED: 'true' });
  await assert.rejects(
    () => svc.login('anybody@rawaroma.local', 'whatever-password'),
    (err: any) => {
      assert.equal(err.code, 'AUTH_FORBIDDEN');
      assert.match(err.message, /RAW OS sign-in/);
      return true;
    },
  );
});

test('password login is refused OUTSIDE production too, by default (PASSWORD_LOGIN_ENABLED=false)', async () => {
  const svc = makeService({ APP_ENV: 'dev' });
  await assert.rejects(
    () => svc.login('anybody@rawaroma.local', 'whatever-password'),
    (err: any) => {
      assert.equal(err.code, 'AUTH_FORBIDDEN');
      return true;
    },
  );
});

test('the non-prod escape hatch (PASSWORD_LOGIN_ENABLED=true, APP_ENV!=prod) lets the '
  + 'password PATH run — proven by it failing on invalid credentials rather than the retirement gate', async () => {
  const svc = makeService({ APP_ENV: 'dev', PASSWORD_LOGIN_ENABLED: 'true' });
  await assert.rejects(
    () => svc.login(`nobody-${sid()}@rawaroma.local`, 'whatever-password'),
    (err: any) => {
      // Reached real credential-checking logic, not the retirement refusal.
      assert.equal(err.code, 'AUTH_INVALID_CREDENTIALS');
      return true;
    },
  );
});

test('setPassword is likewise refused once password sign-in is retired', async () => {
  const email = `setpw-${sid()}@rawaroma.local`;
  const userId = await makeActiveUser({ email });
  const svc = makeService({ APP_ENV: 'prod' });
  await assert.rejects(
    () => svc.setPassword(userId, 'a-new-password-123', principal({ roles: ['owner'] })),
    (err: any) => {
      assert.equal(err.code, 'AUTH_FORBIDDEN');
      return true;
    },
  );
});

/* ── S3 SECURITY REVIEW ITEM 1 — SUBJECT BINDING, NOT EMAIL-ONLY MAPPING ───────────────────── */

test('first successful assertion login BINDS alembic_subject on the matched row', async () => {
  const email = `bind-${sid()}@rawaroma.local`;
  const userId = await makeActiveUser({ email });
  const svc = makeService();
  const sub = `staff:${email}`;
  await svc.loginWithAssertion(signAssertion(claimsFor(email, { sub })));

  const row = (await db.select({ alembicSubject: userMaster.alembicSubject }).from(userMaster)
    .where(eq(userMaster.userId, userId)))[0];
  assert.equal(row?.alembicSubject, sub);
});

test('once bound, a SECOND assertion for the SAME subject logs in by subject even if email '
  + 'lookup would also have matched', async () => {
  const email = `rebind-${sid()}@rawaroma.local`;
  await makeActiveUser({ email, roleCode: `role-${sid()}` });
  const svc = makeService();
  const sub = `staff:${email}`;
  await svc.loginWithAssertion(signAssertion(claimsFor(email, { sub, jti: randomUUID() })));
  // A second, later assertion for the same subject (fresh jti) still succeeds.
  const second = await svc.loginWithAssertion(signAssertion(claimsFor(email, { sub, jti: randomUUID() })));
  assert.ok(second.accessToken);
});

test('VAULT-TAKEOVER GUARD — an assertion presenting the right email but a DIFFERENT subject '
  + 'than the one already bound is refused, never silently re-bound', async () => {
  const email = `hijack-${sid()}@rawaroma.local`;
  await makeActiveUser({ email });
  const svc = makeService();
  const legitSub = `staff:${email}`;
  await svc.loginWithAssertion(signAssertion(claimsFor(email, { sub: legitSub, jti: randomUUID() })));

  // Attacker retargeted the row's email (e.g. via a since-closed edit-service path) to an
  // address they control on ALEMBIC, then presents an assertion for THAT ALEMBIC identity
  // naming the same RawProd email. Must be refused, not treated as a legitimate second login.
  const attackerSub = `staff:attacker-${sid()}@evil.example`;
  await assert.rejects(
    () => svc.loginWithAssertion(signAssertion(claimsFor(email, { sub: attackerSub, jti: randomUUID() }))),
    (err: any) => {
      assert.equal(err.code, 'AUTH_FORBIDDEN');
      assert.match(err.message, /different sales system identity/);
      return true;
    },
  );
});

/* ── S4 SECURITY REVIEW FINDING N1 — sub is ALEMBIC's staff uuid, cross-repo contract ──────── */

/** CROSS-REPO CONTRACT EXAMPLE UUID. `apps/api/test/rawprod-assertion.test.ts`'s
 * `ADMIN_STAFF_ID` in the ALEMBIC repository signs the SAME value as `sub` — see
 * docs/bridge/EVENT_CONTRACT.md's identity-bridge section in both repos. Proving both sides
 * bind/resolve by this exact literal is what makes this a contract test rather than two
 * independently-plausible-looking unit tests. */
const CONTRACT_EXAMPLE_STAFF_UUID = '99999999-9999-9999-9999-999999999999';

test('N1 CONTRACT: sub is accepted and bound in its real shape (a uuid, not staff:<email>) — '
  + 'binding logic is agnostic to the subject string\'s shape, only to its stability', async () => {
  // Idempotent against a re-run on the same database, AND against
  // `facts.service.test.ts`'s OWN "N1 CONTRACT" test sharing this exact literal (the whole
  // point of a cross-repo/cross-file contract fixture) — the unique partial index on
  // alembic_subject means at most one row anywhere in `iam.user_master` may hold it, and that
  // prior row may carry a `user_role_mapping` child (no ON DELETE CASCADE on that FK), so
  // children are cleared before the parent row.
  const priorRows = await db.select({ userId: userMaster.userId }).from(userMaster)
    .where(eq(userMaster.alembicSubject, CONTRACT_EXAMPLE_STAFF_UUID));
  for (const prior of priorRows) {
    await db.delete(userRoleMapping).where(eq(userRoleMapping.userId, prior.userId));
  }
  await db.delete(userMaster).where(eq(userMaster.alembicSubject, CONTRACT_EXAMPLE_STAFF_UUID));
  const email = `n1-contract-${sid()}@rawaroma.local`;
  const userId = await makeActiveUser({ email });
  const svc = makeService();

  await svc.loginWithAssertion(signAssertion(
    claimsFor(email, { sub: CONTRACT_EXAMPLE_STAFF_UUID, jti: randomUUID() })));

  const row = (await db.select({ alembicSubject: userMaster.alembicSubject }).from(userMaster)
    .where(eq(userMaster.userId, userId)))[0];
  assert.equal(row?.alembicSubject, CONTRACT_EXAMPLE_STAFF_UUID);

  // A second login for the SAME uuid subject still logs in by subject, exactly as it would
  // for the old staff:<email> shape — the binding never parsed or assumed a format.
  const second = await svc.loginWithAssertion(signAssertion(
    claimsFor(email, { sub: CONTRACT_EXAMPLE_STAFF_UUID, jti: randomUUID() })));
  assert.ok(second.accessToken);
});

/* ── S4 SECURITY REVIEW FINDING N2 — no first-bind for an account mid-grant ────────────────── */

test('N2: first-bind is refused for an account with a live PENDING vault_role_grant_request',
  async () => {
    const email = `n2-pending-${sid()}@rawaroma.local`;
    const userId = await makeActiveUser({ email });
    await makePendingVaultGrant(userId);
    const svc = makeService();

    await assert.rejects(
      () => svc.loginWithAssertion(signAssertion(claimsFor(email, { jti: randomUUID() }))),
      (err: any) => {
        assert.equal(err.code, 'AUTH_FORBIDDEN');
        assert.match(err.message, /pending Vault-authority role grant request/);
        return true;
      },
    );

    // Never bound — a refused first-bind must leave the row unbound, not partially claimed.
    const row = (await db.select({ alembicSubject: userMaster.alembicSubject }).from(userMaster)
      .where(eq(userMaster.userId, userId)))[0];
    assert.equal(row?.alembicSubject, null);
  });

test('N2: a row with NO pending vault grant binds normally (control — the guard does not '
  + 'over-refuse an ordinary account)', async () => {
  const email = `n2-control-${sid()}@rawaroma.local`;
  await makeActiveUser({ email });
  const svc = makeService();
  const result = await svc.loginWithAssertion(signAssertion(claimsFor(email, { jti: randomUUID() })));
  assert.ok(result.accessToken);
});

/* ── S3 SECURITY REVIEW ITEM 12 — status column, not just is_active ────────────────────────── */

test('a row suspended via `status` (is_active left true) is refused just like is_active=false', async () => {
  const email = `statussuspend-${sid()}@rawaroma.local`;
  const userId = await makeActiveUser({ email, isActive: true });
  await db.update(userMaster).set({ status: 'SUSPENDED' }).where(eq(userMaster.userId, userId));
  const svc = makeService();
  await assert.rejects(
    () => svc.loginWithAssertion(signAssertion(claimsFor(email))),
    (err: any) => {
      assert.equal(err.code, 'AUTH_FORBIDDEN');
      return true;
    },
  );
});

test('a row with status=ACTIVE (or no status set) is not refused on status grounds', async () => {
  const email = `statusactive-${sid()}@rawaroma.local`;
  const userId = await makeActiveUser({ email });
  await db.update(userMaster).set({ status: 'ACTIVE' }).where(eq(userMaster.userId, userId));
  const svc = makeService();
  const out = await svc.loginWithAssertion(signAssertion(claimsFor(email)));
  assert.ok(out.accessToken);
});

/* ── S3 SECURITY REVIEW ITEM 13 — random per-session sid, never the userId ─────────────────── */

test('the minted access token carries a random sid, not the userId', async () => {
  const email = `sidcheck-${sid()}@rawaroma.local`;
  const userId = await makeActiveUser({ email });
  const svc = makeService();
  const out = await svc.loginWithAssertion(signAssertion(claimsFor(email)));
  const config = testConfig();
  const jwt = new JwtService(config);
  const claims = await jwt.verifyAccess(out.accessToken);
  assert.notEqual(claims.sid, userId);
  // A UUID-shaped random id, not a recognisable derivative of the userId.
  assert.match(claims.sid, /^[0-9a-f-]{36}$/i);
});

test('two separate logins for the same user mint two DIFFERENT sids', async () => {
  const email = `sidunique-${sid()}@rawaroma.local`;
  await makeActiveUser({ email });
  const svc = makeService();
  const config = testConfig();
  const jwt = new JwtService(config);
  const first = await svc.loginWithAssertion(signAssertion(claimsFor(email, { jti: randomUUID() })));
  const second = await svc.loginWithAssertion(signAssertion(claimsFor(email, { jti: randomUUID() })));
  const c1 = await jwt.verifyAccess(first.accessToken);
  const c2 = await jwt.verifyAccess(second.accessToken);
  assert.notEqual(c1.sid, c2.sid);
});

/* ── S3 SECURITY REVIEW ITEM 2 — auth_time carried from the assertion, used by FreshAuthGuard ─ */

test('the minted access token\'s authTime comes from the assertion\'s auth_time, not "now"', async () => {
  const email = `authtime-${sid()}@rawaroma.local`;
  await makeActiveUser({ email });
  const svc = makeService();
  const nowSec = Math.floor(Date.now() / 1000);
  const staleAuthTime = nowSec - 3600; // proved an hour ago (e.g. a long-lived ALEMBIC session)
  const out = await svc.loginWithAssertion(signAssertion(claimsFor(email, { auth_time: staleAuthTime })));
  const config = testConfig();
  const jwt = new JwtService(config);
  const claims: any = await jwt.verifyAccess(out.accessToken);
  assert.equal(claims.authTime, staleAuthTime);
  // authTime must genuinely differ from iat here — otherwise this test could not distinguish
  // "carried from the assertion" from "just stamped as now" (iat always IS now).
  assert.notEqual(claims.authTime, claims.iat);
});

/* ── S3 SECURITY REVIEW ITEM 4 — Postgres-backed jti replay store (cross-instance) ─────────── */

test('REPLAY IS BLOCKED ACROSS SEPARATE AuthService INSTANCES sharing one Postgres — proves '
  + 'the store is not the old in-process Map (which a second process/instance would not see)', async () => {
  const email = `crossproc-${sid()}@rawaroma.local`;
  await makeActiveUser({ email, roleCode: `role-${sid()}` });
  const token = signAssertion(claimsFor(email));

  // Two independently-constructed AuthService instances — simulating two API processes —
  // sharing the same underlying Postgres connection the test harness provides.
  const svcA = makeService();
  const svcB = makeService();

  const first = await svcA.loginWithAssertion(token);
  assert.ok(first.accessToken);

  await assert.rejects(
    () => svcB.loginWithAssertion(token),
    (err: any) => {
      assert.equal(err.code, 'AUTH_ASSERTION_REPLAYED');
      return true;
    },
  );
});

test('production refuses ALEMBIC sign-in while target/tenant binding is unconfigured', async () => {
  const email = `admin-${sid()}@rawaroma.local`;
  await makeActiveUser({ email, roleCode: `role-${sid()}`, permissionCode: `perm-${sid()}` });
  const svc = makeService({ APP_ENV: 'prod' });
  await assert.rejects(() => svc.loginWithAssertion(signAssertion(claimsFor(email))),
    /must be set in production/);
});

/* ── LANE D1: THE DEMO ENVIRONMENT ─────────────────────────────────────────
 * The `showcase` role (scripts/ra-roles.ts) holds a RawProd session ONLY in a
 * RAWPROD_ENVIRONMENT=demo deployment, ONLY from a demo ALEMBIC's assertion, and never
 * refreshes. `role_code` is unique, so every test shares one `showcase` role row. */

async function showcaseRoleId(): Promise<string> {
  const found = (await db.select({ id: roleMaster.roleId }).from(roleMaster)
    .where(eq(roleMaster.roleCode, 'showcase')).limit(1))[0];
  if (found) return found.id;
  const roleId = uuidv7();
  await db.insert(roleMaster).values({
    roleId, roleCode: 'showcase', roleName: 'Demo Showcase', status: 'ACTIVE',
    createdBy: 'test', updatedBy: 'test',
  });
  return roleId;
}

async function makeShowcaseUser(email: string): Promise<string> {
  const userId = await makeActiveUser({ email });
  await db.insert(userRoleMapping).values({
    userRoleMappingId: uuidv7(), userId, roleId: await showcaseRoleId(), status: 'ACTIVE',
    createdBy: 'test', updatedBy: 'test',
  });
  return userId;
}

test('LANE D1 — a PRODUCTION RawProd refuses a demo assertion outright (WRONG_ENVIRONMENT)', async () => {
  const email = `demo-${sid()}@demo.alembic.invalid`;
  await makeShowcaseUser(email);
  const svc = makeService(); // RAWPROD_ENVIRONMENT unset = production
  const token = signAssertion(claimsFor(email, { env: 'demo', roles: ['showcase'] }));
  await assert.rejects(() => svc.loginWithAssertion(token), (err: any) => {
    assert.equal(err.code, 'AUTH_ASSERTION_INVALID');
    assert.match(err.message, /production deployment/);
    return true;
  });
});

test('LANE D1 — a PRODUCTION RawProd refuses the showcase role even on a production assertion', async () => {
  const email = `demo-${sid()}@demo.alembic.invalid`;
  await makeShowcaseUser(email);
  const svc = makeService({ RAWPROD_ENVIRONMENT: 'production' });
  const token = signAssertion(claimsFor(email, { env: 'production', roles: ['showcase'] }));
  await assert.rejects(() => svc.loginWithAssertion(token), (err: any) => {
    assert.equal(err.code, 'AUTH_FORBIDDEN');
    assert.match(err.message, /Demo access is not available/);
    return true;
  });
});

test('LANE D1 — a DEMO RawProd accepts the demo showcase, and its session never refreshes', async () => {
  const email = `demo-${sid()}@demo.alembic.invalid`;
  await makeShowcaseUser(email);
  const svc = makeService({ RAWPROD_ENVIRONMENT: 'demo' });
  const token = signAssertion(claimsFor(email, { env: 'demo', roles: ['showcase'] }));
  const result = await svc.loginWithAssertion(token);
  assert.ok(result.accessToken);
  const claims = await new JwtService(testConfig()).verifyAccess(result.accessToken);
  assert.deepEqual(claims.roles, ['showcase']);
  await assert.rejects(() => svc.refresh(result.refreshToken), (err: any) => {
    assert.equal(err.code, 'AUTH_TOKEN_INVALID');
    assert.match(err.message, /Demo sessions do not refresh/);
    return true;
  });
});

test('LANE D1 — a DEMO RawProd refuses a production ALEMBIC assertion', async () => {
  const email = `admin-${sid()}@rawaroma.local`;
  await makeActiveUser({ email, roleCode: `role-${sid()}` });
  const svc = makeService({ RAWPROD_ENVIRONMENT: 'demo' });
  const token = signAssertion(claimsFor(email)); // no env claim = production
  await assert.rejects(() => svc.loginWithAssertion(token), (err: any) => {
    assert.equal(err.code, 'AUTH_ASSERTION_INVALID');
    return true;
  });
});

test('LANE D1 — the showcase role never signs in with a password, in any environment', async () => {
  const email = `demo-${sid()}@demo.alembic.invalid`;
  const userId = await makeShowcaseUser(email);
  const argon2 = await import('argon2');
  await db.update(userMaster).set({ passwordHash: await argon2.hash('raw123456', { type: argon2.argon2id }) })
    .where(eq(userMaster.userId, userId));
  for (const env of ['production', 'demo']) {
    const svc = makeService({ RAWPROD_ENVIRONMENT: env, PASSWORD_LOGIN_ENABLED: 'true' });
    await assert.rejects(() => svc.login(email, 'raw123456'), (err: any) => {
      assert.equal(err.code, 'AUTH_FORBIDDEN');
      return true;
    });
  }
});

/* ── RP-BE-1 (ALEMBIC LD-261): a relay assertion can never open the decrypted recipe ─────────── */

test('LD-261: an assertion marked via "relay" mints a token marked relay, with no refresh token', async () => {
  const email = `relay-${sid()}@rawaroma.local`;
  await makeActiveUser({ email, roleCode: `role-${sid()}` });
  const result = await makeService().loginWithAssertion(signAssertion(claimsFor(email, { via: 'relay' })));
  const claims = await new JwtService(testConfig()).verifyAccess(result.accessToken);
  assert.equal(claims.via, 'relay');
  assert.equal(result.refreshToken, '', 'a relay session is never refreshed into an unmarked one');
});

test('LD-261: a hand-off assertion (no via, or via "handoff") mints an unmarked token, as before', async () => {
  const email = `handoff-${sid()}@rawaroma.local`;
  await makeActiveUser({ email, roleCode: `role-${sid()}` });
  const a = await makeService().loginWithAssertion(signAssertion(claimsFor(email)));
  const b = await makeService().loginWithAssertion(signAssertion(claimsFor(email, { via: 'handoff' })));
  assert.equal((await new JwtService(testConfig()).verifyAccess(a.accessToken)).via, undefined);
  assert.equal((await new JwtService(testConfig()).verifyAccess(b.accessToken)).via, undefined);
  assert.ok(a.refreshToken);
});

test('LD-261: an unknown via is refused, never read as a hand-off', async () => {
  const email = `via-${sid()}@rawaroma.local`;
  await makeActiveUser({ email, roleCode: `role-${sid()}` });
  await assert.rejects(makeService().loginWithAssertion(signAssertion(claimsFor(email, { via: 'browser' }))), /missing a required claim|AUTH_ASSERTION_INVALID/);
});

test('LD-261: the relay token alone cannot open POST /v1/formula-versions/:id/actual, even with the permission and a fresh step-up', async () => {
  const { NoRelayGuard, META_NO_RELAY } = await import('../../../backend-kernel/src/decorators/no-relay.decorator.js');
  const { FormulasController } = await import('../../../cluster-formula/src/formulas/formulas.controller.js');
  const email = `relay-dec-${sid()}@rawaroma.local`;
  await makeActiveUser({ email, roleCode: `role-${sid()}` });
  const nowSec = Math.floor(Date.now() / 1000);
  const result = await makeService().loginWithAssertion(signAssertion(claimsFor(email, { via: 'relay', target: 'vault', auth_time: nowSec })));
  const claims = await new JwtService(testConfig()).verifyAccess(result.accessToken);
  // The principal exactly as JwtAuthGuard builds it, holding the decrypt permission and a step-up from now.
  const principalFrom = (via: unknown) => ({
    userId: claims.sub, portal: claims.portal, roles: claims.roles, permissions: ['formula:actual:read'],
    permVersion: claims.pv, sessionId: claims.sid, iat: claims.iat, authTime: claims.authTime, ...(via ? { via } : {}),
  });
  const handler = (FormulasController.prototype as unknown as Record<string, object>).actual
    ?? Object.values(Object.getOwnPropertyDescriptors(FormulasController.prototype)).map((d) => d.value).find((v) => typeof v === 'function' && Reflect.getMetadata('path', v) === 'v1/formula-versions/:id/actual');
  assert.ok(handler, 'the decrypt handler is found');
  assert.equal(Reflect.getMetadata(META_NO_RELAY, handler!), true, 'the decrypt route is marked @NoRelay');
  const guards = (Reflect.getMetadata('__guards__', handler!) ?? []) as unknown[];
  assert.ok(guards.includes(NoRelayGuard), 'and carries the guard that enforces it');
  const ctx = (user: unknown) => ({ switchToHttp: () => ({ getRequest: () => ({ user }) }) }) as never;
  assert.throws(() => new NoRelayGuard().canActivate(ctx(principalFrom(claims.via))), (e: unknown) => (e as { status?: number }).status === 403);
  assert.equal(new NoRelayGuard().canActivate(ctx(principalFrom(undefined))), true, 'a hand-off session is judged by the route as before');
});

/* FEATURE-SWITCHES: `all.auth` is the sign-in kill-switch. Off: a Factory or Vault hand-off and every
   refresh are refused, in words, before a jti is spent; the Platform console's hand-off still signs in
   (it is where the switch is turned back on). On again: the same kind of assertion signs in. */
test('all.auth off refuses a Factory sign-in and a refresh in words; the Platform console still signs in; on restores', async () => {
  const email = `auth-switch-${sid()}@rawaroma.local`;
  await makeActiveUser({ email, roleCode: `role-${sid()}` });
  const config = testConfig();
  const flags = new FlagsService();
  flags.load([{ key: 'all.auth', state: 'off', targeting: null }]);
  const svc = new AuthService(db, new JwtService(config), testClient(), config, flags);
  const off = (e: unknown) => e instanceof DomainError && e.status === 503 && /Sign-in to the Factory and the Vault is switched off/.test(e.message);

  const factory = signAssertion(claimsFor(email));
  await assert.rejects(svc.loginWithAssertion(factory), off);
  await assert.rejects(svc.refresh('any-refresh-token'), off);
  const platform = await svc.loginWithAssertion(signAssertion(claimsFor(email, { target: 'platform' })));
  assert.ok(platform.accessToken, 'the Platform console must stay reachable to switch sign-in back on');

  flags.set({ key: 'all.auth', state: 'on', targeting: null });
  const back = await svc.loginWithAssertion(signAssertion(claimsFor(email)));
  assert.ok(back.accessToken);
  await assert.rejects(svc.refresh('any-refresh-token'), (e: unknown) => e instanceof DomainError && e.status === 401, 'on again: a refresh reaches the token check');
});

// REV-1 (+MAS-2): a leaver kept renewing. refresh() read only `is_active`; a row suspended through `status`
// (the dictionary-wide lifecycle column, which RAC OS's staff.access.revoked also writes) still refreshed, and
// the refresh token lived 30 days by default.
test('REV-1: refresh refuses an account suspended through status alone, and the refresh lifetime defaults to the RAC OS session (8 h)', async () => {
  const svc = makeService();
  const email = `rev1-${sid()}@rawaroma.local`;
  const userId = await makeActiveUser({ email, roleCode: `rev1-${sid()}` });
  const result = await svc.loginWithAssertion(signAssertion(claimsFor(email)));
  assert.ok(result.refreshToken);
  await db.update(userMaster).set({ status: 'SUSPENDED' }).where(eq(userMaster.userId, userId));
  await assert.rejects(() => svc.refresh(result.refreshToken), (err: any) => {
    assert.equal(err.code, 'AUTH_FORBIDDEN');
    return true;
  });
  assert.equal(testConfig().get('JWT_REFRESH_TTL'), 8 * 60 * 60);
});
