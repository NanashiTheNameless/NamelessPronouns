import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import * as h from './helpers/app-harness.js';
import { createSoftAuthenticator } from './helpers/soft-authenticator.js';
const { skip, jar, get, post, postJson, insertUser, uniqueSuffix, solveAltcha } = h;
const ORIGIN = 'https://test.example.com';
const RP_ID = 'test.example.com';
const PASSWORD = 'passkey-login-Passphrase1!';
const PASSKEY_FAILED = 'Passkey sign-in failed. Try again or use your password.';
let db, webauthn, bans, keyedHash, newId, encrypt, config, policy;
before(async () => {
  if (skip) return;
  await h.startApp();
  db = h.db;
  webauthn = await import('../src/auth/webauthn.js');
  bans = await import('../src/bans.js');
  ({ keyedHash, encrypt } = await import('../src/util/crypto.js'));
  ({ newId } = await import('../src/util/ids.js'));
  config = (await import('../src/config.js')).default;
  policy = await import('../src/policy.js');
});
beforeEach(() => {
  if (skip) return;
  h.ratelimit._reset();
});
after(async () => {
  if (skip) return;
  await h.stopApp();
});
function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
async function makeUser(prefix, { status = 'approved', verified = true } = {}) {
  const suffix = uniqueSuffix();
  const email = `${prefix}-${suffix}@passkey-${suffix}.example`;
  const id = await insertUser({ email, password: PASSWORD, status });
  if (!verified) await db.query('UPDATE users SET email_verified_at = NULL WHERE id = ?', [id]);
  const now = Date.now();
  await db.query(
    `INSERT INTO policy_acceptances (id, user_id, terms_version, privacy_version, age_18_attested_at, accepted_at, keyed_ip_hash)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [newId(), id, policy.TERMS_VERSION, policy.PRIVACY_VERSION, now, now, 'test'],
  );
  return { id, email };
}
async function registerPasskey(user, auth = createSoftAuthenticator({ origin: ORIGIN, rpID: RP_ID })) {
  let cookie = null;
  const fakeRes = { cookie(name, value) { cookie = value; }, clearCookie() {} };
  const options = await webauthn.registrationOptions(fakeRes, { user, sessionId: null, now: Date.now() });
  const response = auth.register(options);
  const fakeReq = { cookies: { [webauthn.CHALLENGE_COOKIE]: cookie } };
  await webauthn.verifyRegistration(fakeReq, fakeRes, { user, sessionId: null, response, name: 'Test key', now: Date.now() });
  return { auth, credentialId: response.id };
}
async function consented(cookies = jar()) {
  await get('/consent', cookies);
  await post('/consent', { policies: 'on', age18: 'on', next: '/' }, cookies);
  return cookies;
}
async function passkeyOptions(cookies, path = '/login/passkey/options') {
  const res = await postJson(cookies, path, {});
  assert.equal(res.status, 200, `${path} returns options`);
  return (await res.json()).publicKey;
}
async function passwordlessAttempt(auth, cookies = null) {
  const browser = cookies || await consented();
  const options = await passkeyOptions(browser);
  const assertion = auth.assert(options);
  const res = await post('/login/passkey', { passkey_assertion: JSON.stringify(assertion) }, browser);
  return { res, browser, assertion };
}
async function passwordAttempt(email, password, cookies = null) {
  const browser = cookies || await consented();
  const page = await get('/login', browser);
  const altcha = await solveAltcha(await page.text());
  const res = await post('/login', { email, password, altcha }, browser);
  return { res, browser };
}
async function passwordStep(email) {
  h.outbox.length = 0;
  const { res, browser } = await passwordAttempt(email, PASSWORD);
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/login/2fa');
  return browser;
}
async function auditRows(type, userId) {
  const { rows } = await db.query('SELECT target, detail FROM audit_events WHERE event_type = ? AND subject_user_id = ?', [type, userId]);
  return rows;
}
async function suspend(userId) {
  const suffix = uniqueSuffix();
  const now = Date.now();
  const ruleId = newId();
  const versionId = newId();
  const flagId = newId();
  const enc = encrypt(config.CONTENT_FLAG_ENCRYPTION_KEY, `blocked ${suffix}`);
  await db.batch([
    { sql: 'INSERT INTO content_rules (id, current_version_id, created_at, updated_at) VALUES (?, ?, ?, ?)', params: [ruleId, versionId, now, now] },
    { sql: `INSERT INTO content_rule_versions (id, rule_id, version, rule_type, match_value, category, severity, mode, explanation, created_at)
            VALUES (?, ?, 1, 'exact_field', ?, 'test_category', 'warning', 'enforcing', 'x', ?)`, params: [versionId, ruleId, `blocked ${suffix}`, now] },
    { sql: `INSERT INTO content_flags
              (id, user_id, rule_version_id, field_type, attempted_ciphertext, attempted_nonce,
               idempotency_key_hash, policy_category, severity, mode, warned_at, created_at)
            VALUES (?, ?, ?, 'display_name', ?, ?, ?, 'test_category', 'warning', 'enforcing', ?, ?)`,
      params: [flagId, userId, versionId, enc.ciphertext, enc.nonce, keyedHash(`pk-${suffix}`), now, now] },
    { sql: `INSERT INTO content_suspensions (id, user_id, trigger_flag_id, active_user_key, threshold_count, window_hours, created_at)
            VALUES (?, ?, ?, ?, 3, 24, ?)`,
      params: [newId(), userId, flagId, userId, now] },
  ]);
}
test('login options are JSON with an empty allow list, required verification and the configured RP ID', { skip }, async () => {
  const browser = await consented();
  const res = await postJson(browser, '/login/passkey/options', {});
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /application\/json/);
  assert.match(res.headers.get('cache-control'), /no-store/);
  const body = await res.json();
  assert.deepEqual(Object.keys(body), ['publicKey']);
  assert.equal(body.publicKey.rpId, RP_ID);
  assert.equal(body.publicKey.userVerification, 'required');
  assert.deepEqual(body.publicKey.allowCredentials, []);
  assert.equal(typeof body.publicKey.challenge, 'string');
  assert.ok(browser.get('np_wa'), 'challenge cookie set');
  const spoofed = await postJson(browser, '/login/passkey/options', {}, { headers: { 'x-forwarded-host': 'evil.example' } });
  assert.equal(spoofed.status, 200);
  assert.equal((await spoofed.json()).publicKey.rpId, RP_ID, 'RP ID never comes from request headers');
});
test('cross-site requests to the new endpoints are blocked by CSRF protection', { skip }, async () => {
  const browser = await consented();
  for (const path of ['/login/passkey/options', '/login/2fa/passkey/options', '/forgot-password/x/passkey/options']) {
    const res = await postJson(browser, path, {}, { headers: { origin: 'https://evil.example' } });
    assert.equal(res.status, 403, path);
  }
  const res = await fetch(`${h.base}/login/passkey`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://evil.example', cookie: browser.header() },
    body: 'passkey_assertion=%7B%7D',
    redirect: 'manual',
  });
  assert.equal(res.status, 403);
});
test('passwordless passkey sign-in issues a session and lands on the dashboard', { skip }, async () => {
  const user = await makeUser('pwless');
  const { auth, credentialId } = await registerPasskey(user);
  h.outbox.length = 0;
  const { res, browser } = await passwordlessAttempt(auth);
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/dashboard');
  assert.ok(browser.get('np_sid'), 'session cookie issued');
  assert.equal(browser.get('np_wa'), undefined, 'challenge cookie cleared');
  const dash = await get('/dashboard', browser);
  assert.equal(dash.status, 200);
  const events = await auditRows('login.success_passkey', user.id);
  assert.equal(events.length, 1);
  assert.doesNotMatch(JSON.stringify(events), new RegExp(escapeRe(credentialId)));
  const handle = (await db.query('SELECT webauthn_user_handle FROM users WHERE id = ?', [user.id])).rows[0].webauthn_user_handle;
  assert.doesNotMatch(JSON.stringify(events), new RegExp(escapeRe(handle)));
  assert.ok(h.outbox.some((m) => m.to === user.email && /sign-in/i.test(m.text)), 'security notice sent');
  const used = await db.query('SELECT last_used_at, sign_count FROM webauthn_credentials WHERE user_id = ?', [user.id]);
  assert.ok(Number(used.rows[0].last_used_at) > 0);
  assert.equal(Number(used.rows[0].sign_count), 1);
});
test('passwordless sign-in for ineligible users behaves like password login', { skip }, async () => {
  const cases = [
    ['banned', {}, 401],
    ['denied', { status: 'denied' }, 401],
    ['terminated', { status: 'terminated' }, 401],
    ['unverified', { verified: false }, 401],
    ['pending', { status: 'pending' }, 403],
  ];
  for (const [label, opts, status] of cases) {
    const user = await makeUser(`inelig-${label}`, opts);
    const { auth } = await registerPasskey(user);
    if (label === 'banned') await bans.createBan({ type: 'user', value: user.id, scope: 'account' });
    const pw = await passwordAttempt(user.email, PASSWORD);
    assert.equal(pw.res.status, status, `${label}: password login status`);
    assert.equal(pw.browser.get('np_pending'), undefined, `${label}: no 2FA step`);
    const pwBody = await pw.res.text();
    const { res, browser } = await passwordlessAttempt(auth);
    assert.equal(res.status, status, `${label}: passkey status`);
    assert.equal(browser.get('np_sid'), undefined, `${label}: no session`);
    const body = await res.text();
    if (status === 403) {
      assert.equal(body, pwBody, 'pending page is identical');
      assert.match(body, /awaiting approval/);
    } else {
      assert.match(body, new RegExp(escapeRe(PASSKEY_FAILED)));
      assert.match(pwBody, /Incorrect email or password/);
    }
    assert.equal((await auditRows('login.success_passkey', user.id)).length, 0);
  }
});
test('a content-suspended user gets a restricted session', { skip }, async () => {
  const user = await makeUser('pk-suspended');
  const { auth } = await registerPasskey(user);
  await suspend(user.id);
  const { res, browser } = await passwordlessAttempt(auth);
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/account/suspended');
  const dash = await get('/dashboard', browser);
  assert.equal(dash.headers.get('location'), '/account/suspended');
  const session = await db.query('SELECT restricted FROM sessions WHERE user_id = ? AND revoked_at IS NULL', [user.id]);
  assert.equal(Number(session.rows[0].restricted), 1);
});
test('a passkey assertion cannot be replayed, reused after new options, or moved to another browser', { skip }, async () => {
  const user = await makeUser('pk-replay');
  const { auth } = await registerPasskey(user);
  const first = await passwordlessAttempt(auth);
  assert.equal(first.res.headers.get('location'), '/dashboard');
  const replayBrowser = await consented();
  await passkeyOptions(replayBrowser);
  let res = await post('/login/passkey', { passkey_assertion: JSON.stringify(first.assertion) }, replayBrowser);
  assert.equal(res.status, 401, 'replay with a fresh challenge cookie fails');
  const a = await consented();
  const b = await consented();
  const optionsA = await passkeyOptions(a);
  const assertion = auth.assert(optionsA);
  res = await post('/login/passkey', { passkey_assertion: JSON.stringify(assertion) }, b);
  assert.equal(res.status, 401, 'no challenge cookie in the other browser');
  await passkeyOptions(b);
  res = await post('/login/passkey', { passkey_assertion: JSON.stringify(assertion) }, b);
  assert.equal(res.status, 401, 'the other browser has a different challenge');
  const cookieA = a.get('np_wa');
  res = await post('/login/passkey', { passkey_assertion: JSON.stringify(assertion) }, a);
  assert.equal(res.headers.get('location'), '/dashboard', 'the original browser still completes its own ceremony');
  assert.equal(a.get('np_wa'), undefined, 'challenge cookie cleared');
  const copy = await consented();
  copy.set('np_wa', cookieA);
  res = await post('/login/passkey', { passkey_assertion: JSON.stringify(assertion) }, copy);
  assert.equal(res.status, 401, 'a consumed challenge cannot be used again even with its cookie');
});
test('an expired or wrong-purpose challenge is rejected', { skip }, async () => {
  const user = await makeUser('pk-expired');
  const { auth } = await registerPasskey(user);
  const browser = await consented();
  const options = await passkeyOptions(browser);
  await db.query("UPDATE webauthn_challenges SET expires_at = ? WHERE purpose = 'login' AND used = 0", [Date.now() - 1]);
  let res = await post('/login/passkey', { passkey_assertion: JSON.stringify(auth.assert(options)) }, browser);
  assert.equal(res.status, 401);
  const resetUser = await makeUser('pk-purpose');
  const reg = await registerPasskey(resetUser);
  const resetBrowser = await consented();
  const token = await requestReset(resetBrowser, resetUser.email);
  const resetOptions = await passkeyOptions(resetBrowser, `${token.path}/passkey/options`);
  res = await post('/login/passkey', { passkey_assertion: JSON.stringify(reg.auth.assert(resetOptions)) }, resetBrowser);
  assert.equal(res.status, 401, 'a reset challenge cannot sign in');
  res = await post('/login/passkey', { passkey_assertion: 'not json' }, browser);
  assert.equal(res.status, 401);
  res = await post('/login/passkey', {}, browser);
  assert.equal(res.status, 401);
});
test('passkey as second factor completes /login/2fa; another user passkey does not', { skip }, async () => {
  const user = await makeUser('pk-2fa');
  const other = await makeUser('pk-2fa-other');
  const { auth, credentialId } = await registerPasskey(user);
  const otherReg = await registerPasskey(other);
  let browser = await passwordStep(user.email);
  let page = await get('/login/2fa', browser);
  assert.equal(page.status, 200);
  let options = await passkeyOptions(browser, '/login/2fa/passkey/options');
  assert.deepEqual(options.allowCredentials.map((c) => c.id), [credentialId]);
  assert.equal(options.userVerification, 'required');
  const wrong = otherReg.auth.assert(options, { credentialId: otherReg.credentialId });
  let res = await post('/login/2fa', { passkey_assertion: JSON.stringify(wrong) }, browser);
  assert.equal(res.status, 401);
  assert.equal(browser.get('np_sid'), undefined);
  const attempts = await db.query('SELECT attempts FROM login_challenges WHERE user_id = ? AND used = 0', [user.id]);
  assert.equal(Number(attempts.rows[0].attempts), 1, 'failure bumps attempts');
  options = await passkeyOptions(browser, '/login/2fa/passkey/options');
  res = await post('/login/2fa', { passkey_assertion: JSON.stringify(auth.assert(options)) }, browser);
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/dashboard');
  assert.ok(browser.get('np_sid'));
  assert.equal(browser.get('np_pending'), undefined);
  assert.equal((await auditRows('login.passkey_second_factor', user.id)).length, 1);
  assert.equal((await auditRows('login.success', user.id)).length, 0);
  const noPending = await consented();
  res = await postJson(noPending, '/login/2fa/passkey/options', {});
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: 'invalid_state' });
  const plain = await makeUser('pk-2fa-plain');
  browser = await passwordStep(plain.email);
  res = await postJson(browser, '/login/2fa/passkey/options', {});
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: 'no_credentials' });
});
test('a second-factor passkey re-checks eligibility', { skip }, async () => {
  const user = await makeUser('pk-2fa-ban');
  const { auth } = await registerPasskey(user);
  const browser = await passwordStep(user.email);
  const options = await passkeyOptions(browser, '/login/2fa/passkey/options');
  await db.query("UPDATE users SET signup_status = 'terminated' WHERE id = ?", [user.id]);
  const res = await post('/login/2fa', { passkey_assertion: JSON.stringify(auth.assert(options)) }, browser);
  assert.equal(res.status, 401);
  assert.equal(browser.get('np_sid'), undefined);
});
test('a recovery code works at /login/2fa for an email-2FA user who has codes', { skip }, async () => {
  const user = await makeUser('pk-recovery');
  const known = 'abcd-1234';
  await db.query('INSERT INTO recovery_codes (id, user_id, code_hash, created_at) VALUES (?, ?, ?, ?)', [newId(), user.id, keyedHash(known), Date.now()]);
  let browser = await passwordStep(user.email);
  let res = await post('/login/2fa', { code: 'ABCD-1234' }, browser);
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/dashboard');
  assert.equal((await auditRows('login.recovery_code_used', user.id)).length, 1);
  browser = await passwordStep(user.email);
  res = await post('/login/2fa', { code: known }, browser);
  assert.equal(res.status, 401, 'a used recovery code is rejected');
});
test('a passkey-only account rejects the correct password exactly like a wrong password', { skip }, async () => {
  const user = await makeUser('pk-only');
  await registerPasskey(user);
  await db.query('INSERT INTO recovery_codes (id, user_id, code_hash, created_at) VALUES (?, ?, ?, ?)', [newId(), user.id, keyedHash('zzzz-9999'), Date.now()]);
  assert.equal(await webauthn.setPasswordLoginDisabled(user.id, true, { now: Date.now() }), 'ok');
  h.outbox.length = 0;
  const right = await passwordAttempt(user.email, PASSWORD);
  const wrong = await passwordAttempt(user.email, 'not-the-right-Passphrase1!');
  const missing = await passwordAttempt(`nobody-${uniqueSuffix()}@passkey.example`, PASSWORD);
  assert.equal(right.res.status, 401);
  assert.equal(right.res.status, wrong.res.status);
  assert.equal(right.res.status, missing.res.status);
  const rightBody = await right.res.text();
  assert.equal(rightBody, await wrong.res.text());
  assert.equal(rightBody, await missing.res.text());
  assert.deepEqual(right.res.headers.getSetCookie(), wrong.res.headers.getSetCookie());
  assert.equal(right.browser.get('np_pending'), undefined);
  assert.equal(h.outbox.filter((m) => m.to === user.email).length, 0, 'no 2FA mail');
  assert.equal(Number((await db.query('SELECT COUNT(*) AS c FROM login_challenges WHERE user_id = ?', [user.id])).rows[0].c), 0);
});
async function requestReset(browser, email) {
  const page = await get('/forgot-password', browser);
  h.outbox.length = 0;
  const res = await post('/forgot-password', { email, altcha: await solveAltcha(await page.text()) }, browser);
  assert.equal(res.status, 200);
  const message = h.outbox.find((m) => m.to === email && /reset your account password/i.test(m.subject));
  assert.ok(message);
  return {
    path: /\/forgot-password\/[A-Za-z0-9_-]+/.exec(message.text)[0],
    emailCode: /email verification code is: (\d{6})/.exec(message.text)[1],
  };
}
test('a passkey is accepted as the reset second factor and passkey-only stays on', { skip }, async () => {
  const user = await makeUser('pk-reset');
  const { auth } = await registerPasskey(user);
  await db.query('INSERT INTO recovery_codes (id, user_id, code_hash, created_at) VALUES (?, ?, ?, ?)', [newId(), user.id, keyedHash('yyyy-8888'), Date.now()]);
  assert.equal(await webauthn.setPasswordLoginDisabled(user.id, true, { now: Date.now() }), 'ok');
  const browser = await consented();
  const reset = await requestReset(browser, user.email);
  const page = await get(reset.path, browser);
  assert.equal(page.status, 200);
  const newPassword = `reset-passkey-Passphrase1!-${uniqueSuffix()}`;
  let options = await passkeyOptions(browser, `${reset.path}/passkey/options`);
  assert.equal(options.allowCredentials.length, 1);
  let res = await post(reset.path, {
    email_code: reset.emailCode === '000000' ? '000001' : '000000',
    passkey_assertion: JSON.stringify(auth.assert(options)),
    password: newPassword,
    confirm_password: newPassword,
  }, browser);
  assert.equal(res.status, 400, 'the email code is still required');
  options = await passkeyOptions(browser, `${reset.path}/passkey/options`);
  await db.query(
    "INSERT INTO webauthn_challenges (id, purpose, user_id, challenge_hash, used, expires_at, created_at) VALUES (?, 'login', ?, 'x', 0, ?, ?)",
    [newId(), user.id, Date.now() + 60000, Date.now()],
  );
  res = await post(reset.path, {
    email_code: reset.emailCode,
    passkey_assertion: JSON.stringify(auth.assert(options)),
    password: newPassword,
    confirm_password: newPassword,
  }, browser);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /Password reset complete/);
  const row = (await db.query('SELECT password_login_disabled FROM users WHERE id = ?', [user.id])).rows[0];
  assert.equal(Number(row.password_login_disabled), 1);
  assert.equal((await auditRows('account.password_reset_passkey_used', user.id)).length, 1);
  assert.equal(Number((await db.query('SELECT COUNT(*) AS c FROM webauthn_challenges WHERE user_id = ?', [user.id])).rows[0].c), 0);
  const later = await passwordAttempt(user.email, newPassword);
  assert.equal(later.res.status, 401, 'password login stays disabled after reset');
  const signIn = await passwordlessAttempt(auth);
  assert.equal(signIn.res.headers.get('location'), '/dashboard');
});
test('reset passkey options validate the token and the user passkeys', { skip }, async () => {
  const browser = await consented();
  let res = await postJson(browser, '/forgot-password/not-a-real-token/passkey/options', {});
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: 'invalid_state' });
  const user = await makeUser('pk-reset-none');
  const reset = await requestReset(browser, user.email);
  res = await postJson(browser, `${reset.path}/passkey/options`, {});
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: 'no_credentials' });
});
test('a recovery code is accepted at reset for an email-2FA user', { skip }, async () => {
  const user = await makeUser('pk-reset-rc');
  await db.query('INSERT INTO recovery_codes (id, user_id, code_hash, created_at) VALUES (?, ?, ?, ?)', [newId(), user.id, keyedHash('wxyz-7777'), Date.now()]);
  const browser = await consented();
  const reset = await requestReset(browser, user.email);
  const newPassword = `reset-rc-Passphrase1!-${uniqueSuffix()}`;
  const res = await post(reset.path, { email_code: reset.emailCode, second_factor: 'wxyz-7777', password: newPassword, confirm_password: newPassword }, browser);
  assert.equal(res.status, 200);
  assert.equal((await auditRows('account.password_reset_recovery_code_used', user.id)).length, 1);
});
test('the new passkey endpoints are rate limited', { skip }, async () => {
  const browser = await consented();
  let last;
  for (let i = 0; i < 31; i += 1) last = await postJson(browser, '/login/passkey/options', {});
  assert.equal(last.status, 429);
  assert.deepEqual(await last.json(), { error: 'rate_limited' });
  last = await postJson(browser, '/login/2fa/passkey/options', {});
  assert.equal(last.status, 429);
  last = await postJson(browser, '/forgot-password/x/passkey/options', {});
  assert.equal(last.status, 429);
  h.ratelimit._reset();
  for (let i = 0; i < 11; i += 1) last = await post('/login/passkey', { passkey_assertion: '{}' }, browser);
  assert.equal(last.status, 429);
  assert.match(await last.text(), /Too many attempts/);
});
