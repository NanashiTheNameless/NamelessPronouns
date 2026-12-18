import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { skip, insertUser, uniqueSuffix } from './helpers/app-harness.js';
let db, eligibility, bans, newId, keyedHash, encrypt, config;
const req = { headers: {}, ip: '198.51.100.23' };
before(async () => {
  if (skip) return;
  db = (await import('../src/db/index.js')).default;
  eligibility = await import('../src/auth/eligibility.js');
  bans = await import('../src/bans.js');
  ({ newId } = await import('../src/util/ids.js'));
  ({ keyedHash, encrypt } = await import('../src/util/crypto.js'));
  config = (await import('../src/config.js')).default;
});
after(async () => {
  if (skip) return;
  await db.close().catch(() => {});
});
async function makeUser(prefix, { status = 'approved', verified = true } = {}) {
  const suffix = uniqueSuffix();
  const email = `${prefix}-${suffix}@eligibility-${suffix}.example`;
  const id = await insertUser({ email, password: 'eligibility-test-Passphrase1!', status });
  if (!verified) await db.query('UPDATE users SET email_verified_at = NULL WHERE id = ?', [id]);
  const { rows } = await db.query('SELECT id, email, signup_status, email_verified_at FROM users WHERE id = ?', [id]);
  return rows[0];
}
async function suspend(userId, status = 'pending') {
  const suffix = uniqueSuffix();
  const now = Date.now();
  const ruleId = newId();
  const versionId = newId();
  const flagId = newId();
  const enc = encrypt(config.CONTENT_FLAG_ENCRYPTION_KEY, `blocked ${suffix}`);
  const id = newId();
  await db.batch([
    { sql: 'INSERT INTO content_rules (id, current_version_id, created_at, updated_at) VALUES (?, ?, ?, ?)', params: [ruleId, versionId, now, now] },
    { sql: `INSERT INTO content_rule_versions (id, rule_id, version, rule_type, match_value, category, severity, mode, explanation, created_at)
            VALUES (?, ?, 1, 'exact_field', ?, 'test_category', 'warning', 'enforcing', 'x', ?)`, params: [versionId, ruleId, `blocked ${suffix}`, now] },
    { sql: `INSERT INTO content_flags
              (id, user_id, rule_version_id, field_type, attempted_ciphertext, attempted_nonce,
               idempotency_key_hash, policy_category, severity, mode, warned_at, created_at)
            VALUES (?, ?, ?, 'display_name', ?, ?, ?, 'test_category', 'warning', 'enforcing', ?, ?)`,
      params: [flagId, userId, versionId, enc.ciphertext, enc.nonce, keyedHash(`elig-${suffix}`), now, now] },
    { sql: `INSERT INTO content_suspensions (id, user_id, trigger_flag_id, active_user_key, status, threshold_count, window_hours, created_at)
            VALUES (?, ?, ?, ?, ?, 3, 24, ?)`,
      params: [id, userId, flagId, ['pending', 'extended'].includes(status) ? userId : null, status, now] },
  ]);
  return id;
}
test('an approved verified user is allowed with an unrestricted session', { skip }, async () => {
  const user = await makeUser('ok');
  assert.deepEqual(await eligibility.checkLoginEligibility(req, user), { allowed: true, restricted: false, next: '/dashboard' });
});
test('a user ban is reported as banned and audited', { skip }, async () => {
  const user = await makeUser('banned');
  const banId = await bans.createBan({ type: 'user', value: user.id, scope: 'account' });
  assert.deepEqual(await eligibility.checkLoginEligibility(req, user), { allowed: false, reason: 'banned' });
  const audit = await db.query("SELECT target FROM audit_events WHERE event_type = 'ban.login_blocked' AND subject_user_id = ?", [user.id]);
  assert.equal(audit.rows.length, 1);
  assert.equal(audit.rows[0].target, banId);
});
test('an email ban is matched through accountBanForUser', { skip }, async () => {
  const user = await makeUser('emailban');
  await bans.createBan({ type: 'email', value: user.email, scope: 'both' });
  assert.ok(await eligibility.accountBanForUser(req, user));
  assert.equal((await eligibility.checkLoginEligibility(req, user)).reason, 'banned');
});
test('a viewing-only ban does not block sign-in', { skip }, async () => {
  const user = await makeUser('viewban');
  await bans.createBan({ type: 'user', value: user.id, scope: 'viewing' });
  assert.equal(await eligibility.accountBanForUser(req, user), null);
  assert.equal((await eligibility.checkLoginEligibility(req, user)).allowed, true);
});
test('a ban outranks a pending signup', { skip }, async () => {
  const user = await makeUser('banpending', { status: 'pending' });
  await bans.createBan({ type: 'user', value: user.id, scope: 'account' });
  assert.equal((await eligibility.checkLoginEligibility(req, user)).reason, 'banned');
});
test('a pending signup is reported as pending', { skip }, async () => {
  const user = await makeUser('pending', { status: 'pending' });
  assert.deepEqual(await eligibility.checkLoginEligibility(req, user), { allowed: false, reason: 'pending' });
});
test('denied, terminated and unverified users are not approved', { skip }, async () => {
  for (const [prefix, opts] of [['denied', { status: 'denied' }], ['terminated', { status: 'terminated' }], ['unverified', { verified: false }]]) {
    const user = await makeUser(prefix, opts);
    assert.deepEqual(await eligibility.checkLoginEligibility(req, user), { allowed: false, reason: 'not_approved' }, prefix);
  }
});
test('an active content suspension gives a restricted session', { skip }, async () => {
  const user = await makeUser('suspended');
  await suspend(user.id, 'pending');
  assert.equal(await eligibility.hasActiveContentSuspension(user.id), true);
  assert.deepEqual(await eligibility.checkLoginEligibility(req, user), { allowed: true, restricted: true, next: '/account/suspended' });
  const extended = await makeUser('extended');
  await suspend(extended.id, 'extended');
  assert.equal((await eligibility.checkLoginEligibility(req, extended)).restricted, true);
});
test('a resolved content suspension does not restrict', { skip }, async () => {
  const user = await makeUser('restored');
  await suspend(user.id, 'restored');
  assert.equal(await eligibility.hasActiveContentSuspension(user.id), false);
  assert.deepEqual(await eligibility.checkLoginEligibility(req, user), { allowed: true, restricted: false, next: '/dashboard' });
});
