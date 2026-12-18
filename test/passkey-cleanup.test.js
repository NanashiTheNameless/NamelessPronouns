import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import * as H from './helpers/app-harness.js';
const { skip, jar, get, post, insertUser, loginAs, freshen, csrfFrom, uniqueSuffix } = H;
const ownerPassword = 'cleanup-owner-Passphrase1!';
const userPassword = 'cleanup-user-Passphrase1!';
let owner;
let ownerJar;
let csrf;
let bystander;
let ruleVersionId;
before(async () => {
  if (skip) return;
  await H.startApp();
  const suffix = uniqueSuffix();
  const { newId } = await import('../src/util/ids.js');
  owner = { email: `cleanup-owner-${suffix}@allowed-${suffix}.example` };
  owner.id = await insertUser({ email: owner.email, password: ownerPassword, status: 'approved', role: 'owner' });
  ownerJar = jar();
  await loginAs(ownerJar, owner.email, ownerPassword);
  await freshen(ownerJar, owner.email, ownerPassword, '/admin/users');
  const page = await (await get('/admin/users', ownerJar)).text();
  csrf = csrfFrom(page);
  assert.ok(csrf, 'the owner reached the fresh admin directory');
  bystander = await makeUser('bystander');
  await seedPasskeys(bystander.id, { passkeyOnly: true });
  ruleVersionId = newId();
  const ruleId = `cleanup-rule-${suffix}`;
  const now = Date.now();
  await H.db.batch([
    { sql: 'INSERT INTO content_rules (id, current_version_id, created_at, updated_at) VALUES (?, ?, ?, ?)', params: [ruleId, ruleVersionId, now, now] },
    { sql: `INSERT INTO content_rule_versions
              (id, rule_id, version, rule_type, match_value, category, severity, mode, explanation, created_at)
            VALUES (?, ?, 1, 'exact_field', ?, 'test_category', 'warning', 'enforcing', 'Cleanup test rule', ?)`,
      params: [ruleVersionId, ruleId, `cleanup never matches ${suffix}`, now] },
  ]);
});
after(async () => {
  if (skip) return;
  await H.stopApp();
});
async function makeUser(label, { status = 'approved' } = {}) {
  const suffix = uniqueSuffix();
  const email = `cleanup-${label}-${suffix}@allowed-${suffix}.example`;
  const id = await insertUser({ email, password: userPassword, status });
  return { id, email };
}
async function seedPasskeys(userId, { passkeyOnly = true, expiresAt = Date.now() + 600000 } = {}) {
  const { newId } = await import('../src/util/ids.js');
  const now = Date.now();
  await H.db.batch([
    {
      sql: `INSERT INTO webauthn_credentials (id, user_id, credential_id, public_key, sign_count, backed_up, device_type, name, created_at)
            VALUES (?, ?, ?, 'cleanup-public-key', 0, 0, 'singleDevice', 'Cleanup key', ?)`,
      params: [newId(), userId, `cleanup-cred-${newId()}`, now],
    },
    {
      sql: `INSERT INTO webauthn_challenges (id, purpose, user_id, challenge_hash, expires_at, created_at)
            VALUES (?, 'second_factor', ?, 'cleanup-hash', ?, ?)`,
      params: [newId(), userId, expiresAt, now],
    },
    { sql: 'UPDATE users SET password_login_disabled = ? WHERE id = ?', params: [passkeyOnly ? 1 : 0, userId] },
  ]);
}
async function passkeyState(userId) {
  const count = async (table) => Number((await H.db.query(`SELECT COUNT(*) AS count FROM ${table} WHERE user_id = ?`, [userId])).rows[0].count);
  const user = (await H.db.query('SELECT password_login_disabled FROM users WHERE id = ?', [userId])).rows[0];
  return {
    credentials: await count('webauthn_credentials'),
    challenges: await count('webauthn_challenges'),
    passwordLoginDisabled: user ? Number(user.password_login_disabled) : null,
  };
}
async function assertPermanent(userId, { deleted = false } = {}) {
  assert.deepEqual(await passkeyState(userId), { credentials: 0, challenges: 0, passwordLoginDisabled: deleted ? null : 0 });
}
async function assertTemporary(userId) {
  assert.deepEqual(await passkeyState(userId), { credentials: 1, challenges: 0, passwordLoginDisabled: 1 });
}
async function assertBystanderUntouched() {
  assert.deepEqual(await passkeyState(bystander.id), { credentials: 1, challenges: 1, passwordLoginDisabled: 1 });
}
async function makeSuspension(userId) {
  const { newId } = await import('../src/util/ids.js');
  const { encrypt, keyedHash } = await import('../src/util/crypto.js');
  const config = (await import('../src/config.js')).default;
  const flagId = newId();
  const suspensionId = newId();
  const now = Date.now();
  const encrypted = encrypt(config.CONTENT_FLAG_ENCRYPTION_KEY, 'cleanup value');
  await H.db.batch([
    {
      sql: `INSERT INTO content_flags
              (id, user_id, rule_version_id, field_type, attempted_ciphertext, attempted_nonce,
               idempotency_key_hash, policy_category, severity, mode, warned_at, created_at)
            VALUES (?, ?, ?, 'display_name', ?, ?, ?, 'test_category', 'warning', 'enforcing', ?, ?)`,
      params: [flagId, userId, ruleVersionId, encrypted.ciphertext, encrypted.nonce, keyedHash(`cleanup-${flagId}`), now, now],
    },
    {
      sql: `INSERT INTO content_suspensions
              (id, user_id, trigger_flag_id, active_user_key, threshold_count, window_hours, created_at)
            VALUES (?, ?, ?, ?, 3, 24, ?)`,
      params: [suspensionId, userId, flagId, userId, now],
    },
  ]);
  return suspensionId;
}
const DECISION_CONFIRMATIONS = {
  extended: 'EXTEND SUSPENSION', terminated: 'TERMINATE ACCOUNT', banned: 'BAN ACCOUNT',
};
async function decideSuspension(action) {
  const target = await makeUser(`suspension-${action}`);
  await seedPasskeys(target.id);
  const suspensionId = await makeSuspension(target.id);
  const res = await post(`/admin/suspensions/${suspensionId}/decision`, {
    _csrf: csrf, action, reason: 'Reviewed during the passkey cleanup test.',
    confirmation: DECISION_CONFIRMATIONS[action] || '', ban_scope: 'account',
  }, ownerJar);
  assert.equal(res.status, 302);
  assert.equal((await H.db.query('SELECT status FROM content_suspensions WHERE id = ?', [suspensionId])).rows[0].status, action);
  return target;
}
for (const action of ['terminated', 'banned']) {
  test(`suspension decision ${action} removes passkeys, challenges and passkey-only`, { skip }, async () => {
    const target = await decideSuspension(action);
    await assertPermanent(target.id);
    await assertBystanderUntouched();
  });
}
for (const action of ['cleared', 'restored', 'extended']) {
  test(`suspension decision ${action} keeps passkeys and removes only challenges`, { skip }, async () => {
    const target = await decideSuspension(action);
    await assertTemporary(target.id);
    await assertBystanderUntouched();
  });
}
test('administrator recovery completion removes passkeys and turns off passkey-only', { skip }, async () => {
  const { newId, newToken } = await import('../src/util/ids.js');
  const { keyedHash } = await import('../src/util/crypto.js');
  const target = await makeUser('recovery');
  await seedPasskeys(target.id);
  const token = newToken();
  const now = Date.now();
  await H.db.query(
    `INSERT INTO recovery_cases
       (id, user_id, active_user_key, status, evidence_category, reason, opened_by, decided_by,
        recovery_token_hash, recovery_expires_at, created_at, decided_at)
     VALUES (?, ?, ?, 'approved', 'mailbox_and_offline_record', 'Cleanup test recovery', ?, ?, ?, ?, ?, ?)`,
    [newId(), target.id, target.id, owner.id, owner.id, keyedHash(token), now + 1800000, now, now],
  );
  const browser = jar();
  await get('/consent', browser);
  await post('/consent', { policies: 'on', age18: 'on', next: `/account/recovery/${token}` }, browser);
  const newPassword = 'cleanup-recovered-Passphrase1!';
  const res = await post(`/account/recovery/${token}`, { password: newPassword, confirm_password: newPassword }, browser);
  assert.equal(res.status, 200);
  await assertPermanent(target.id);
  await assertBystanderUntouched();
});
test('account state terminated removes passkeys, challenges and passkey-only', { skip }, async () => {
  const target = await makeUser('state-terminated');
  await seedPasskeys(target.id);
  const res = await post(`/admin/accounts/${target.id}/state`, {
    _csrf: csrf, signup_status: 'terminated', reason: 'Terminated by the cleanup test.', confirmation: 'CHANGE ACCOUNT STATE',
  }, ownerJar);
  assert.equal(res.status, 302);
  assert.equal((await H.db.query('SELECT signup_status FROM users WHERE id = ?', [target.id])).rows[0].signup_status, 'terminated');
  await assertPermanent(target.id);
  await assertBystanderUntouched();
});
test('account state changes other than termination leave passkeys alone', { skip }, async () => {
  const target = await makeUser('state-pending');
  await seedPasskeys(target.id);
  const res = await post(`/admin/accounts/${target.id}/state`, {
    _csrf: csrf, signup_status: 'pending', reason: 'Returned by the cleanup test.', confirmation: 'CHANGE ACCOUNT STATE',
  }, ownerJar);
  assert.equal(res.status, 302);
  assert.deepEqual(await passkeyState(target.id), { credentials: 1, challenges: 1, passwordLoginDisabled: 1 });
  await assertBystanderUntouched();
});
test('an account ban from the account page removes passkeys', { skip }, async () => {
  const target = await makeUser('account-ban');
  await seedPasskeys(target.id);
  const res = await post(`/admin/accounts/${target.id}/ban`, {
    _csrf: csrf, scope: 'account', reason: 'Banned by the cleanup test.', confirmation: 'BAN ACCOUNT',
  }, ownerJar);
  assert.equal(res.status, 302);
  await assertPermanent(target.id);
  await assertBystanderUntouched();
});
test('a user-target ban from ban management removes passkeys', { skip }, async () => {
  const target = await makeUser('managed-ban');
  await seedPasskeys(target.id);
  const res = await post('/admin/bans', {
    _csrf: csrf, target_type: 'user', scope: 'both', target: target.id, reason: 'Banned by the cleanup test.', confirmation: 'CREATE BAN',
  }, ownerJar);
  assert.equal(res.status, 302);
  await assertPermanent(target.id);
  await assertBystanderUntouched();
});
test('a viewing-only user ban keeps passkeys because sign-in is still allowed', { skip }, async () => {
  const target = await makeUser('viewing-ban');
  await seedPasskeys(target.id);
  const res = await post('/admin/bans', {
    _csrf: csrf, target_type: 'user', scope: 'viewing', target: target.id, reason: 'Banned by the cleanup test.', confirmation: 'CREATE BAN',
  }, ownerJar);
  assert.equal(res.status, 302);
  assert.deepEqual(await passkeyState(target.id), { credentials: 1, challenges: 1, passwordLoginDisabled: 1 });
  await assertBystanderUntouched();
});
test('createBan removes passkeys only for user targets', { skip }, async () => {
  const { createBan } = await import('../src/bans.js');
  const emailTarget = await makeUser('email-ban');
  await seedPasskeys(emailTarget.id);
  await createBan({ type: 'email', value: emailTarget.email, scope: 'account', reason: 'cleanup test' });
  assert.deepEqual(await passkeyState(emailTarget.id), { credentials: 1, challenges: 1, passwordLoginDisabled: 1 });
  const userTarget = await makeUser('user-ban');
  await seedPasskeys(userTarget.id);
  await createBan({ type: 'user', value: userTarget.id, scope: 'account', reason: 'cleanup test' });
  await assertPermanent(userTarget.id);
  await assertBystanderUntouched();
});
test('a time-limited user ban keeps passkeys because it is not permanent', { skip }, async () => {
  const { createBan } = await import('../src/bans.js');
  const target = await makeUser('timed-ban');
  await seedPasskeys(target.id);
  await createBan({ type: 'user', value: target.id, scope: 'account', reason: 'cleanup test', expiresAt: Date.now() + 86400000 });
  assert.deepEqual(await passkeyState(target.id), { credentials: 1, challenges: 1, passwordLoginDisabled: 1 });
  await assertBystanderUntouched();
});
test('immediate deletion removes passkeys and challenges', { skip }, async () => {
  const target = await makeUser('delete-now');
  await seedPasskeys(target.id);
  const res = await post(`/admin/accounts/${target.id}/delete/now`, {
    _csrf: csrf, reason: 'Deleted by the cleanup test.', confirmation: 'DELETE IMMEDIATELY',
  }, ownerJar);
  assert.equal(res.status, 302);
  await assertPermanent(target.id, { deleted: true });
  await assertBystanderUntouched();
});
test('purgeDeletion removes passkeys and challenges', { skip }, async () => {
  const { purgeDeletion } = await import('../src/maintenance.js');
  const { newId } = await import('../src/util/ids.js');
  const target = await makeUser('purge-deletion');
  await seedPasskeys(target.id);
  const id = newId();
  const now = Date.now();
  await H.db.query(
    `INSERT INTO deletion_requests (id, user_id, active_user_key, status, requested_at, purge_after)
     VALUES (?, ?, ?, 'pending', ?, ?)`,
    [id, target.id, target.id, now, now],
  );
  assert.equal(await purgeDeletion({ id, user_id: target.id }, now), true);
  await assertPermanent(target.id, { deleted: true });
  await assertBystanderUntouched();
});
test('purgeDeniedSignups removes passkeys and challenges', { skip }, async () => {
  const { purgeDeniedSignups, DENIED_RETENTION_MS } = await import('../src/maintenance.js');
  const target = await makeUser('purge-denied', { status: 'denied' });
  const now = Date.now();
  await H.db.query('UPDATE users SET decided_at = ? WHERE id = ?', [now - DENIED_RETENTION_MS - 1000, target.id]);
  await seedPasskeys(target.id);
  await purgeDeniedSignups(now);
  await assertPermanent(target.id, { deleted: true });
  await assertBystanderUntouched();
});
test('scheduled deletion by staff keeps passkeys and removes only challenges', { skip }, async () => {
  const target = await makeUser('scheduled-delete');
  await seedPasskeys(target.id);
  const res = await post(`/admin/accounts/${target.id}/delete`, {
    _csrf: csrf, reason: 'Scheduled by the cleanup test.', confirmation: 'DELETE ACCOUNT',
  }, ownerJar);
  assert.equal(res.status, 302);
  assert.equal((await H.db.query("SELECT COUNT(*) AS count FROM deletion_requests WHERE user_id = ? AND status = 'pending'", [target.id])).rows[0].count, '1');
  await assertTemporary(target.id);
  await assertBystanderUntouched();
});
test('emergency session revoke keeps passkeys and removes only challenges', { skip }, async () => {
  const target = await makeUser('emergency-revoke');
  await seedPasskeys(target.id);
  const res = await post(`/admin/accounts/${target.id}/revoke-sessions`, {
    _csrf: csrf, confirmation: 'REVOKE ALL SESSIONS',
  }, ownerJar);
  assert.equal(res.status, 302);
  await assertTemporary(target.id);
  await assertBystanderUntouched();
});
test('automatic content suspension keeps passkeys and removes only challenges', { skip }, async () => {
  const { newId } = await import('../src/util/ids.js');
  const suffix = uniqueSuffix();
  const target = await makeUser('auto-suspension');
  const profileId = newId();
  const ruleId = `cleanup-critical-${suffix}`;
  const versionId = newId();
  const blockedValue = `Cleanup Blocked ${suffix}`;
  const now = Date.now();
  await H.db.batch([
    { sql: 'INSERT INTO profiles (id, owner_user_id, username, username_display, display_name, published, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)',
      params: [profileId, target.id, `cleanup${suffix}`.slice(0, 30).toLowerCase(), `Cleanup${suffix}`.slice(0, 30), 'Safe Name', now, now] },
    { sql: 'INSERT INTO content_rules (id, current_version_id, created_at, updated_at) VALUES (?, ?, ?, ?)', params: [ruleId, versionId, now, now] },
    { sql: `INSERT INTO content_rule_versions
              (id, rule_id, version, rule_type, match_value, category, severity, mode, explanation, created_at)
            VALUES (?, ?, 1, 'exact_field', ?, 'test_category', 'critical', 'enforcing', 'Cleanup critical rule', ?)`,
      params: [versionId, ruleId, blockedValue.toLowerCase(), now] },
  ]);
  const cookies = jar();
  await loginAs(cookies, target.email, userPassword);
  await seedPasskeys(target.id);
  const page = await (await get(`/profiles/${profileId}/edit`, cookies)).text();
  const res = await post(`/profiles/${profileId}/edit`, {
    _csrf: csrfFrom(page),
    _save_id: /name="_save_id" value="([^"]+)"/.exec(page)[1],
    display_name: blockedValue,
    description: '',
    notes: '',
    published: 'on',
  }, cookies);
  assert.equal(res.status, 422);
  assert.equal((await H.db.query("SELECT COUNT(*) AS count FROM content_suspensions WHERE user_id = ? AND status = 'pending'", [target.id])).rows[0].count, '1');
  await assertTemporary(target.id);
  await assertBystanderUntouched();
});
test('forced password reset for everyone deletes passkey challenges, never credentials', async () => {
  const source = await readFile(new URL('../src/password-mandates.js', import.meta.url), 'utf8');
  assert.match(source, /DELETE FROM webauthn_challenges WHERE user_id IN \(SELECT id FROM users WHERE signup_status = 'approved'\)/);
  assert.doesNotMatch(source, /webauthn_credentials/);
});
test('maintenance expires passkey challenges and keeps live ones', { skip }, async () => {
  const { runMaintenance } = await import('../src/maintenance.js');
  const { newId } = await import('../src/util/ids.js');
  const target = await makeUser('maintenance');
  await seedPasskeys(target.id, { expiresAt: Date.now() - 1000 });
  const liveId = newId();
  await H.db.query(
    `INSERT INTO webauthn_challenges (id, purpose, user_id, challenge_hash, expires_at, created_at)
     VALUES (?, 'reauth', ?, 'live-hash', ?, ?)`,
    [liveId, target.id, Date.now() + 600000, Date.now()],
  );
  const summary = await runMaintenance({ now: Date.now(), log: () => {} });
  assert.ok(summary.webauthn_challenges >= 1);
  const left = await H.db.query('SELECT id FROM webauthn_challenges WHERE user_id = ?', [target.id]);
  assert.deepEqual(left.rows.map((row) => row.id), [liveId]);
  assert.equal((await passkeyState(target.id)).credentials, 1);
  await assertBystanderUntouched();
});
