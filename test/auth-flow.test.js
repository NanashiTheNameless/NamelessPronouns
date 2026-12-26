import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { sha, solveChallenge } from 'altcha/lib';
const DB_URL = process.env.NP_TEST_DATABASE_URL;
const skip = !DB_URL;
const secret = (s) => `${s}${'x'.repeat(Math.max(0, 32 - s.length))}`;
Object.assign(process.env, {
  NODE_ENV: 'test',
  BASE_URL: 'https://test.example.com',
  COOKIE_SECRET: secret('cookie-secret-'),
  POLICY_COOKIE_SECRET: secret('policy-secret-'),
  TOKEN_HASH_KEY: secret('token-hash-key-'),
  ALTCHA_HMAC_KEY: secret('altcha-hmac-key-'),
  ALTCHA_MAX_NUMBER: '4000',
  PASSWORD_PEPPER: '',
  TOTP_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
  CONTENT_FLAG_ENCRYPTION_KEY: Buffer.alloc(32, 9).toString('base64'),
  DB_BACKEND: 'postgres',
  DATABASE_URL: DB_URL || 'postgres://u:p@localhost:5432/none',
  RESEND_API_KEY: 're_test_key',
  RESEND_FROM: 'Test <t@test.example.com>',
  ADMIN_NOTIFY_TO: 'Admin <admin@test.example.com>',
});
let server, base, db, outbox, ratelimit;
function jar() {
  const store = new Map();
  return {
    header() {
      return [...store.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
    },
    absorb(res) {
      for (const c of res.headers.getSetCookie?.() || []) {
        const [pair] = c.split(';');
        const eq = pair.indexOf('=');
        const name = pair.slice(0, eq);
        const value = pair.slice(eq + 1);
        if (value === '' || /Expires=Thu, 01 Jan 1970/.test(c)) store.delete(name);
        else store.set(name, value);
      }
    },
  };
}
async function get(path, cookies) {
  const res = await fetch(`${base}${path}`, { headers: cookies ? { cookie: cookies.header() } : {}, redirect: 'manual' });
  if (cookies) cookies.absorb(res);
  return res;
}
async function post(path, body, cookies) {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...(cookies ? { cookie: cookies.header() } : {}) },
    body: new URLSearchParams(body).toString(),
    redirect: 'manual',
  });
  if (cookies) cookies.absorb(res);
  return res;
}
const ALTCHA_FORM_ENDPOINTS = { '/signup': 'signup', '/login': 'login', '/forgot-password': 'forgot_password' };
async function solveAltcha(html) {
  const action = Object.keys(ALTCHA_FORM_ENDPOINTS).find((path) => html.includes(`action="${path}"`));
  assert.ok(action, 'the page carries a form that needs a challenge');
  const res = await get(`/altcha/challenge?for=${ALTCHA_FORM_ENDPOINTS[action]}`);
  assert.equal(res.status, 200);
  const challenge = await res.json();
  const solution = await solveChallenge({ challenge, deriveKey: sha.deriveKey });
  assert.ok(solution, 'proof of work solved');
  return Buffer.from(JSON.stringify({ challenge, solution })).toString('base64');
}
before(async () => {
  if (skip) return;
  const { createApp } = await import('../src/server.js');
  db = (await import('../src/db/index.js')).default;
  outbox = (await import('../src/mail.js')).outbox;
  ratelimit = await import('../src/ratelimit.js');
  ratelimit._reset();
  (await import('../src/altcha.js'))._reset();
  const { rows } = await db.query('SELECT COUNT(*) AS c FROM users');
  if (Number(rows[0].c) === 0) {
    await insertUser({ email: `seed-${Date.now()}@seed.example`, password: 'seed-account-Passphrase1!', status: 'approved' });
  }
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
beforeEach(() => {
  if (skip) return;
  ratelimit._reset();
});
after(async () => {
  if (skip) return;
  server.close();
  await db.close().catch(() => {});
});
test('full signup -> verify -> login -> email 2FA -> dashboard', { skip }, async () => {
  const cookies = jar();
  const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const email = `flow-${suffix}@allowed-${suffix}.example`;
  const password = 'a-sufficiently-long-Passphrase1!';
  const uname = `flow${suffix}`.slice(0, 20);
  await get('/consent', cookies);
  let res = await post('/consent', { policies: 'on', age18: 'on', next: '/' }, cookies);
  assert.equal(res.status, 302);
  res = await get('/signup', cookies);
  const signupAltcha = await solveAltcha(await res.text());
  outbox.length = 0;
  res = await post(
    '/signup',
    { email, password, profile_username: uname, display_name: 'Flow Tester', reason: 'I want a personal profile.', policies: 'on', age18: 'on', altcha: signupAltcha },
    cookies,
  );
  assert.equal(res.status, 200);
  assert.match(await res.text(), /Check your email/);
  const userRow = await db.query('SELECT id, signup_status FROM users WHERE email = ?', [email]);
  assert.equal(userRow.rows.length, 1);
  const claim = await db.query('SELECT state FROM public_username_claims WHERE username = ?', [uname]);
  assert.equal(claim.rows[0].state, 'pending');
  const verifyMail = outbox.find((m) => m.to === email && /verify-email/.test(m.text));
  assert.ok(verifyMail, 'verification email sent');
  const verifyPath = /\/verify-email\?token=[^\s]+/.exec(verifyMail.text)[0];
  res = await get(verifyPath, cookies);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /verified/i);
  await db.query('UPDATE users SET signup_status = ? WHERE email = ?', ['approved', email]);
  res = await get('/login', cookies);
  const loginAltcha = await solveAltcha(await res.text());
  outbox.length = 0;
  res = await post('/login', { email, password, altcha: loginAltcha }, cookies);
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/login/2fa');
  const codeMail = outbox.find((m) => m.to === email && /sign-in code/i.test(m.subject));
  assert.ok(codeMail, '2FA email sent');
  const code = /code is:\s*(\d{6})/.exec(codeMail.text)[1];
  res = await post('/login/2fa', { code }, cookies);
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/dashboard');
  res = await get('/dashboard', cookies);
  assert.equal(res.status, 200);
  const dashboard = await res.text();
  assert.doesNotMatch(dashboard, new RegExp(email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(dashboard, /<altcha-widget[^>]+data-obfuscated=/);
});
test('server accepts a common password when the client deterrent is bypassed', { skip }, async () => {
  const cookies = jar();
  const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const email = `common-${suffix}@allowed-${suffix}.example`;
  await post('/consent', { policies: 'on', age18: 'on', next: '/signup' }, cookies);
  const page = await (await get('/signup', cookies)).text();
  const res = await post('/signup', {
    email,
    password: 'g00dPa$$w0rD',
    profile_username: `common${suffix}`.slice(0, 20),
    display_name: 'Common Password Test',
    reason: 'I want a personal profile.',
    policies: 'on',
    age18: 'on',
    altcha: await solveAltcha(page),
  }, cookies);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /Check your email/i);
  assert.equal((await db.query('SELECT id FROM users WHERE email = ?', [email])).rows.length, 1);
});
test('the reserved joke addresses are refused by name', { skip }, async () => {
  const cookies = jar();
  await post('/consent', { policies: 'on', age18: 'on', next: '/signup' }, cookies);
  const attempt = async (email) => {
    const page = await (await get('/signup', cookies)).text();
    const res = await post('/signup', {
      email,
      password: 'a-long-enough-passphrase-9',
      profile_username: `reserved${Math.floor(Math.random() * 100000)}`,
      display_name: 'Reserved Address Test',
      reason: 'I want a personal profile.',
      policies: 'on',
      age18: 'on',
      altcha: await solveAltcha(page),
    }, cookies);
    assert.equal(res.status, 400);
    return res.text();
  };
  assert.match(await attempt('test@test.com'), /This is production\. Probably\./);
  assert.match(await attempt('nobody@example.com'), /Nobody already has a profile\./);
  assert.equal((await db.query('SELECT id FROM users WHERE email = ?', ['test@test.com'])).rows.length, 0);
});
async function loginAs(cookies, email, password) {
  await get('/consent', cookies);
  await post('/consent', { policies: 'on', age18: 'on', next: '/' }, cookies);
  let res = await get('/login', cookies);
  const a = await solveAltcha(await res.text());
  outbox.length = 0;
  await post('/login', { email, password, altcha: a }, cookies);
  const codeMail = outbox.find((m) => m.to === email && /sign-in code/i.test(m.subject));
  const code = /code is:\s*(\d{6})/.exec(codeMail.text)[1];
  await post('/login/2fa', { code }, cookies);
  await acceptPoliciesSignedIn(cookies);
}
async function acceptPoliciesSignedIn(cookies) {
  const page = await (await get('/consent', cookies)).text();
  const csrf = /name="_csrf" value="([^"]+)"/.exec(page)?.[1];
  if (!csrf) return;
  await post('/consent', { _csrf: csrf, policies: 'on', age18: 'on', next: '/' }, cookies);
}
async function insertUser({ email, password, status = 'approved', role = 'none' }) {
  const { hashPassword } = await import('../src/auth/password.js');
  const { newId } = await import('../src/util/ids.js');
  const { hash, version } = await hashPassword(password);
  const now = Date.now();
  const id = newId();
  await db.query(
    `INSERT INTO users (id, email, password_hash, password_hash_version, email_verified_at, signup_status, staff_role, twofa_method, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'email', ?, ?)`,
    [id, email, hash, version, now, status, role, now, now],
  );
  return id;
}
test('a pending account is told it is awaiting approval after valid credentials', { skip }, async () => {
  const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const email = `pending-login-${suffix}@example.com`;
  const password = `pending-login-Passphrase1!-${suffix}`;
  await insertUser({ email, password, status: 'pending' });
  const cookies = jar();
  await post('/consent', { policies: 'on', age18: 'on', next: '/login' }, cookies);

  let page = await (await get('/login', cookies)).text();
  let res = await post('/login', { email, password, altcha: await solveAltcha(page) }, cookies);
  assert.equal(res.status, 403);
  assert.match(await res.text(), /account is awaiting approval/i);
  assert.equal(outbox.find((message) => message.to === email && /sign-in code/i.test(message.subject)), undefined);

  page = await (await get('/login', cookies)).text();
  res = await post('/login', { email, password: `${password}-wrong`, altcha: await solveAltcha(page) }, cookies);
  assert.equal(res.status, 401);
  const wrongPasswordHtml = await res.text();
  assert.match(wrongPasswordHtml, /Incorrect email or password\./);
  assert.doesNotMatch(wrongPasswordHtml, /awaiting approval/i);
});
test('self-service password reset requires two distinct email proofs and revokes sessions', { skip }, async () => {
  const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const email = `password-reset-${suffix}@example.com`;
  const oldPassword = `old-reset-Passphrase1!-${suffix}`;
  const newPassword = `new-reset-Passphrase1!-${suffix}`;
  const userId = await insertUser({ email, password: oldPassword });
  const signedIn = jar();
  await loginAs(signedIn, email, oldPassword);
  assert.equal(Number((await db.query('SELECT COUNT(*) AS c FROM sessions WHERE user_id = ? AND revoked_at IS NULL', [userId])).rows[0].c), 1);
  const resetBrowser = jar();
  await get('/consent', resetBrowser);
  await post('/consent', { policies: 'on', age18: 'on', next: '/forgot-password' }, resetBrowser);
  let res = await get('/forgot-password', resetBrowser);
  outbox.length = 0;
  res = await post('/forgot-password', { email, altcha: await solveAltcha(await res.text()) }, resetBrowser);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /Check your email/);
  const message = outbox.find((m) => m.to === email && /reset your account password/i.test(m.subject));
  assert.ok(message, 'password reset email sent');
  const resetPath = /\/forgot-password\/[A-Za-z0-9_-]+/.exec(message.text)[0];
  const emailCode = /email verification code is: (\d{6})/.exec(message.text)[1];
  const secondCode = /email two-factor code is: (\d{6})/.exec(message.text)[1];
  assert.notEqual(emailCode, secondCode);
  res = await post(resetPath, {
    email_code: emailCode,
    second_factor: secondCode === '000000' ? '000001' : '000000',
    password: newPassword,
    confirm_password: newPassword,
  }, resetBrowser);
  assert.equal(res.status, 400);
  assert.match(await res.text(), /email code or second factor is incorrect/i);
  res = await post(resetPath, {
    email_code: emailCode,
    second_factor: secondCode,
    password: newPassword,
    confirm_password: newPassword,
  }, resetBrowser);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /Password reset complete/);
  const { verifyPassword } = await import('../src/auth/password.js');
  const user = (await db.query('SELECT password_hash, password_hash_version, twofa_method FROM users WHERE id = ?', [userId])).rows[0];
  assert.equal(await verifyPassword(newPassword, user.password_hash, Number(user.password_hash_version)), true);
  assert.equal(await verifyPassword(oldPassword, user.password_hash, Number(user.password_hash_version)), false);
  assert.equal(user.twofa_method, 'email');
  assert.equal(Number((await db.query('SELECT COUNT(*) AS c FROM sessions WHERE user_id = ? AND revoked_at IS NULL', [userId])).rows[0].c), 0);
  res = await post(resetPath, { email_code: emailCode, second_factor: secondCode, password: newPassword, confirm_password: newPassword }, resetBrowser);
  assert.equal(res.status, 400);
});
async function freshen(cookies, email, password, next) {
  const res = await get(`/account/reauth?next=${encodeURIComponent(next)}`, cookies);
  const page = await res.text();
  const csrf = /name="_csrf" value="([^"]+)"/.exec(page)[1];
  const message = [...outbox].reverse().find((m) => m.to === email && /confirm a sensitive change/i.test(m.subject));
  const code = /code is:\s*(\d{6})/.exec(message.text)[1];
  await post('/account/reauth', { _csrf: csrf, password, code, next }, cookies);
}
test('admin approves a pending account (staff + CSRF + audit)', { skip }, async () => {
  const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const adminEmail = `admin-${suffix}@allowed-${suffix}.example`;
  const pendingEmail = `pending-${suffix}@allowed-${suffix}.example`;
  const pw = 'admin-account-Passphrase1!';
  await insertUser({ email: adminEmail, password: pw, status: 'approved', role: 'administrator' });
  const pendingId = await insertUser({ email: pendingEmail, password: pw, status: 'pending', role: 'none' });
  const cookies = jar();
  await loginAs(cookies, adminEmail, pw);
  let res = await get('/admin', cookies);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.doesNotMatch(html, new RegExp(pendingEmail.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(html, /<altcha-widget[^>]+data-obfuscated=/);
  assert.match(html, /\/admin\/signups/, 'the overview points at the signup request queue');
  await freshen(cookies, adminEmail, pw, '/admin');
  const queue = await get('/admin/signups', cookies);
  assert.equal(queue.status, 200);
  const queueHtml = await queue.text();
  assert.doesNotMatch(queueHtml, new RegExp(pendingEmail.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(queueHtml, new RegExp(`/admin/accounts/${pendingId}/approve`));
  const csrf = /name="_csrf" value="([^"]+)"/.exec(queueHtml)[1];
  res = await post(`/admin/accounts/${pendingId}/approve`, { _csrf: csrf }, cookies);
  assert.equal(res.status, 302);
  const after = await db.query('SELECT signup_status, decided_by FROM users WHERE id = ?', [pendingId]);
  assert.equal(after.rows[0].signup_status, 'approved');
  const noCsrf = await post(`/admin/accounts/${pendingId}/deny`, {}, cookies);
  assert.equal(noCsrf.status, 403);
});
test('an Administrator can delete an account, cancel it, and let the purge complete', { skip }, async () => {
  const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const adminEmail = `deleter-${suffix}@allowed-${suffix}.example`;
  const targetEmail = `doomed-${suffix}@allowed-${suffix}.example`;
  const pw = 'admin-deletion-Passphrase1!';
  await insertUser({ email: adminEmail, password: pw, status: 'approved', role: 'administrator' });
  const targetId = await insertUser({ email: targetEmail, password: pw, status: 'approved', role: 'none' });
  const cookies = jar();
  await loginAs(cookies, adminEmail, pw);
  await freshen(cookies, adminEmail, pw, '/admin');
  const pageFor = async () => (await get(`/admin/accounts/${targetId}`, cookies)).text();
  let page = await pageFor();
  let csrf = /name="_csrf" value="([^"]+)"/.exec(page)[1];
  assert.match(page, new RegExp(`/admin/accounts/${targetId}/delete"`));

  let res = await post(`/admin/accounts/${targetId}/delete`, { _csrf: csrf, reason: 'Abusive account.' }, cookies);
  assert.equal(res.status, 400);
  assert.equal(
    (await db.query("SELECT COUNT(*) AS c FROM deletion_requests WHERE user_id = ?", [targetId])).rows[0].c,
    '0',
  );

  res = await post(
    `/admin/accounts/${targetId}/delete`,
    { _csrf: csrf, reason: 'Abusive account.', confirmation: 'DELETE ACCOUNT' },
    cookies,
  );
  assert.equal(res.status, 302);
  const scheduled = (await db.query(
    "SELECT id, status, purge_after FROM deletion_requests WHERE user_id = ? AND active_user_key = ?",
    [targetId, targetId],
  )).rows[0];
  assert.equal(scheduled.status, 'pending');
  assert.ok(Number(scheduled.purge_after) > Date.now(), 'the grace period is still open');
  assert.equal(
    (await db.query('SELECT COUNT(*) AS c FROM sessions WHERE user_id = ? AND revoked_at IS NULL', [targetId])).rows[0].c,
    '0',
    'every session of the deleted account was revoked',
  );

  page = await pageFor();
  assert.match(page, new RegExp(`/admin/accounts/${targetId}/delete/cancel`));
  csrf = /name="_csrf" value="([^"]+)"/.exec(page)[1];
  res = await post(
    `/admin/accounts/${targetId}/delete/cancel`,
    { _csrf: csrf, reason: 'Appealed successfully.', confirmation: 'CANCEL DELETION' },
    cookies,
  );
  assert.equal(res.status, 302);
  assert.equal(
    (await db.query("SELECT status FROM deletion_requests WHERE id = ?", [scheduled.id])).rows[0].status,
    'cancelled',
  );

  page = await pageFor();
  csrf = /name="_csrf" value="([^"]+)"/.exec(page)[1];
  res = await post(
    `/admin/accounts/${targetId}/delete`,
    { _csrf: csrf, reason: 'Abusive account.', confirmation: 'DELETE ACCOUNT' },
    cookies,
  );
  assert.equal(res.status, 302);
  const again = (await db.query(
    "SELECT id, purge_after FROM deletion_requests WHERE user_id = ? AND active_user_key = ?",
    [targetId, targetId],
  )).rows[0];
  const { runMaintenance } = await import('../src/maintenance.js');
  await runMaintenance({ now: Number(again.purge_after) + 1000, log: () => {} });
  assert.equal(
    (await db.query('SELECT id FROM users WHERE id = ?', [targetId])).rows.length,
    0,
    'the user row and its address are gone once the grace period lapses',
  );
  assert.equal(
    (await db.query('SELECT id FROM deletion_requests WHERE id = ?', [again.id])).rows.length,
    0,
    'the deletion request cascades away with the user',
  );
});
test('an Administrator can delete an account immediately with no grace period', { skip }, async () => {
  const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const adminEmail = `nuker-${suffix}@allowed-${suffix}.example`;
  const targetEmail = `instant-${suffix}@allowed-${suffix}.example`;
  const pw = 'admin-immediate-Passphrase1!';
  await insertUser({ email: adminEmail, password: pw, status: 'approved', role: 'administrator' });
  const targetId = await insertUser({ email: targetEmail, password: pw, status: 'approved', role: 'none' });
  const cookies = jar();
  await loginAs(cookies, adminEmail, pw);
  await freshen(cookies, adminEmail, pw, '/admin');
  let page = await (await get(`/admin/accounts/${targetId}`, cookies)).text();
  const csrf = /name="_csrf" value="([^"]+)"/.exec(page)[1];
  assert.match(page, new RegExp(`/admin/accounts/${targetId}/delete/now`));

  let res = await post(
    `/admin/accounts/${targetId}/delete/now`,
    { _csrf: csrf, reason: 'Illegal content.', confirmation: 'DELETE ACCOUNT' },
    cookies,
  );
  assert.equal(res.status, 400);
  assert.match((await db.query('SELECT email FROM users WHERE id = ?', [targetId])).rows[0].email, /@allowed-/);

  res = await post(
    `/admin/accounts/${targetId}/delete/now`,
    { _csrf: csrf, reason: 'Illegal content.', confirmation: 'DELETE IMMEDIATELY' },
    cookies,
  );
  assert.equal(res.status, 302);
  const purged = (await db.query('SELECT email, signup_status FROM users WHERE id = ?', [targetId])).rows[0];
  assert.equal(purged, undefined, 'the user row was deleted without waiting');
  assert.equal(
    (await db.query('SELECT COUNT(*) AS c FROM deletion_requests WHERE user_id = ?', [targetId])).rows[0].c,
    '0',
    'the deletion request was removed with the user',
  );
  assert.equal(
    (await db.query('SELECT COUNT(*) AS c FROM sessions WHERE user_id = ?', [targetId])).rows[0].c,
    '0',
  );
});
test('admin management covers roles, rules, bans, audit, reports, and emergency revocation', { skip }, async () => {
  const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const ownerEmail = `owner-admin-${suffix}@allowed-${suffix}.example`;
  const targetEmail = `managed-${suffix}@allowed-${suffix}.example`;
  const password = 'management-test-Passphrase1!';
  await insertUser({ email: ownerEmail, password, role: 'owner' });
  const targetId = await insertUser({ email: targetEmail, password });
  const cookies = jar();
  await loginAs(cookies, ownerEmail, password);
  await freshen(cookies, ownerEmail, password, '/admin');
  let res = await get(`/admin?email=${encodeURIComponent(targetEmail)}`, cookies);
  let page = await res.text();
  assert.match(page, new RegExp(`/admin/accounts/${targetId}`));
  res = await get(`/admin/accounts/${targetId}`, cookies);
  assert.equal(res.status, 200);
  page = await res.text();
  let csrf = /name="_csrf" value="([^"]+)"/.exec(page)[1];
  res = await post(`/admin/accounts/${targetId}/role`, { _csrf: csrf, role: 'support', confirmation: 'CHANGE STAFF ROLE' }, cookies);
  assert.equal(res.status, 302);
  assert.equal((await db.query('SELECT staff_role FROM users WHERE id = ?', [targetId])).rows[0].staff_role, 'support');
  const firstProfile = await insertPublishedProfile({ key: `managed${suffix}`.slice(0, 30).toLowerCase(), display: `Managed${suffix}`.slice(0, 30), userId: targetId, primary: true });
  const secondProfile = await insertPublishedProfile({ key: `managedalt${suffix}`.slice(0, 30).toLowerCase(), display: `ManagedAlt${suffix}`.slice(0, 30), userId: targetId });
  res = await get(`/admin/accounts/${targetId}`, cookies);
  page = await res.text();
  assert.match(page, /Primary profile/, 'the account page offers the move');
  csrf = /name="_csrf" value="([^"]+)"/.exec(page)[1];
  res = await post(`/admin/accounts/${targetId}/primary-profile`, { _csrf: csrf, profile_id: secondProfile, confirmation: 'nope' }, cookies);
  assert.equal(res.status, 400, 'the confirmation phrase is required');
  res = await post(`/admin/accounts/${targetId}/primary-profile`, { _csrf: csrf, profile_id: firstProfile, confirmation: 'MOVE PRIMARY PROFILE' }, cookies);
  assert.equal(res.status, 409, 'moving it to the profile that already holds it is refused');
  res = await post(`/admin/accounts/${targetId}/primary-profile`, { _csrf: csrf, profile_id: secondProfile, confirmation: 'MOVE PRIMARY PROFILE' }, cookies);
  assert.equal(res.status, 302);
  const moved = await db.query('SELECT id, is_primary FROM profiles WHERE owner_user_id = ?', [targetId]);
  assert.equal(moved.rows.filter((row) => Number(row.is_primary) === 1).length, 1, 'exactly one profile is primary');
  assert.equal(Number(moved.rows.find((row) => row.id === secondProfile).is_primary), 1);
  const strangerId = await insertUser({ email: `stranger-${suffix}@allowed-stranger-${suffix}.example`, password });
  const strangerProfile = await insertPublishedProfile({ key: `stranger${suffix}`.slice(0, 30).toLowerCase(), display: `Stranger${suffix}`.slice(0, 30), userId: strangerId, primary: true });
  res = await post(`/admin/accounts/${targetId}/primary-profile`, { _csrf: csrf, profile_id: strangerProfile, confirmation: 'MOVE PRIMARY PROFILE' }, cookies);
  assert.equal(res.status, 404, 'a profile of another account cannot be made primary here');
  res = await get('/admin/users', cookies); page = await res.text();
  assert.equal(res.status, 200);
  assert.match(page, /User directory/);
  assert.match(page, new RegExp(`/admin/accounts/${targetId}`));
  assert.match(page, /support/);
  assert.doesNotMatch(page, new RegExp(targetEmail.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  res = await get('/admin/email-rules', cookies); page = await res.text(); csrf = /name="_csrf" value="([^"]+)"/.exec(page)[1];
  const domain = `blocked-${suffix}.example`;
  res = await post('/admin/email-rules', { _csrf: csrf, domain, rule_type: 'blocklist', confirmation: 'ADD EMAIL RULE' }, cookies);
  assert.equal(res.status, 302);
  const emailRule = (await db.query('SELECT id FROM email_domain_rules WHERE domain = ?', [domain])).rows[0];
  assert.ok(emailRule);
  res = await get('/admin/bans', cookies); page = await res.text(); csrf = /name="_csrf" value="([^"]+)"/.exec(page)[1];
  res = await post('/admin/bans', { _csrf: csrf, target_type: 'user', target: targetId, scope: 'account', reason: 'Account security incident', confirmation: 'CREATE BAN' }, cookies);
  assert.equal(res.status, 302);
  const ban = (await db.query('SELECT id FROM bans WHERE target_type = ? AND target_value = ? AND lifted_at IS NULL', ['user', targetId])).rows[0];
  assert.ok(ban);
  res = await post(`/admin/bans/${ban.id}/lift`, { _csrf: csrf, reason: 'Incident resolved safely', confirmation: 'LIFT BAN' }, cookies);
  assert.equal(res.status, 302);
  res = await post(`/admin/accounts/${targetId}/revoke-sessions`, { _csrf: csrf, confirmation: 'REVOKE ALL SESSIONS' }, cookies);
  assert.equal(res.status, 302);
  res = await get('/admin/reports', cookies);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /Operational reports/);
  res = await get(`/admin/audit?subject=${targetId}`, cookies);
  assert.equal(res.status, 200);
  page = await res.text();
  assert.match(page, /staff\.role_changed/);
  assert.match(page, /account\.sessions_emergency_revoked/);
  assert.match(page, /account\.primary_profile_changed/);
});
test('content-rule changes are immutable, previewed, and shadowed unless urgent', { skip }, async () => {
  const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const email = `rule-admin-${suffix}@allowed-${suffix}.example`;
  const password = 'content-rule-admin-Passphrase1!';
  const adminId = await insertUser({ email, password, status: 'approved', role: 'administrator' });
  const cookies = jar();
  await loginAs(cookies, email, password);
  let res = await get('/admin/content-rules/new', cookies);
  assert.equal(res.status, 302);
  res = await get('/account/reauth?next=/admin/content-rules/new', cookies);
  let page = await res.text();
  let csrf = /name="_csrf" value="([^"]+)"/.exec(page)[1];
  const reauthMail = [...outbox].reverse().find((m) => m.to === email && /confirm a sensitive change/i.test(m.subject));
  const code = /code is:\s*(\d{6})/.exec(reauthMail.text)[1];
  res = await post('/account/reauth', { _csrf: csrf, password, code, next: '/admin/content-rules/new' }, cookies);
  assert.equal(res.headers.get('location'), '/admin/content-rules/new');
  res = await get('/admin/content-rules/new', cookies);
  page = await res.text();
  csrf = /name="_csrf" value="([^"]+)"/.exec(page)[1];
  const ruleId = `managed-rule-${suffix}`;
  const candidate = {
    _csrf: csrf, id: ruleId, type: 'exact_phrase', match: 'Bad Phrase', category: 'abuse',
    severity: 'warning', mode: 'enforcing', explanation: 'Managed test rule',
    should_match: 'A bad phrase here', should_not_match: 'A bad phrases here', reason: 'Add reviewed safety rule',
  };
  res = await post('/admin/content-rules/new', { ...candidate, action: 'save', confirmation: 'CREATE RULE' }, cookies);
  assert.equal(res.status, 400);
  assert.equal((await db.query('SELECT id FROM content_rules WHERE id = ?', [ruleId])).rows.length, 0);
  res = await post('/admin/content-rules/new', { ...candidate, action: 'preview' }, cookies);
  assert.equal(res.status, 200);
  page = await res.text();
  assert.match(page, /7 days|seven days/i);
  assert.match(page, /1 positive and 1 negative tests passed/);
  let previewProof = /name="preview_proof" value="([^"]+)"/.exec(page)[1];
  res = await post('/admin/content-rules/new', { ...candidate, action: 'save', confirmation: 'CREATE RULE', preview_proof: previewProof }, cookies);
  assert.equal(res.status, 302);
  let versions = (await db.query(
    'SELECT version, mode, enforce_at, created_by FROM content_rule_versions WHERE rule_id = ? ORDER BY version',
    [ruleId],
  )).rows;
  assert.equal(versions.length, 1);
  assert.equal(versions[0].mode, 'shadow');
  assert.ok(Number(versions[0].enforce_at) >= Date.now() + 6.9 * 24 * 60 * 60 * 1000);
  assert.equal(versions[0].created_by, adminId);
  res = await get(`/admin/content-rules/${ruleId}/edit`, cookies);
  assert.equal(res.status, 200);
  page = await res.text();
  csrf = /name="_csrf" value="([^"]+)"/.exec(page)[1];
  const urgent = {
    _csrf: csrf, id: ruleId, type: 'exact_phrase', match: 'Bad Phrase', category: 'abuse',
    severity: 'critical', mode: 'enforcing', urgent: 'on', explanation: 'Urgent managed test rule',
    should_match: 'bad phrase', should_not_match: 'bad phrasing', reason: 'Urgent documented safety threat',
  };
  res = await post(`/admin/content-rules/${ruleId}/edit`, { ...urgent, action: 'preview' }, cookies);
  assert.equal(res.status, 200);
  page = await res.text();
  previewProof = /name="preview_proof" value="([^"]+)"/.exec(page)[1];
  res = await post(`/admin/content-rules/${ruleId}/edit`, { ...urgent, action: 'save', confirmation: 'CREATE VERSION', preview_proof: previewProof }, cookies);
  assert.equal(res.status, 302);
  versions = (await db.query(
    'SELECT id, version, mode, enforce_at, severity FROM content_rule_versions WHERE rule_id = ? ORDER BY version',
    [ruleId],
  )).rows;
  assert.equal(versions.length, 2);
  assert.deepEqual(versions.map((row) => Number(row.version)), [1, 2]);
  assert.equal(versions[0].mode, 'shadow');
  assert.equal(versions[1].mode, 'enforcing');
  assert.equal(versions[1].enforce_at, null);
  assert.equal(versions[1].severity, 'critical');
  const parent = (await db.query('SELECT current_version_id FROM content_rules WHERE id = ?', [ruleId])).rows[0];
  assert.equal(parent.current_version_id, versions[1].id);
  res = await get('/admin/content-rules/import', cookies);
  assert.equal(res.status, 200);
  page = await res.text();
  csrf = /name="_csrf" value="([^"]+)"/.exec(page)[1];
  const importedRuleId = `imported-rule-${suffix}`;
  const source = JSON.stringify({
    schemaVersion: 1,
    rules: [{
      id: importedRuleId, type: 'whole_token', match: 'ImportedBlock', category: 'abuse',
      severity: 'warning', mode: 'enforcing', explanation: 'Reviewed import',
      tests: { shouldMatch: ['An importedblock value'], shouldNotMatch: ['An importedblocks value'] },
    }],
  });
  res = await post('/admin/content-rules/import', { _csrf: csrf, source, reason: 'Import reviewed operator list', action: 'preview' }, cookies);
  assert.equal(res.status, 200);
  page = await res.text();
  assert.match(page, /seven-day shadow then enforcing/);
  previewProof = /name="preview_proof" value="([^"]+)"/.exec(page)[1];
  res = await post('/admin/content-rules/import', {
    _csrf: csrf, source, reason: 'Import reviewed operator list', action: 'save', confirmation: 'IMPORT RULES', preview_proof: previewProof,
  }, cookies);
  assert.equal(res.status, 302);
  const imported = (await db.query(
    `SELECT v.mode, v.enforce_at, v.created_by FROM content_rules r
      JOIN content_rule_versions v ON v.id = r.current_version_id WHERE r.id = ?`,
    [importedRuleId],
  )).rows[0];
  assert.equal(imported.mode, 'shadow');
  assert.ok(Number(imported.enforce_at) >= Date.now() + 6.9 * 24 * 60 * 60 * 1000);
  assert.equal(imported.created_by, adminId);
  const events = await db.query(
    `SELECT event_type FROM audit_events WHERE actor_user_id = ? AND target = ?
      AND event_type IN ('content_rule.created', 'content_rule.version_created') ORDER BY created_at`,
    [adminId, ruleId],
  );
  assert.deepEqual(events.rows.map((row) => row.event_type), ['content_rule.created', 'content_rule.version_created']);
  assert.equal((await db.query(
    `SELECT COUNT(*) AS count FROM audit_events WHERE actor_user_id = ? AND target = ?
      AND event_type = 'content_rule.imported'`,
    [adminId, importedRuleId],
  )).rows[0].count, '1');
});
test('content flag review creates a narrow effective exemption', { skip }, async () => {
  const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const userEmail = `flag-user-${suffix}@allowed-${suffix}.example`;
  const adminEmail = `flag-admin-${suffix}@allowed-${suffix}.example`;
  const userPw = 'content-flag-user-Passphrase1!';
  const adminPw = 'content-flag-admin-Passphrase1!';
  const userId = await insertUser({ email: userEmail, password: userPw, status: 'approved' });
  const adminId = await insertUser({ email: adminEmail, password: adminPw, status: 'approved', role: 'administrator' });
  const { newId } = await import('../src/util/ids.js');
  const { encrypt, keyedHash } = await import('../src/util/crypto.js');
  const config = (await import('../src/config.js')).default;
  const ruleId = `review-rule-${suffix}`;
  const versionId = newId();
  const profileId = newId();
  const flagId = newId();
  const attemptedValue = `Blocked Phrase ${suffix}`;
  const encrypted = encrypt(config.CONTENT_FLAG_ENCRYPTION_KEY, attemptedValue);
  const now = Date.now();
  await db.batch([
    { sql: 'INSERT INTO profiles (id, owner_user_id, username, username_display, display_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)', params: [profileId, userId, `flag${suffix}`.slice(0, 30).toLowerCase(), `Flag${suffix}`.slice(0, 30), 'Flag Profile', now, now] },
    { sql: 'INSERT INTO content_rules (id, current_version_id, created_at, updated_at) VALUES (?, ?, ?, ?)', params: [ruleId, versionId, now, now] },
    { sql: `INSERT INTO content_rule_versions (id, rule_id, version, rule_type, match_value, category, severity, mode, explanation, created_at)
            VALUES (?, ?, 1, 'exact_field', ?, 'test_category', 'warning', 'enforcing', ?, ?)`, params: [versionId, ruleId, attemptedValue.toLowerCase(), 'Test explanation', now] },
    { sql: `INSERT INTO content_flags
              (id, user_id, profile_id, rule_version_id, field_type, attempted_ciphertext,
               attempted_nonce, idempotency_key_hash, policy_category, severity, mode,
               warned_at, created_at)
            VALUES (?, ?, ?, ?, 'display_name', ?, ?, ?, 'test_category', 'warning', 'enforcing', ?, ?)`,
      params: [flagId, userId, profileId, versionId, encrypted.ciphertext, encrypted.nonce, keyedHash(`flag-${suffix}`), now, now] },
  ]);
  const userCookies = jar();
  await loginAs(userCookies, userEmail, userPw);
  let res = await get('/account/content-flags', userCookies);
  assert.equal(res.status, 200);
  let page = await res.text();
  let csrf = /name="_csrf" value="([^"]+)"/.exec(page)[1];
  res = await post(`/account/content-flags/${flagId}/review`, { _csrf: csrf, explanation: 'This exact value is a false positive' }, userCookies);
  assert.equal(res.status, 302);
  const review = (await db.query('SELECT id, status FROM content_flag_reviews WHERE flag_id = ?', [flagId])).rows[0];
  assert.equal(review.status, 'pending');
  const adminCookies = jar();
  await loginAs(adminCookies, adminEmail, adminPw);
  res = await get('/admin/content-flags', adminCookies);
  assert.equal(res.status, 302);
  res = await get('/account/reauth?next=/admin/content-flags', adminCookies);
  page = await res.text();
  csrf = /name="_csrf" value="([^"]+)"/.exec(page)[1];
  const reauthMail = outbox.find((m) => m.to === adminEmail && /confirm a sensitive change/i.test(m.subject));
  const code = /code is:\s*(\d{6})/.exec(reauthMail.text)[1];
  res = await post('/account/reauth', { _csrf: csrf, password: adminPw, code, next: '/admin/content-flags' }, adminCookies);
  assert.equal(res.headers.get('location'), '/admin/content-flags');
  const adminProfileId = newId();
  const adminFlagId = newId();
  const adminAttemptedValue = attemptedValue;
  const adminEncrypted = encrypt(config.CONTENT_FLAG_ENCRYPTION_KEY, adminAttemptedValue);
  await db.batch([
    { sql: 'INSERT INTO profiles (id, owner_user_id, username, username_display, display_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)', params: [adminProfileId, adminId, `adminflag${suffix}`.slice(0, 30).toLowerCase(), `AdminFlag${suffix}`.slice(0, 30), 'Admin Flag Profile', now, now] },
    { sql: `INSERT INTO content_flags
              (id, user_id, profile_id, rule_version_id, field_type, attempted_ciphertext,
               attempted_nonce, idempotency_key_hash, policy_category, severity, mode,
               auto_suspension_eligible, warned_at, created_at)
            VALUES (?, ?, ?, ?, 'display_name', ?, ?, ?, 'test_category', 'warning',
                    'enforcing', 0, ?, ?)`,
      params: [adminFlagId, adminId, adminProfileId, versionId, adminEncrypted.ciphertext, adminEncrypted.nonce, keyedHash(`admin-flag-${suffix}`), now, now] },
  ]);
  res = await get(`/admin/content-flags/self/${adminFlagId}`, adminCookies);
  assert.equal(res.status, 200);
  page = await res.text();
  assert.match(page, /Blocked Phrase/);
  assert.match(page, /immutable version 1/);
  csrf = /name="_csrf" value="([^"]+)"/.exec(page)[1];
  res = await post(`/admin/content-flags/self/${adminFlagId}`, {
    _csrf: csrf, scope: 'profile', expiry: '7', reason: 'Confirmed staff false positive', confirmation: 'WRONG',
  }, adminCookies);
  assert.equal(res.status, 400);
  assert.equal(Number((await db.query('SELECT COUNT(*) AS count FROM content_rule_exemptions WHERE self_exemption = 1 AND created_by = ?', [adminId])).rows[0].count), 0);
  res = await post(`/admin/content-flags/self/${adminFlagId}`, {
    _csrf: csrf, scope: 'profile', expiry: '7', reason: 'Confirmed staff false positive', confirmation: 'CREATE EXEMPTION',
  }, adminCookies);
  assert.equal(res.status, 302);
  const selfExemption = (await db.query(
    'SELECT user_id, profile_id, expires_at, self_exemption FROM content_rule_exemptions WHERE self_exemption = 1 AND created_by = ?',
    [adminId],
  )).rows[0];
  assert.equal(selfExemption.user_id, adminId);
  assert.equal(selfExemption.profile_id, adminProfileId);
  assert.equal(selfExemption.self_exemption, 1);
  assert.ok(Number(selfExemption.expires_at) >= Date.now() + 6.9 * 24 * 60 * 60 * 1000);
  const selfDecided = (await db.query('SELECT status, auto_suspension_eligible FROM content_flags WHERE id = ?', [adminFlagId])).rows[0];
  assert.equal(selfDecided.status, 'exempted');
  assert.equal(selfDecided.auto_suspension_eligible, 0);
  const { matchIsExempt } = await import('../src/content-exemptions.js');
  assert.equal(await matchIsExempt({ ruleVersionId: versionId, field: 'display_name', attemptedValue: adminAttemptedValue }, { userId: adminId, profileId: adminProfileId }), true);
  assert.equal(await matchIsExempt({ ruleVersionId: versionId, field: 'display_name', attemptedValue: 'Different Value' }, { userId: adminId, profileId: adminProfileId }), false);
  assert.equal(await matchIsExempt({ ruleVersionId: versionId, field: 'display_name', attemptedValue: adminAttemptedValue }, { userId: adminId, profileId: 'different-profile' }), false);
  assert.equal(await matchIsExempt({ ruleVersionId: versionId, field: 'notes', attemptedValue: adminAttemptedValue }, { userId: adminId, profileId: adminProfileId }), false);
  assert.equal(await matchIsExempt({ ruleVersionId: newId(), field: 'display_name', attemptedValue: adminAttemptedValue }, { userId: adminId, profileId: adminProfileId }), false);
  assert.equal(await matchIsExempt({ ruleVersionId: versionId, field: 'display_name', attemptedValue: adminAttemptedValue }, { userId, profileId: adminProfileId }), false);
  res = await get(`/admin/content-flags/${review.id}`, adminCookies);
  assert.equal(res.status, 200);
  page = await res.text();
  assert.match(page, /Blocked Phrase/);
  csrf = /name="_csrf" value="([^"]+)"/.exec(page)[1];
  res = await post(`/admin/content-flags/${review.id}/decision`, { _csrf: csrf, action: 'exempted', reason: 'Confirmed narrow false positive.' }, adminCookies);
  assert.equal(res.status, 302);
  const decided = await db.query('SELECT status, decided_by FROM content_flags WHERE id = ?', [flagId]);
  assert.equal(decided.rows[0].status, 'exempted');
  assert.equal(decided.rows[0].decided_by, adminId);
  const exemption = await db.query('SELECT id, user_id, profile_id FROM content_rule_exemptions WHERE rule_version_id = ? AND self_exemption = 0', [versionId]);
  assert.equal(exemption.rows[0].user_id, userId);
  assert.equal(exemption.rows[0].profile_id, profileId);
  assert.equal(await matchIsExempt({ ruleVersionId: versionId, field: 'display_name', attemptedValue }, { userId, profileId }), true);
  assert.equal(await matchIsExempt({ ruleVersionId: versionId, field: 'display_name', attemptedValue: 'Different Value' }, { userId, profileId }), false);
  res = await get(`/profiles/${profileId}/edit`, userCookies);
  assert.equal(res.status, 200);
  page = await res.text();
  csrf = /name="_csrf" value="([^"]+)"/.exec(page)[1];
  const saveId = /name="_save_id" value="([^"]+)"/.exec(page)[1];
  res = await post(`/profiles/${profileId}/edit`, {
    _csrf: csrf, _save_id: saveId, display_name: attemptedValue, description: '', notes: '',
  }, userCookies);
  assert.equal(res.status, 302);
  const exemptionUse = await db.query(
    `SELECT id FROM audit_events
      WHERE event_type = 'content_rule.exemption_used' AND actor_user_id = ? AND target = ?`,
    [userId, (await db.query('SELECT id FROM content_rule_exemptions WHERE rule_version_id = ? AND self_exemption = 0', [versionId])).rows[0].id],
  );
  assert.equal(exemptionUse.rows.length, 1);
  res = await get('/admin/content-exemptions', adminCookies);
  assert.equal(res.status, 200);
  page = await res.text();
  assert.match(page, new RegExp(attemptedValue.toLowerCase()), 'the readable exempt value is listed');
  csrf = /name="_csrf" value="([^"]+)"/.exec(page)[1];
  res = await post(`/admin/content-exemptions/${exemption.rows[0].id}`, {
    _csrf: csrf, action: 'revoke', reason: 'False positive scope retired', confirmation: 'REVOKE EXEMPTION',
  }, adminCookies);
  assert.equal(res.status, 302);
  const revoked = (await db.query(
    'SELECT revoked_at, revoked_by, revoke_reason FROM content_rule_exemptions WHERE id = ?',
    [exemption.rows[0].id],
  )).rows[0];
  assert.ok(Number(revoked.revoked_at) > 0);
  assert.equal(revoked.revoked_by, adminId);
  assert.equal(revoked.revoke_reason, 'False positive scope retired');
  assert.equal(await matchIsExempt({ ruleVersionId: versionId, field: 'display_name', attemptedValue }, { userId, profileId }), false);
});
test('an administrator creates and edits per-account and per-value exemptions', { skip }, async () => {
  const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const termEmail = `exempt-term-${suffix}@allowed-${suffix}.example`;
  const accountEmail = `exempt-account-${suffix}@allowed-${suffix}.example`;
  const adminEmail = `exempt-admin-${suffix}@allowed-${suffix}.example`;
  const adminPw = 'exemption-admin-Passphrase1!';
  const termUserId = await insertUser({ email: termEmail, password: 'exemption-term-Passphrase1!', status: 'approved' });
  const accountUserId = await insertUser({ email: accountEmail, password: 'exemption-account-Passphrase1!', status: 'approved' });
  const adminId = await insertUser({ email: adminEmail, password: adminPw, status: 'approved', role: 'administrator' });
  const { newId } = await import('../src/util/ids.js');
  const { matchIsExempt } = await import('../src/content-exemptions.js');
  const ruleId = `exempt-rule-${suffix}`;
  const versionId = newId();
  const profileId = newId();
  const attemptedValue = `Contested Phrase ${suffix}`;
  const now = Date.now();
  await db.batch([
    { sql: 'INSERT INTO profiles (id, owner_user_id, username, username_display, display_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)', params: [profileId, termUserId, `exempt${suffix}`.slice(0, 30).toLowerCase(), `Exempt${suffix}`.slice(0, 30), 'Exempt Profile', now, now] },
    { sql: 'INSERT INTO content_rules (id, current_version_id, created_at, updated_at) VALUES (?, ?, ?, ?)', params: [ruleId, versionId, now, now] },
    { sql: `INSERT INTO content_rule_versions (id, rule_id, version, rule_type, match_value, category, severity, mode, explanation, created_at)
            VALUES (?, ?, 1, 'exact_field', ?, 'test_category', 'warning', 'enforcing', ?, ?)`, params: [versionId, ruleId, attemptedValue.toLowerCase(), 'Test explanation', now] },
  ]);
  const adminCookies = jar();
  await loginAs(adminCookies, adminEmail, adminPw);
  let res = await get('/account/reauth?next=/admin/content-exemptions/new', adminCookies);
  let page = await res.text();
  let csrf = /name="_csrf" value="([^"]+)"/.exec(page)[1];
  const code = /code is:\s*(\d{6})/.exec(outbox.find((m) => m.to === adminEmail && /confirm a sensitive change/i.test(m.subject)).text)[1];
  res = await post('/account/reauth', { _csrf: csrf, password: adminPw, code, next: '/admin/content-exemptions/new' }, adminCookies);
  assert.equal(res.headers.get('location'), '/admin/content-exemptions/new');
  res = await get('/admin/content-exemptions/new', adminCookies);
  assert.equal(res.status, 200);
  page = await res.text();
  assert.match(page, new RegExp(`<option value="${ruleId}"`));
  csrf = /name="_csrf" value="([^"]+)"/.exec(page)[1];
  const termForm = {
    _csrf: csrf, type: 'term', account_scope: 'user', email: termEmail, profile_id: '',
    rule_id: ruleId, field_type: 'display_name', value: attemptedValue, expiry: 'none',
    reason: 'Reclaimed word for this account',
  };
  res = await post('/admin/content-exemptions/new', { ...termForm, confirmation: 'WRONG' }, adminCookies);
  assert.equal(res.status, 400);
  assert.equal(Number((await db.query('SELECT COUNT(*) AS count FROM content_rule_exemptions WHERE created_by = ?', [adminId])).rows[0].count), 0);
  res = await post('/admin/content-exemptions/new', { ...termForm, email: `missing-${suffix}@allowed-${suffix}.example`, confirmation: 'CREATE EXEMPTION' }, adminCookies);
  assert.equal(res.status, 400);
  assert.match(await res.text(), /No account matches that email/);
  res = await post('/admin/content-exemptions/new', { ...termForm, confirmation: 'CREATE EXEMPTION' }, adminCookies);
  assert.equal(res.status, 302);
  const term = (await db.query(
    `SELECT id, rule_version_id, field_type, normalized_value, normalized_value_hash, user_id, profile_id, expires_at, self_exemption
       FROM content_rule_exemptions WHERE created_by = ?`,
    [adminId],
  )).rows[0];
  assert.equal(term.rule_version_id, versionId);
  assert.equal(term.field_type, 'display_name');
  assert.equal(term.normalized_value, attemptedValue.toLowerCase());
  assert.equal(term.normalized_value_hash, null);
  assert.equal(term.user_id, termUserId);
  assert.equal(term.profile_id, null);
  assert.equal(term.expires_at, null);
  assert.equal(term.self_exemption, 0);
  assert.equal(await matchIsExempt({ ruleVersionId: versionId, field: 'display_name', attemptedValue }, { userId: termUserId, profileId }), true);
  assert.equal(await matchIsExempt({ ruleVersionId: versionId, field: 'display_name', attemptedValue }, { userId: accountUserId, profileId }), false);
  assert.equal(await matchIsExempt({ ruleVersionId: versionId, field: 'notes', attemptedValue }, { userId: termUserId, profileId }), false);
  res = await get(`/admin/content-exemptions/${term.id}/edit`, adminCookies);
  assert.equal(res.status, 200);
  page = await res.text();
  assert.match(page, new RegExp(`value="${attemptedValue.toLowerCase()}"`));
  csrf = /name="_csrf" value="([^"]+)"/.exec(page)[1];
  res = await post(`/admin/content-exemptions/${term.id}/edit`, {
    _csrf: csrf, type: 'term', account_scope: 'keep', email: '', profile_id: profileId,
    rule_id: '', field_type: '', value: attemptedValue, expiry: '30',
    reason: 'Widened to every rule and field', confirmation: 'UPDATE EXEMPTION',
  }, adminCookies);
  assert.equal(res.status, 302);
  const edited = (await db.query(
    'SELECT rule_version_id, field_type, profile_id, user_id, expires_at, updated_by, updated_at FROM content_rule_exemptions WHERE id = ?',
    [term.id],
  )).rows[0];
  assert.equal(edited.rule_version_id, null);
  assert.equal(edited.field_type, null);
  assert.equal(edited.profile_id, profileId);
  assert.equal(edited.user_id, termUserId);
  assert.equal(edited.updated_by, adminId);
  assert.ok(Number(edited.updated_at) > 0);
  assert.ok(Number(edited.expires_at) >= Date.now() + 29 * 24 * 60 * 60 * 1000);
  assert.equal(await matchIsExempt({ ruleVersionId: newId(), field: 'notes', attemptedValue }, { userId: termUserId, profileId }), true);
  assert.equal(await matchIsExempt({ ruleVersionId: versionId, field: 'display_name', attemptedValue }, { userId: termUserId, profileId: newId() }), false);
  assert.equal(await matchIsExempt({ ruleVersionId: versionId, field: 'display_name', attemptedValue: 'Some Other Phrase' }, { userId: termUserId, profileId }), false);
  res = await get('/admin/content-exemptions/new', adminCookies);
  page = await res.text();
  csrf = /name="_csrf" value="([^"]+)"/.exec(page)[1];
  res = await post('/admin/content-exemptions/new', {
    _csrf: csrf, type: 'account', account_scope: 'all', email: '', profile_id: '',
    rule_id: '', field_type: '', value: '', expiry: 'none',
    reason: 'Account wide with no account', confirmation: 'CREATE EXEMPTION',
  }, adminCookies);
  assert.equal(res.status, 400);
  assert.match(await res.text(), /must name one account/);
  res = await post('/admin/content-exemptions/new', {
    _csrf: csrf, type: 'account', account_scope: 'user', email: accountEmail, profile_id: '',
    rule_id: '', field_type: '', value: '', expiry: 'none',
    reason: 'Trusted account under review', confirmation: 'CREATE EXEMPTION',
  }, adminCookies);
  assert.equal(res.status, 302);
  const accountWide = (await db.query(
    `SELECT rule_version_id, field_type, normalized_value, normalized_value_hash, profile_id
       FROM content_rule_exemptions WHERE user_id = ?`,
    [accountUserId],
  )).rows[0];
  assert.equal(accountWide.rule_version_id, null);
  assert.equal(accountWide.field_type, null);
  assert.equal(accountWide.normalized_value, null);
  assert.equal(accountWide.normalized_value_hash, null);
  assert.equal(accountWide.profile_id, null);
  assert.equal(await matchIsExempt({ ruleVersionId: versionId, field: 'display_name', attemptedValue }, { userId: accountUserId, profileId: newId() }), true);
  assert.equal(await matchIsExempt({ ruleVersionId: newId(), field: 'links', attemptedValue: 'https://Example.test/anything' }, { userId: accountUserId, profileId: newId() }), true);
  assert.equal(await matchIsExempt({ ruleVersionId: versionId, field: 'display_name', attemptedValue }, { userId: adminId, profileId: newId() }), false);
  const events = await db.query(
    `SELECT event_type FROM audit_events WHERE actor_user_id = ?
       AND event_type IN ('content_rule.exemption_created', 'content_rule.exemption_updated') ORDER BY created_at`,
    [adminId],
  );
  assert.deepEqual(events.rows.map((row) => row.event_type), [
    'content_rule.exemption_created', 'content_rule.exemption_updated', 'content_rule.exemption_created',
  ]);
});
test('three distinct enforcing edits suspend and Administrator restoration recovers access', { skip }, async () => {
  const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const email = `suspend-${suffix}@allowed-${suffix}.example`;
  const adminEmail = `suspend-admin-${suffix}@allowed-${suffix}.example`;
  const pw = 'suspension-user-Passphrase1!';
  const adminPw = 'suspension-admin-Passphrase1!';
  const userId = await insertUser({ email, password: pw, status: 'approved' });
  await insertUser({ email: adminEmail, password: adminPw, status: 'approved', role: 'administrator' });
  const { newId } = await import('../src/util/ids.js');
  const profileId = newId();
  const ruleId = `suspend-rule-${suffix}`;
  const versionId = newId();
  const blockedValue = `Blocked ${suffix}`;
  const now = Date.now();
  await db.batch([
    { sql: 'INSERT INTO profiles (id, owner_user_id, username, username_display, display_name, published, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)', params: [profileId, userId, `suspend${suffix}`.slice(0, 30).toLowerCase(), `Suspend${suffix}`.slice(0, 30), 'Safe Name', now, now] },
    { sql: 'INSERT INTO content_rules (id, current_version_id, created_at, updated_at) VALUES (?, ?, ?, ?)', params: [ruleId, versionId, now, now] },
    { sql: `INSERT INTO content_rule_versions
              (id, rule_id, version, rule_type, match_value, category, severity, mode, explanation, created_at)
            VALUES (?, ?, 1, 'exact_field', ?, 'test_category', 'warning', 'enforcing', 'Test rule', ?)`, params: [versionId, ruleId, blockedValue.toLowerCase(), now] },
  ]);
  const cookies = jar();
  await loginAs(cookies, email, pw);
  for (let attempt = 1; attempt <= 3; attempt++) {
    let res = await get(`/profiles/${profileId}/edit`, cookies);
    assert.equal(res.status, 200);
    const page = await res.text();
    const csrf = /name="_csrf" value="([^"]+)"/.exec(page)[1];
    const saveId = /name="_save_id" value="([^"]+)"/.exec(page)[1];
    res = await post(`/profiles/${profileId}/edit`, {
      _csrf: csrf,
      _save_id: saveId,
      display_name: blockedValue,
      description: '',
      notes: '',
      published: 'on',
    }, cookies);
    assert.equal(res.status, 422, `attempt ${attempt} is reverted`);
    if (attempt === 1) {
      res = await post(`/profiles/${profileId}/edit`, {
        _csrf: csrf,
        _save_id: saveId,
        display_name: blockedValue,
        description: '',
        notes: '',
        published: 'on',
      }, cookies);
      assert.equal(res.status, 422);
      assert.equal((await db.query('SELECT id FROM content_suspensions WHERE user_id = ?', [userId])).rows.length, 0);
    }
  }
  const suspension = (await db.query('SELECT id, status, threshold_count FROM content_suspensions WHERE user_id = ?', [userId])).rows[0];
  assert.equal(suspension.status, 'pending');
  assert.equal(Number(suspension.threshold_count), 3);
  const profile = await db.query('SELECT published, display_name FROM profiles WHERE id = ?', [profileId]);
  assert.equal(Number(profile.rows[0].published), 0, 'personal profile unpublished');
  assert.equal(profile.rows[0].display_name, 'Safe Name', 'rejected value never saved');
  const flags = await db.query('SELECT COUNT(DISTINCT idempotency_key_hash) AS c FROM content_flags WHERE user_id = ?', [userId]);
  assert.equal(Number(flags.rows[0].c), 3);
  const reviewedFlagId = (await db.query('SELECT id FROM content_flags WHERE user_id = ? ORDER BY created_at LIMIT 1', [userId])).rows[0].id;
  const suspensionReviewId = newId();
  await db.query(
    `INSERT INTO content_flag_reviews (id, flag_id, requested_by, explanation, requested_at)
     VALUES (?, ?, ?, 'Please review this flag', ?)`,
    [suspensionReviewId, reviewedFlagId, userId, now],
  );
  const restricted = jar();
  outbox.length = 0;
  await passwordStep(restricted, email, pw);
  const loginMail = outbox.find((m) => m.to === email && /sign-in code/i.test(m.subject));
  const loginCode = /code is:\s*(\d{6})/.exec(loginMail.text)[1];
  let res = await post('/login/2fa', { code: loginCode }, restricted);
  assert.equal(res.headers.get('location'), '/account/suspended');
  res = await get('/dashboard', restricted);
  assert.equal(res.headers.get('location'), '/account/suspended');
  res = await get('/account/content-flags', restricted);
  assert.equal(res.status, 200, 'restricted session may use the review flow');
  const adminCookies = jar();
  await loginAs(adminCookies, adminEmail, adminPw);
  res = await get('/admin/suspensions', adminCookies);
  assert.equal(res.status, 302);
  outbox.length = 0;
  res = await get('/account/reauth?next=/admin/suspensions', adminCookies);
  let page = await res.text();
  let csrf = /name="_csrf" value="([^"]+)"/.exec(page)[1];
  const reauthMail = outbox.find((m) => m.to === adminEmail && /confirm a sensitive change/i.test(m.subject));
  const reauthCode = /code is:\s*(\d{6})/.exec(reauthMail.text)[1];
  await post('/account/reauth', { _csrf: csrf, password: adminPw, code: reauthCode, next: '/admin/suspensions' }, adminCookies);
  res = await get('/admin/suspensions', adminCookies);
  page = await res.text();
  csrf = /name="_csrf" value="([^"]+)"/.exec(page)[1];
  res = await post(`/admin/suspensions/${suspension.id}/decision`, {
    _csrf: csrf,
    action: 'restored',
    reason: 'Reviewed and restored with a warning.',
  }, adminCookies);
  assert.equal(res.status, 302);
  const restoredSuspension = await db.query('SELECT status, active_user_key FROM content_suspensions WHERE id = ?', [suspension.id]);
  assert.equal(restoredSuspension.rows[0].status, 'restored');
  assert.equal(restoredSuspension.rows[0].active_user_key, null);
  assert.equal((await db.query('SELECT status FROM content_flag_reviews WHERE id = ?', [suspensionReviewId])).rows[0].status, 'upheld');
  assert.equal(Number((await db.query('SELECT published FROM profiles WHERE id = ?', [profileId])).rows[0].published), 1);
  assert.equal((await get('/account/content-flags', restricted)).status, 302, 'old restricted session was revoked');
  const normalAgain = jar();
  outbox.length = 0;
  await passwordStep(normalAgain, email, pw);
  const nextMail = outbox.find((m) => m.to === email && /sign-in code/i.test(m.subject));
  res = await post('/login/2fa', { code: /code is:\s*(\d{6})/.exec(nextMail.text)[1] }, normalAgain);
  assert.equal(res.headers.get('location'), '/dashboard');
  await db.query('UPDATE content_flags SET auto_suspension_eligible = 0 WHERE user_id = ?', [userId]);
  await db.query("UPDATE content_rule_versions SET severity = 'critical' WHERE id = ?", [versionId]);
  res = await get(`/profiles/${profileId}/edit`, normalAgain);
  page = await res.text();
  csrf = /name="_csrf" value="([^"]+)"/.exec(page)[1];
  const criticalSaveId = /name="_save_id" value="([^"]+)"/.exec(page)[1];
  res = await post(`/profiles/${profileId}/edit`, {
    _csrf: csrf,
    _save_id: criticalSaveId,
    display_name: blockedValue,
    description: '',
    notes: '',
    published: 'on',
  }, normalAgain);
  assert.equal(res.status, 422);
  const criticalSuspension = await db.query(
    "SELECT id, threshold_count FROM content_suspensions WHERE user_id = ? AND status = 'pending'",
    [userId],
  );
  assert.equal(Number(criticalSuspension.rows[0].threshold_count), 1, 'critical match suspends immediately');
  res = await get('/admin/suspensions', adminCookies);
  page = await res.text();
  csrf = /name="_csrf" value="([^"]+)"/.exec(page)[1];
  res = await post(`/admin/suspensions/${criticalSuspension.rows[0].id}/decision`, {
    _csrf: csrf, action: 'extended', reason: 'Repeated prohibited submissions', confirmation: 'WRONG',
  }, adminCookies);
  assert.equal(res.status, 400);
  res = await post(`/admin/suspensions/${criticalSuspension.rows[0].id}/decision`, {
    _csrf: csrf, action: 'extended', reason: 'Repeated prohibited submissions', confirmation: 'EXTEND SUSPENSION',
  }, adminCookies);
  assert.equal(res.status, 302);
  let highImpact = (await db.query('SELECT status, active_user_key FROM content_suspensions WHERE id = ?', [criticalSuspension.rows[0].id])).rows[0];
  assert.equal(highImpact.status, 'extended');
  assert.equal(highImpact.active_user_key, userId);
  assert.equal((await get('/dashboard', normalAgain)).status, 302, 'full session revoked by staff suspension');
  res = await post(`/admin/suspensions/${criticalSuspension.rows[0].id}/decision`, {
    _csrf: csrf, action: 'banned', ban_scope: 'both', reason: 'Account ban after reviewed violations', confirmation: 'BAN ACCOUNT',
  }, adminCookies);
  assert.equal(res.status, 302);
  highImpact = (await db.query('SELECT status, active_user_key FROM content_suspensions WHERE id = ?', [criticalSuspension.rows[0].id])).rows[0];
  assert.equal(highImpact.status, 'banned');
  assert.equal(highImpact.active_user_key, null);
  const { matchAccountBan } = await import('../src/bans.js');
  assert.ok(await matchAccountBan({ userId, email, ip: '127.0.0.1' }));
  assert.equal((await db.query("SELECT COUNT(*) AS count FROM audit_events WHERE event_type = 'ban.created' AND subject_user_id = ?", [userId])).rows[0].count, '1');
  const terminatedId = await insertUser({
    email: `terminated-${suffix}@allowed-${suffix}.example`, password: pw, status: 'approved',
  });
  const { encrypt, keyedHash } = await import('../src/util/crypto.js');
  const config = (await import('../src/config.js')).default;
  const terminalFlagId = newId();
  const terminalSuspensionId = newId();
  const terminalEncrypted = encrypt(config.CONTENT_FLAG_ENCRYPTION_KEY, blockedValue);
  await db.batch([
    {
      sql: `INSERT INTO content_flags
              (id, user_id, rule_version_id, field_type, attempted_ciphertext, attempted_nonce,
               idempotency_key_hash, policy_category, severity, mode, warned_at, created_at)
            VALUES (?, ?, ?, 'display_name', ?, ?, ?, 'test_category', 'warning', 'enforcing', ?, ?)`,
      params: [terminalFlagId, terminatedId, versionId, terminalEncrypted.ciphertext, terminalEncrypted.nonce, keyedHash(`terminate-${suffix}`), now, now],
    },
    {
      sql: `INSERT INTO content_suspensions
              (id, user_id, trigger_flag_id, active_user_key, threshold_count, window_hours, created_at)
            VALUES (?, ?, ?, ?, 3, 24, ?)`,
      params: [terminalSuspensionId, terminatedId, terminalFlagId, terminatedId, now],
    },
  ]);
  res = await post(`/admin/suspensions/${terminalSuspensionId}/decision`, {
    _csrf: csrf, action: 'terminated', reason: 'Account terminated after reviewed violations', confirmation: 'TERMINATE ACCOUNT',
  }, adminCookies);
  assert.equal(res.status, 302);
  assert.equal((await db.query('SELECT status FROM content_suspensions WHERE id = ?', [terminalSuspensionId])).rows[0].status, 'terminated');
  const terminatedUser = (await db.query('SELECT signup_status, staff_role FROM users WHERE id = ?', [terminatedId])).rows[0];
  assert.equal(terminatedUser.signup_status, 'terminated');
  assert.equal(terminatedUser.staff_role, 'none');
  assert.equal((await db.query('SELECT status FROM content_flags WHERE id = ?', [terminalFlagId])).rows[0].status, 'upheld');
});
test('TOTP enrollment then TOTP-only login', { skip }, async () => {
  const { generate } = await import('../src/auth/totp.js');
  const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const email = `totp-${suffix}@allowed-${suffix}.example`;
  const pw = 'totp-user-Passphrase1!-xx';
  await insertUser({ email, password: pw, status: 'approved', role: 'none' });
  const cookies = jar();
  await loginAs(cookies, email, pw);
  let res = await get('/account/security', cookies);
  assert.equal(res.status, 302);
  res = await get('/account/reauth?next=/account/security', cookies);
  let csrf = /name="_csrf" value="([^"]+)"/.exec(await res.text())[1];
  const reauthMail = outbox.find((m) => m.to === email && /confirm a sensitive change/i.test(m.subject));
  const reauthCode = /code is:\s*(\d{6})/.exec(reauthMail.text)[1];
  res = await post('/account/reauth', { _csrf: csrf, password: pw, code: reauthCode, next: '/account/security' }, cookies);
  assert.equal(res.headers.get('location'), '/account/security');
  res = await get('/account/security', cookies);
  csrf = /name="_csrf" value="([^"]+)"/.exec(await res.text())[1];
  res = await post('/account/security/totp/start', { _csrf: csrf }, cookies);
  assert.equal(res.status, 200);
  const startHtml = await res.text();
  const secret = /Manual key: <code>([^<]+)<\/code>/.exec(startHtml)[1];
  csrf = /name="_csrf" value="([^"]+)"/.exec(startHtml)[1];
  const confirmCode = generate(secret);
  res = await post('/account/security/totp/confirm', { _csrf: csrf, code: confirmCode }, cookies);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /Recovery codes|recovery codes/i);
  const urow = await db.query('SELECT twofa_method FROM users WHERE email = ?', [email]);
  assert.equal(urow.rows[0].twofa_method, 'totp');
  const rc = await db.query('SELECT COUNT(*) AS c FROM recovery_codes WHERE user_id = (SELECT id FROM users WHERE email = ?)', [email]);
  assert.equal(Number(rc.rows[0].c), 10);
  await post('/logout', { _csrf: csrf }, cookies);
  const jar2 = jar();
  await get('/consent', jar2);
  await post('/consent', { policies: 'on', age18: 'on', next: '/' }, jar2);
  res = await get('/login', jar2);
  const a = await solveAltcha(await res.text());
  outbox.length = 0;
  res = await post('/login', { email, password: pw, altcha: a }, jar2);
  assert.equal(res.headers.get('location'), '/login/2fa');
  assert.equal(outbox.find((m) => m.to === email && /sign-in code/i.test(m.subject)), undefined, 'no email code for TOTP account');
  res = await get('/login/2fa', jar2);
  assert.match(await res.text(), /authenticator/i);
  const spent = await post('/login/2fa', { code: confirmCode }, jar2);
  assert.equal(spent.status, 401, 'the confirmation code cannot be reused to sign in');
  res = await post('/login/2fa', { code: generate(secret, Date.now() + 30_000) }, jar2);
  assert.equal(res.headers.get('location'), '/dashboard');
  const codeRow = await db.query(
    'SELECT code_hash FROM recovery_codes WHERE user_id = (SELECT id FROM users WHERE email = ?) AND used_at IS NULL LIMIT 1',
    [email],
  );
  assert.ok(codeRow.rows.length > 0);
  const { keyedHash } = await import('../src/util/crypto.js');
  const { newId } = await import('../src/util/ids.js');
  const known = 'abcd-1234';
  const uid = (await db.query('SELECT id FROM users WHERE email = ?', [email])).rows[0].id;
  await db.query('INSERT INTO recovery_codes (id, user_id, code_hash, created_at) VALUES (?, ?, ?, ?)', [newId(), uid, keyedHash(known), Date.now()]);
  const jar3 = jar();
  await get('/consent', jar3);
  await post('/consent', { policies: 'on', age18: 'on', next: '/' }, jar3);
  const a3 = await solveAltcha(await (await get('/login', jar3)).text());
  await post('/login', { email, password: pw, altcha: a3 }, jar3);
  const rec1 = await post('/login/2fa', { code: known }, jar3);
  assert.equal(rec1.headers.get('location'), '/dashboard', 'recovery code accepted once');
  const jar4 = jar();
  await get('/consent', jar4);
  await post('/consent', { policies: 'on', age18: 'on', next: '/' }, jar4);
  const a4 = await solveAltcha(await (await get('/login', jar4)).text());
  await post('/login', { email, password: pw, altcha: a4 }, jar4);
  const rec2 = await post('/login/2fa', { code: known }, jar4);
  assert.equal(rec2.status, 401, 'reused recovery code rejected');
});
async function enrollTotpDirectly(userId, secret) {
  const config = (await import('../src/config.js')).default;
  const { encrypt } = await import('../src/util/crypto.js');
  const enc = encrypt(config.TOTP_ENCRYPTION_KEY, secret);
  const now = Date.now();
  await db.query(
    `UPDATE users SET twofa_method = 'totp', totp_secret_ciphertext = ?, totp_secret_nonce = ?,
       totp_key_version = 1, totp_confirmed_at = ?, totp_last_step = NULL, updated_at = ? WHERE id = ?`,
    [enc.ciphertext, enc.nonce, now, now, userId],
  );
}
async function passwordStep(cookies, email, password) {
  await get('/consent', cookies);
  await post('/consent', { policies: 'on', age18: 'on', next: '/' }, cookies);
  const a = await solveAltcha(await (await get('/login', cookies)).text());
  return post('/login', { email, password, altcha: a }, cookies);
}
test('a used TOTP code cannot be replayed on a second login', { skip }, async () => {
  const { generateSecret, generate, currentStep } = await import('../src/auth/totp.js');
  const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const email = `replay-${suffix}@allowed-${suffix}.example`;
  const pw = 'replay-user-Passphrase1!-x';
  const userId = await insertUser({ email, password: pw, status: 'approved', role: 'none' });
  const secret = generateSecret();
  await enrollTotpDirectly(userId, secret);
  const code = generate(secret);
  const first = jar();
  await passwordStep(first, email, pw);
  const ok = await post('/login/2fa', { code }, first);
  assert.equal(ok.headers.get('location'), '/dashboard', 'first use of the code authenticates');
  const stored = await db.query('SELECT totp_last_step FROM users WHERE id = ?', [userId]);
  assert.equal(Number(stored.rows[0].totp_last_step), currentStep());
  const second = jar();
  await passwordStep(second, email, pw);
  const replay = await post('/login/2fa', { code }, second);
  assert.equal(replay.status, 401, 'replayed TOTP code rejected');
});
test('an Account ban blocks email verification without disclosing the ban', { skip }, async () => {
  const { createBan } = await import('../src/bans.js');
  const cookies = jar();
  const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const email = `banned-${suffix}@allowed-${suffix}.example`;
  const password = 'banned-user-Passphrase1!-x';
  const uname = `banned${suffix}`.slice(0, 20);
  await get('/consent', cookies);
  await post('/consent', { policies: 'on', age18: 'on', next: '/' }, cookies);
  const a = await solveAltcha(await (await get('/signup', cookies)).text());
  outbox.length = 0;
  await post('/signup', { email, password, profile_username: uname, display_name: 'Banned Tester', reason: 'I want a personal profile.', policies: 'on', age18: 'on', altcha: a }, cookies);
  const verifyMail = outbox.find((m) => m.to === email && /verify-email/.test(m.text));
  const verifyPath = /\/verify-email\?token=[^\s]+/.exec(verifyMail.text)[0];
  await createBan({ type: 'email', value: email, scope: 'account', reason: 'test' });
  const res = await get(verifyPath, cookies);
  assert.equal(res.status, 400);
  const html = await res.text();
  assert.match(html, /invalid or has expired/i);
  assert.doesNotMatch(html, /ban/i, 'the response never names a ban');
  const row = await db.query('SELECT email_verified_at FROM users WHERE email = ?', [email]);
  assert.equal(row.rows[0].email_verified_at, null, 'the account stays unverified');
  const token = await db.query(
    "SELECT used_at FROM email_tokens WHERE user_id = (SELECT id FROM users WHERE email = ?) AND purpose = 'verify_email'",
    [email],
  );
  assert.equal(token.rows[0].used_at, null, 'the token is not consumed');
});
test('support is a valid staff role in the schema', { skip }, async () => {
  const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const email = `support-${suffix}@allowed-${suffix}.example`;
  const id = await insertUser({ email, password: 'support-user-Passphrase1!', status: 'approved', role: 'support' });
  const row = await db.query('SELECT staff_role FROM users WHERE id = ?', [id]);
  assert.equal(row.rows[0].staff_role, 'support');
});
test('non-staff cannot reach /admin (404, no existence leak)', { skip }, async () => {
  const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const email = `plain-${suffix}@allowed-${suffix}.example`;
  const pw = 'plain-user-Passphrase1!-xx';
  await insertUser({ email, password: pw, status: 'approved', role: 'none' });
  const cookies = jar();
  await loginAs(cookies, email, pw);
  const res = await get('/admin', cookies);
  assert.equal(res.status, 404);
});
test('sensitive action needs a fresh step-up (email second factor)', { skip }, async () => {
  const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const email = `fresh-${suffix}@allowed-${suffix}.example`;
  const pw = 'freshness-user-Passphrase1!';
  const userId = await insertUser({ email, password: pw, status: 'approved', role: 'none' });
  const cookies = jar();
  await loginAs(cookies, email, pw);
  let res = await get('/account/security', cookies);
  assert.equal(res.status, 302);
  assert.match(res.headers.get('location'), /^\/account\/reauth\?next=%2Faccount%2Fsecurity$/);
  outbox.length = 0;
  res = await get('/account/reauth?next=/account/security', cookies);
  assert.equal(res.status, 200);
  const page = await res.text();
  const csrf = /name="_csrf" value="([^"]+)"/.exec(page)[1];
  const codeMail = outbox.find((m) => m.to === email && /confirm a sensitive change/i.test(m.subject));
  assert.ok(codeMail, 'reauth code email sent');
  const code = /code is:\s*(\d{6})/.exec(codeMail.text)[1];
  res = await post('/account/reauth', { _csrf: csrf, password: 'Not-the-password1!', code, next: '/account/security' }, cookies);
  assert.equal(res.status, 401);
  res = await post('/account/reauth', { _csrf: csrf, password: pw, code, next: '/account/security' }, cookies);
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/account/security');
  res = await get('/account/security', cookies);
  assert.equal(res.status, 200);
  res = await post('/account/reauth', { _csrf: csrf, password: pw, code, next: '/account/security' }, cookies);
  assert.equal(res.status, 401, 'a consumed reauth code is dead');
  const stale = Date.now() - 11 * 60 * 1000;
  await db.query('UPDATE sessions SET reauth_at = ? WHERE user_id = ?', [stale, userId]);
  res = await get('/account/security', cookies);
  assert.equal(res.status, 302);
  assert.match(res.headers.get('location'), /^\/account\/reauth/);
});
test('step-up with a TOTP second factor (no email sent)', { skip }, async () => {
  const { generateSecret, generate } = await import('../src/auth/totp.js');
  const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const email = `freshtotp-${suffix}@allowed-${suffix}.example`;
  const pw = 'freshness-totp-Passphrase1!';
  const userId = await insertUser({ email, password: pw, status: 'approved', role: 'none' });
  const secret = generateSecret();
  await enrollTotpDirectly(userId, secret);
  const cookies = jar();
  await passwordStep(cookies, email, pw);
  let res = await post('/login/2fa', { code: generate(secret) }, cookies);
  assert.equal(res.headers.get('location'), '/dashboard');
  await acceptPoliciesSignedIn(cookies);
  res = await get('/account/security', cookies);
  assert.equal(res.status, 302);
  outbox.length = 0;
  res = await get('/account/reauth?next=/account/security', cookies);
  assert.equal(res.status, 200);
  const csrf = /name="_csrf" value="([^"]+)"/.exec(await res.text())[1];
  assert.equal(outbox.find((m) => m.to === email && /confirm a sensitive change/i.test(m.subject)), undefined, 'no email for a TOTP account');
  res = await post('/account/reauth', { _csrf: csrf, password: pw, code: generate(secret, Date.now() + 30_000), next: '/account/security' }, cookies);
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/account/security');
  res = await get('/account/security', cookies);
  assert.equal(res.status, 200);
  let page = await res.text();
  const securityCsrf = /name="_csrf" value="([^"]+)"/.exec(page)[1];
  res = await post('/account/security/recovery-codes/regenerate', {
    _csrf: securityCsrf, confirmation: 'REPLACE RECOVERY CODES',
  }, cookies);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /Recovery codes/i);
  assert.equal(Number((await db.query('SELECT COUNT(*) AS count FROM recovery_codes WHERE user_id = ?', [userId])).rows[0].count), 10);
  res = await post('/account/security/totp/disable', {
    _csrf: securityCsrf, confirmation: 'USE EMAIL CODES',
  }, cookies);
  assert.equal(res.status, 302);
  const switched = (await db.query(
    `SELECT twofa_method, totp_secret_ciphertext, totp_secret_nonce, totp_confirmed_at
       FROM users WHERE id = ?`,
    [userId],
  )).rows[0];
  assert.equal(switched.twofa_method, 'email');
  assert.equal(switched.totp_secret_ciphertext, null);
  assert.equal(switched.totp_secret_nonce, null);
  assert.equal(switched.totp_confirmed_at, null);
  assert.equal(Number((await db.query('SELECT COUNT(*) AS count FROM recovery_codes WHERE user_id = ?', [userId])).rows[0].count), 0);
});
test('password change preserves the current session and revokes other sessions', { skip }, async () => {
  const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const email = `password-change-${suffix}@allowed-${suffix}.example`;
  const oldPassword = 'old-password-change-Passphrase1!';
  const newPassword = 'new-password-change-Passphrase1!';
  const userId = await insertUser({ email, password: oldPassword, status: 'approved' });
  const current = jar();
  const other = jar();
  await loginAs(current, email, oldPassword);
  await loginAs(other, email, oldPassword);
  let res = await get('/account/reauth?next=/account/security', current);
  let page = await res.text();
  let csrf = /name="_csrf" value="([^"]+)"/.exec(page)[1];
  const reauthMail = [...outbox].reverse().find((m) => m.to === email && /confirm a sensitive change/i.test(m.subject));
  const code = /code is:\s*(\d{6})/.exec(reauthMail.text)[1];
  res = await post('/account/reauth', { _csrf: csrf, password: oldPassword, code, next: '/account/security' }, current);
  assert.equal(res.status, 302);
  res = await get('/account/security', current);
  page = await res.text();
  csrf = /name="_csrf" value="([^"]+)"/.exec(page)[1];
  const rawSessionIds = (await db.query('SELECT id FROM sessions WHERE user_id = ?', [userId])).rows.map((row) => row.id);
  rawSessionIds.forEach((id) => assert.doesNotMatch(page, new RegExp(id), 'database session IDs are not rendered'));
  res = await post('/account/security/password', {
    _csrf: csrf, password: newPassword, confirm_password: newPassword,
  }, current);
  assert.equal(res.status, 302);
  assert.equal((await get('/dashboard', current)).status, 200, 'current session survives');
  assert.equal((await get('/dashboard', other)).headers.get('location'), '/login', 'other session revoked');
  assert.equal(Number((await db.query('SELECT COUNT(*) AS count FROM sessions WHERE user_id = ? AND revoked_at IS NULL', [userId])).rows[0].count), 1);
  const oldAttempt = jar();
  await get('/consent', oldAttempt);
  await post('/consent', { policies: 'on', age18: 'on', next: '/' }, oldAttempt);
  const oldAltcha = await solveAltcha(await (await get('/login', oldAttempt)).text());
  res = await post('/login', { email, password: oldPassword, altcha: oldAltcha }, oldAttempt);
  assert.equal(res.status, 401, 'old password no longer starts a login');
  const fresh = jar();
  await loginAs(fresh, email, newPassword);
  assert.equal((await get('/dashboard', fresh)).status, 200);
});
test('avatar source selection stores only bounded safe image data URIs', { skip }, async () => {
  const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const email = `avatar-${suffix}@allowed-${suffix}.example`;
  const password = 'avatar-source-test-Passphrase1!';
  const userId = await insertUser({ email, password, status: 'approved' });
  const { newId } = await import('../src/util/ids.js');
  const profileId = newId();
  const username = `avatar${suffix}`.slice(0, 30).toLowerCase();
  const now = Date.now();
  await db.batch([
    { sql: 'INSERT INTO profiles (id, owner_user_id, username, username_display, display_name, published, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)', params: [profileId, userId, username, username, 'Avatar Profile', now, now] },
  ]);
  const cookies = jar();
  await loginAs(cookies, email, password);
  let res = await get('/settings', cookies);
  let page = await res.text();
  assert.match(page, /avatar-upload\.js/);
  assert.match(page, /Strip disallowed SVG content/);
  assert.match(page, /data-max-bytes="65536"/);
  const csrf = /name="_csrf" value="([^"]+)"/.exec(page)[1];
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  res = await post('/account/avatar', { _csrf: csrf, avatar_source: 'data', avatar_data_uri: png }, cookies);
  assert.equal(res.status, 302);
  let stored = (await db.query('SELECT avatar_source, avatar_data_uri FROM users WHERE id = ?', [userId])).rows[0];
  assert.equal(stored.avatar_source, 'data');
  assert.equal(stored.avatar_data_uri, png);
  res = await get(`/u/${username}`, cookies);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /data:image\/png;base64,/);
  const unsafeSvg = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>').toString('base64')}`;
  res = await post('/account/avatar', { _csrf: csrf, avatar_source: 'data', avatar_data_uri: unsafeSvg }, cookies);
  assert.equal(res.status, 400);
  const safeSvg = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4" fill="#456"/></svg>').toString('base64')}`;
  res = await post('/account/avatar', { _csrf: csrf, avatar_source: 'data', avatar_data_uri: safeSvg }, cookies);
  assert.equal(res.status, 302);
  stored = (await db.query('SELECT avatar_source, avatar_data_uri FROM users WHERE id = ?', [userId])).rows[0];
  assert.equal(stored.avatar_data_uri, safeSvg);
  res = await post('/account/avatar', { _csrf: csrf, avatar_source: 'identicon', avatar_data_uri: png }, cookies);
  assert.equal(res.status, 302);
  stored = (await db.query('SELECT avatar_source, avatar_data_uri FROM users WHERE id = ?', [userId])).rows[0];
  assert.equal(stored.avatar_source, 'identicon');
  assert.equal(stored.avatar_data_uri, null, 'unused uploaded data is discarded');
});
test('an unpublished profile is visible to its owner and to staff only', { skip }, async () => {
  const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const email = `draft-${suffix}@allowed-${suffix}.example`;
  const otherEmail = `nosy-${suffix}@allowed-nosy-${suffix}.example`;
  const staffEmail = `staff-${suffix}@allowed-staff-${suffix}.example`;
  const password = 'unpublished-preview-Passphrase1!';
  const userId = await insertUser({ email, password, status: 'approved' });
  await insertUser({ email: otherEmail, password, status: 'approved' });
  await insertUser({ email: staffEmail, password, status: 'approved', role: 'support' });
  const { newId } = await import('../src/util/ids.js');
  const profileId = newId();
  const username = `draft${suffix}`.slice(0, 30).toLowerCase();
  const now = Date.now();
  await db.batch([
    { sql: 'INSERT INTO profiles (id, owner_user_id, username, username_display, display_name, description, published, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)', params: [profileId, userId, username, username, 'Draft Profile', '**Still drafting** this bio.', now, now] },
  ]);
  let res = await get(`/u/${username}`);
  assert.equal(res.status, 302, 'a browser that has not passed the policy gate never reaches the page');
  const visitor = jar();
  await get('/consent', visitor);
  await post('/consent', { policies: 'on', age18: 'on', next: '/' }, visitor);
  res = await get(`/u/${username}`, visitor);
  assert.equal(res.status, 404, 'a signed-out visitor cannot see an unpublished profile');
  const nosy = jar();
  await loginAs(nosy, otherEmail, password);
  res = await get(`/u/${username}`, nosy);
  assert.equal(res.status, 404, 'another signed-in account cannot see it either');
  const staffCookies = jar();
  await loginAs(staffCookies, staffEmail, password);
  res = await get(`/u/${username}`, staffCookies);
  assert.equal(res.status, 200, 'staff can still reach an unpublished profile');
  assert.match(await res.text(), /because you are staff/);
  const cookies = jar();
  await loginAs(cookies, email, password);
  res = await get(`/u/${username}`, cookies);
  assert.equal(res.status, 200, 'the owner can preview their own unpublished page');
  const { ROBOTS_DIRECTIVES } = await import('../src/middleware/security-headers.js');
  assert.equal(res.headers.get('x-robots-tag'), ROBOTS_DIRECTIVES);
  let page = await res.text();
  assert.match(page, /Only you can see this page/);
  assert.match(page, new RegExp(`/profiles/${profileId}/edit`));
  assert.match(page, /<strong>Still drafting<\/strong> this bio\./, 'the preview renders the bio Markdown');
  res = await get('/dashboard', cookies);
  page = await res.text();
  assert.match(page, new RegExp(`<a class="button secondary compact" href="/u/${username}" aria-label="Preview the unpublished page for ${username}">Preview page</a>`));
  await db.query('UPDATE profiles SET published = 1 WHERE id = ?', [profileId]);
  res = await get(`/u/${username}`, visitor);
  assert.equal(res.status, 200, 'publishing opens the page to every gate-passing visitor');
  page = await res.text();
  assert.doesNotMatch(page, /not published/);
  res = await get(`/u/${username}`, cookies);
  assert.equal(
    res.headers.get('x-robots-tag'),
    ROBOTS_DIRECTIVES,
    'a published page carries the same no-index instructions as every other page',
  );
});
test('email change requires new-address confirmation and revokes every session', { skip }, async () => {
  const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const oldEmail = `email-old-${suffix}@allowed-${suffix}.example`;
  const newEmail = `email-new-${suffix}@allowed-new-${suffix}.example`;
  const password = 'email-change-test-Passphrase1!';
  const userId = await insertUser({ email: oldEmail, password, status: 'approved' });
  const cookies = jar();
  await loginAs(cookies, oldEmail, password);
  let res = await get('/account/reauth?next=/account/security', cookies);
  let page = await res.text();
  let csrf = /name="_csrf" value="([^"]+)"/.exec(page)[1];
  const reauthMail = [...outbox].reverse().find((m) => m.to === oldEmail && /confirm a sensitive change/i.test(m.subject));
  res = await post('/account/reauth', {
    _csrf: csrf, password, code: /code is:\s*(\d{6})/.exec(reauthMail.text)[1], next: '/account/security',
  }, cookies);
  assert.equal(res.status, 302);
  res = await get('/account/security', cookies);
  page = await res.text();
  csrf = /name="_csrf" value="([^"]+)"/.exec(page)[1];
  outbox.length = 0;
  res = await post('/account/security/email', { _csrf: csrf, email: newEmail }, cookies);
  assert.equal(res.status, 302);
  assert.equal((await db.query('SELECT email FROM users WHERE id = ?', [userId])).rows[0].email, oldEmail, 'address does not change before confirmation');
  const confirmation = outbox.find((m) => m.to === newEmail && /confirm your new email/i.test(m.subject));
  assert.ok(confirmation);
  const link = /https:\/\/test\.example\.com([^\s]+)/.exec(confirmation.text)[1];
  res = await get(link, cookies);
  assert.equal(res.status, 200);
  assert.equal((await db.query('SELECT email FROM users WHERE id = ?', [userId])).rows[0].email, newEmail);
  assert.equal((await get('/dashboard', cookies)).headers.get('location'), '/login', 'email completion revokes current session too');
  assert.ok(outbox.find((m) => m.to === oldEmail && /security notice/i.test(m.subject)));
  assert.ok(outbox.find((m) => m.to === newEmail && /security notice/i.test(m.subject)));
  const oldLogin = jar();
  await get('/consent', oldLogin);
  await post('/consent', { policies: 'on', age18: 'on', next: '/' }, oldLogin);
  const oldAltcha = await solveAltcha(await (await get('/login', oldLogin)).text());
  assert.equal((await post('/login', { email: oldEmail, password, altcha: oldAltcha }, oldLogin)).status, 401);
  const newLogin = jar();
  await loginAs(newLogin, newEmail, password);
  assert.equal((await get('/dashboard', newLogin)).status, 200);
});
test('Administrator recovery resets credentials and authentication state once', { skip }, async () => {
  const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const email = `recovery-target-${suffix}@allowed-${suffix}.example`;
  const adminEmail = `recovery-admin-${suffix}@allowed-${suffix}.example`;
  const oldPassword = 'recovery-old-password-Passphrase1!';
  const newPassword = 'recovery-new-password-Passphrase1!';
  const adminPassword = 'recovery-admin-Passphrase1!';
  const userId = await insertUser({ email, password: oldPassword, status: 'approved' });
  await insertUser({ email: adminEmail, password: adminPassword, status: 'approved', role: 'administrator' });
  const targetSession = jar();
  await loginAs(targetSession, email, oldPassword);
  const { generateSecret } = await import('../src/auth/totp.js');
  await enrollTotpDirectly(userId, generateSecret());
  const { newId } = await import('../src/util/ids.js');
  const { keyedHash } = await import('../src/util/crypto.js');
  await db.query(
    'INSERT INTO recovery_codes (id, user_id, code_hash, created_at) VALUES (?, ?, ?, ?)',
    [newId(), userId, keyedHash('beef-cafe'), Date.now()],
  );
  const passkeyRowId = newId();
  await db.query(
    `INSERT INTO webauthn_credentials (id, user_id, credential_id, public_key, sign_count, backed_up, device_type, name, created_at)
     VALUES (?, ?, ?, ?, 0, 1, 'multiDevice', 'Recovery test key', ?)`,
    [passkeyRowId, userId, `cred-${suffix}`, `pk-${suffix}`, Date.now()],
  );
  await db.query(
    `INSERT INTO webauthn_challenges (id, purpose, user_id, challenge_hash, expires_at, created_at)
     VALUES (?, 'second_factor', ?, ?, ?, ?)`,
    [newId(), userId, keyedHash(`challenge-${suffix}`), Date.now() + 600000, Date.now()],
  );
  await db.query('UPDATE users SET password_login_disabled = 1 WHERE id = ?', [userId]);
  const admin = jar();
  await loginAs(admin, adminEmail, adminPassword);
  let res = await get('/account/reauth?next=/admin/recovery', admin);
  let page = await res.text();
  let csrf = /name="_csrf" value="([^"]+)"/.exec(page)[1];
  const reauthMail = [...outbox].reverse().find((m) => m.to === adminEmail && /confirm a sensitive change/i.test(m.subject));
  res = await post('/account/reauth', {
    _csrf: csrf, password: adminPassword, code: /code is:\s*(\d{6})/.exec(reauthMail.text)[1], next: '/admin/recovery',
  }, admin);
  assert.equal(res.status, 302);
  res = await get('/admin/recovery', admin);
  page = await res.text();
  csrf = /name="_csrf" value="([^"]+)"/.exec(page)[1];
  outbox.length = 0;
  res = await post('/admin/recovery', {
    _csrf: csrf, email, evidence_category: 'mailbox_and_offline_record', reason: 'Mailbox and offline record verified',
  }, admin);
  assert.equal(res.status, 302);
  const recovery = (await db.query('SELECT id, status FROM recovery_cases WHERE user_id = ?', [userId])).rows[0];
  assert.equal(recovery.status, 'pending');
  res = await post(`/admin/recovery/${recovery.id}/decision`, {
    _csrf: csrf, action: 'approved', reason: 'Two independent signals confirmed', confirmation: 'APPROVE RECOVERY',
  }, admin);
  assert.equal(res.status, 302);
  const recoveryMail = outbox.find((m) => m.to === email && /recovery approved/i.test(m.subject));
  assert.ok(recoveryMail);
  assert.match(recoveryMail.text, /recovery codes and passkeys, turns off passkey-only sign-in/);
  const resetPath = /https:\/\/test\.example\.com([^\s]+)/.exec(recoveryMail.text)[1];
  const resetBrowser = jar();
  await get('/consent', resetBrowser);
  await post('/consent', { policies: 'on', age18: 'on', next: resetPath }, resetBrowser);
  res = await get(resetPath, resetBrowser);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /recovery codes and passkeys, turns off passkey-only sign-in/);
  res = await post(resetPath, { password: newPassword, confirm_password: newPassword }, resetBrowser);
  assert.equal(res.status, 200);
  const recovered = (await db.query(
    'SELECT twofa_method, totp_secret_ciphertext, password_login_disabled FROM users WHERE id = ?', [userId],
  )).rows[0];
  assert.equal(recovered.twofa_method, 'email');
  assert.equal(recovered.totp_secret_ciphertext, null);
  assert.equal(Number(recovered.password_login_disabled), 0, 'passkey-only sign-in is turned off');
  assert.equal(Number((await db.query('SELECT COUNT(*) AS count FROM webauthn_credentials WHERE user_id = ?', [userId])).rows[0].count), 0);
  assert.equal(Number((await db.query('SELECT COUNT(*) AS count FROM webauthn_challenges WHERE user_id = ?', [userId])).rows[0].count), 0);
  const securityNotice = outbox.find((m) => m.to === email && /Administrative recovery was completed/.test(m.text));
  assert.ok(securityNotice);
  assert.match(securityNotice.text, /all passkeys were removed, passkey-only sign-in was turned off/);
  assert.equal(Number((await db.query('SELECT COUNT(*) AS count FROM recovery_codes WHERE user_id = ?', [userId])).rows[0].count), 0);
  assert.equal((await db.query('SELECT status, active_user_key FROM recovery_cases WHERE id = ?', [recovery.id])).rows[0].status, 'completed');
  assert.equal((await get('/dashboard', targetSession)).headers.get('location'), '/login');
  assert.equal((await get(resetPath, resetBrowser)).status, 404, 'recovery capability is single use');
  const fresh = jar();
  await loginAs(fresh, email, newPassword);
  assert.equal((await get('/dashboard', fresh)).status, 200);
});
test('account deletion restricts immediately, cancels freshly, and purges after a hold', { skip }, async () => {
  const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const email = `delete-${suffix}@allowed-${suffix}.example`;
  const adminEmail = `delete-owner-${suffix}@allowed-${suffix}.example`;
  const password = 'account-deletion-test-Passphrase1!';
  const userId = await insertUser({ email, password, status: 'approved' });
  const ownerId = await insertUser({ email: adminEmail, password: password, status: 'approved', role: 'owner' });
  const { newId } = await import('../src/util/ids.js');
  const profileId = newId();
  const now = Date.now();
  await db.batch([
    { sql: 'INSERT INTO profiles (id, owner_user_id, username, username_display, display_name, published, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)', params: [profileId, userId, `delete${suffix}`.slice(0, 30).toLowerCase(), `Delete${suffix}`.slice(0, 30), 'Delete Profile', now, now] },
  ]);
  const cookies = jar();
  await loginAs(cookies, email, password);
  let res = await get('/account/reauth?next=/account/deletion', cookies);
  let page = await res.text();
  let csrf = /name="_csrf" value="([^"]+)"/.exec(page)[1];
  let reauthMail = [...outbox].reverse().find((m) => m.to === email && /confirm a sensitive change/i.test(m.subject));
  await post('/account/reauth', { _csrf: csrf, password, code: /code is:\s*(\d{6})/.exec(reauthMail.text)[1], next: '/account/deletion' }, cookies);
  res = await get('/account/deletion', cookies);
  page = await res.text();
  csrf = /name="_csrf" value="([^"]+)"/.exec(page)[1];
  res = await post('/account/deletion', { _csrf: csrf, confirmation: 'DELETE MY ACCOUNT' }, cookies);
  assert.equal(res.status, 302);
  assert.equal(Number((await db.query('SELECT published FROM profiles WHERE id = ?', [profileId])).rows[0].published), 0);
  assert.equal((await get('/dashboard', cookies)).headers.get('location'), '/account/deletion');
  res = await post('/account/deletion/cancel', { _csrf: csrf, confirmation: 'CANCEL DELETION' }, cookies);
  assert.match(res.headers.get('location'), /^\/account\/reauth/, 'cancellation requires a new step-up');
  outbox.length = 0;
  res = await get('/account/reauth?next=/account/deletion', cookies);
  page = await res.text();
  csrf = /name="_csrf" value="([^"]+)"/.exec(page)[1];
  reauthMail = outbox.find((m) => m.to === email && /confirm a sensitive change/i.test(m.subject));
  await post('/account/reauth', { _csrf: csrf, password, code: /code is:\s*(\d{6})/.exec(reauthMail.text)[1], next: '/account/deletion' }, cookies);
  res = await post('/account/deletion/cancel', { _csrf: csrf, confirmation: 'CANCEL DELETION' }, cookies);
  assert.equal(res.status, 302);
  assert.equal(Number((await db.query('SELECT published FROM profiles WHERE id = ?', [profileId])).rows[0].published), 1);
  res = await get('/account/deletion', cookies);
  page = await res.text();
  csrf = /name="_csrf" value="([^"]+)"/.exec(page)[1];
  await post('/account/deletion', { _csrf: csrf, confirmation: 'DELETE MY ACCOUNT' }, cookies);
  const deletion = (await db.query("SELECT id FROM deletion_requests WHERE user_id = ? AND status = 'pending'", [userId])).rows[0];
  const holdId = newId();
  await db.batch([
    { sql: 'UPDATE deletion_requests SET purge_after = ? WHERE id = ?', params: [Date.now() - 1, deletion.id] },
    { sql: 'INSERT INTO legal_holds (id, user_id, scope, reason, created_by, started_at, review_at) VALUES (?, ?, ?, ?, ?, ?, ?)', params: [holdId, userId, 'Account records', 'Documented preservation duty', ownerId, now, now + 7 * 24 * 60 * 60 * 1000] },
  ]);
  const { runMaintenance } = await import('../src/maintenance.js');
  await runMaintenance({ now: Date.now(), log: () => {} });
  assert.equal((await db.query('SELECT status FROM deletion_requests WHERE id = ?', [deletion.id])).rows[0].status, 'held');
  assert.equal((await db.query('SELECT email FROM users WHERE id = ?', [userId])).rows[0].email, email, 'legal hold pauses purge');
  await db.batch([
    { sql: 'UPDATE legal_holds SET released_at = ? WHERE id = ?', params: [Date.now(), holdId] },
    { sql: "UPDATE deletion_requests SET status = 'pending' WHERE id = ?", params: [deletion.id] },
  ]);
  await runMaintenance({ now: Date.now(), log: () => {} });
  assert.equal((await db.query('SELECT id FROM users WHERE id = ?', [userId])).rows.length, 0, 'the account and its address are erased');
  assert.equal((await db.query('SELECT id FROM profiles WHERE id = ?', [profileId])).rows.length, 0);
  assert.equal((await db.query('SELECT id FROM deletion_requests WHERE id = ?', [deletion.id])).rows.length, 0);
  assert.equal((await db.query('SELECT id FROM sessions WHERE user_id = ?', [userId])).rows.length, 0);
  const auditRefs = await db.query("SELECT subject_user_id FROM audit_events WHERE event_type = 'account.deletion_requested' AND target = ?", [deletion.id]);
  assert.match(auditRefs.rows[0].subject_user_id, /^deleted:/);
});
test('reauth return path rejects an off-site redirect', { skip }, async () => {
  const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const email = `redir-${suffix}@allowed-${suffix}.example`;
  const pw = 'open-redirect-Passphrase1!';
  await insertUser({ email, password: pw, status: 'approved', role: 'none' });
  const cookies = jar();
  await loginAs(cookies, email, pw);
  const res = await get('/account/reauth?next=https://evil.example/x', cookies);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /name="next" value="\/settings"/);
  assert.doesNotMatch(html, /evil\.example/);
});
test('account export is emailed only, with a renewable download window', { skip }, async () => {
  const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const email = `export-${suffix}@allowed-${suffix}.example`;
  const pw = 'export-user-Passphrase1!-xx';
  const userId = await insertUser({ email, password: pw, status: 'approved', role: 'none' });
  const cookies = jar();
  await loginAs(cookies, email, pw);
  let res = await get('/account/export', cookies);
  assert.equal(res.status, 200);
  let page = await res.text();
  assert.doesNotMatch(page, /action="\/account\/export\/download"/, 'there is no direct download');
  assert.doesNotMatch(page, /Download now/);
  let csrf = /name="_csrf" value="([^"]+)"/.exec(page)[1];
  res = await post('/account/export/link', { _csrf: csrf }, cookies);
  assert.equal(res.status, 302);
  assert.match(res.headers.get('location'), /^\/account\/reauth/, 'emailing a link still needs fresh authentication');
  outbox.length = 0;
  res = await get('/account/reauth?next=/account/export', cookies);
  csrf = /name="_csrf" value="([^"]+)"/.exec(await res.text())[1];
  const reauthMail = outbox.find((m) => m.to === email && /confirm a sensitive change/i.test(m.subject));
  const code = /code is:\s*(\d{6})/.exec(reauthMail.text)[1];
  res = await post('/account/reauth', { _csrf: csrf, password: pw, code, next: '/account/export' }, cookies);
  assert.equal(res.headers.get('location'), '/account/export');
  res = await get('/account/export', cookies);
  csrf = /name="_csrf" value="([^"]+)"/.exec(await res.text())[1];
  res = await post('/account/export/download', { _csrf: csrf }, cookies);
  assert.equal(res.status, 404, 'the direct-download endpoint is gone');
  const { newId: exportNewId } = await import('../src/util/ids.js');
  const passkeyCredentialId = `export-credential-id-${suffix}`;
  const passkeyPublicKey = `export-public-key-${suffix}`;
  const passkeyUserHandle = `export-user-handle-${suffix}`;
  await db.query('UPDATE users SET webauthn_user_handle = ? WHERE id = ?', [passkeyUserHandle, userId]);
  await db.query(
    `INSERT INTO webauthn_credentials (id, user_id, credential_id, public_key, sign_count, transports, backed_up, device_type, name, created_at, last_used_at)
     VALUES (?, ?, ?, ?, 7, '["internal"]', 1, 'multiDevice', 'Export test key', ?, ?)`,
    [exportNewId(), userId, passkeyCredentialId, passkeyPublicKey, Date.now() - 1000, Date.now()],
  );
  const { collectUserData, buildExportZip } = await import('../src/data-export.js');
  const collected = await collectUserData(userId);
  assert.equal(collected.account.email, email);
  for (const forbidden of ['password_hash', 'password_hash_version', 'totp_secret_ciphertext', 'totp_secret_nonce', 'totp_key_version', 'totp_last_step', 'webauthn_user_handle']) {
    assert.equal(Object.hasOwn(collected.account, forbidden), false, `${forbidden} is excluded`);
  }
  assert.equal(Number(collected.account.password_login_disabled), 0);
  assert.equal(collected.passkeys.length, 1);
  for (const passkey of collected.passkeys) {
    assert.deepEqual(Object.keys(passkey).sort(), ['backed_up', 'created_at', 'device_type', 'last_used_at', 'name']);
  }
  assert.equal(collected.passkeys[0].name, 'Export test key');
  {
    const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { spawnSync } = await import('node:child_process');
    const zip = buildExportZip(collected);
    const chunks = [];
    const done = new Promise((resolve, reject) => {
      zip.outputStream.on('data', (chunk) => chunks.push(chunk));
      zip.outputStream.once('end', resolve);
      zip.outputStream.once('error', reject);
    });
    zip.end();
    await done;
    const dir = await mkdtemp(join(tmpdir(), 'nameless-export-passkeys-'));
    try {
      const zipPath = join(dir, 'export.zip');
      await writeFile(zipPath, Buffer.concat(chunks));
      const text = spawnSync('unzip', ['-p', zipPath], { encoding: 'utf8' });
      assert.equal(text.status, 0, text.stderr);
      assert.match(text.stdout, /Export test key/);
      assert.match(text.stdout, /Backed Up: Yes/);
      assert.match(text.stdout, /Password Login Disabled: No/);
      for (const secret of [passkeyCredentialId, passkeyPublicKey, passkeyUserHandle]) {
        assert.equal(text.stdout.includes(secret), false, 'the export never contains passkey secrets or identifiers');
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  outbox.length = 0;
  res = await post('/account/export/link', { _csrf: csrf }, cookies);
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/account/export?sent=1');
  const exportMail = outbox.find((m) => m.to === email && /account data export/i.test(m.subject));
  assert.ok(exportMail, 'export link email sent');
  const downloadPath = /\/account\/export\/download\/[A-Za-z0-9_-]+/.exec(exportMail.text)[0];
  const rawToken = downloadPath.split('/').at(-1);
  const tokenRow = await db.query('SELECT token_hash, used_at, expires_at, created_at FROM data_export_tokens WHERE user_id = ?', [userId]);
  assert.equal(tokenRow.rows.length, 1);
  assert.notEqual(tokenRow.rows[0].token_hash, rawToken);
  assert.equal(tokenRow.rows[0].used_at, null);
  assert.ok(Number(tokenRow.rows[0].expires_at) - Number(tokenRow.rows[0].created_at) >= 14 * 24 * 60 * 60 * 1000 - 1000);
  const initialDeadline = Date.now() + 60_000;
  await db.query('UPDATE data_export_tokens SET expires_at = ? WHERE token_hash = ?', [initialDeadline, tokenRow.rows[0].token_hash]);
  const capabilityBrowser = jar();
  res = await get(downloadPath, capabilityBrowser);
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/consent');
  assert.doesNotMatch(res.headers.get('location'), new RegExp(rawToken), 'token is not copied into the consent URL');
  await get('/consent', capabilityBrowser);
  res = await post('/consent', { policies: 'on', age18: 'on', next: '/' }, capabilityBrowser);
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), downloadPath, 'consent returns directly to the encrypted same-origin path');
  res = await get(res.headers.get('location'), capabilityBrowser);
  assert.equal(res.status, 200);
  assert.deepEqual(Buffer.from(await res.arrayBuffer()).subarray(0, 4), Buffer.from('PK\x03\x04', 'binary'));
  const activated = await db.query('SELECT used_at, expires_at FROM data_export_tokens WHERE token_hash = ?', [(await import('../src/util/crypto.js')).keyedHash(rawToken)]);
  assert.ok(activated.rows[0].used_at);
  assert.ok(Number(activated.rows[0].expires_at) - Number(activated.rows[0].used_at) >= 7 * 24 * 60 * 60 * 1000 - 1000);
  assert.ok(Number(activated.rows[0].expires_at) > initialDeadline);
  res = await get(downloadPath, capabilityBrowser);
  assert.equal(res.status, 200);
  await res.arrayBuffer();
  await db.query('UPDATE data_export_tokens SET expires_at = ? WHERE token_hash = ?', [Date.now() - 1, (await import('../src/util/crypto.js')).keyedHash(rawToken)]);
  res = await get(downloadPath, capabilityBrowser);
  assert.equal(res.status, 404);
  outbox.length = 0;
  res = await post('/account/export/link', { _csrf: csrf }, cookies);
  assert.equal(res.status, 302);
  const blockedMail = outbox.find((m) => m.to === email && /account data export/i.test(m.subject));
  const blockedPath = /\/account\/export\/download\/[A-Za-z0-9_-]+/.exec(blockedMail.text)[0];
  const { createBan } = await import('../src/bans.js');
  await createBan({ type: 'user', value: userId, scope: 'account', reason: 'test' });
  assert.equal(Number((await db.query('SELECT COUNT(*) AS count FROM webauthn_credentials WHERE user_id = ?', [userId])).rows[0].count), 0, 'a user ban removes passkeys');
  res = await get(blockedPath, capabilityBrowser);
  assert.equal(res.status, 404);
  assert.doesNotMatch(await res.text(), /ban/i);
  const unused = await db.query('SELECT used_at FROM data_export_tokens WHERE token_hash = ?', [(await import('../src/util/crypto.js')).keyedHash(blockedPath.split('/').at(-1))]);
  assert.equal(unused.rows[0].used_at, null);
});
async function insertPublishedProfile({ key, display, userId, primary = false }) {
  const { newId } = await import('../src/util/ids.js');
  const pid = newId();
  const now = Date.now();
  await db.batch([
    { sql: `INSERT INTO profiles (id, owner_user_id, username, username_display, display_name, published, is_primary, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)`, params: [pid, userId, key, display, display, primary ? 1 : 0, now, now] },
  ]);
  return pid;
}
test('an account creates more profiles up to its limit, and deletion holds the username', { skip }, async () => {
  const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const email = `multi-${suffix}@allowed-${suffix}.example`;
  const pw = 'multi-profile-Passphrase1!-xx';
  const userId = await insertUser({ email, password: pw, status: 'approved', role: 'none' });
  const first = `first${suffix}`.slice(0, 30).toLowerCase();
  await insertPublishedProfile({ key: first, display: first, userId, primary: true });
  const cookies = jar();
  await loginAs(cookies, email, pw);
  let res = await get('/profiles/new', cookies);
  assert.equal(res.status, 200);
  let csrf = /name="_csrf" value="([^"]+)"/.exec(await res.text())[1];
  const second = `second${suffix}`.slice(0, 30).toLowerCase();
  res = await post('/profiles/new', { _csrf: csrf, username: second, display_name: 'Second Profile' }, cookies);
  assert.equal(res.status, 302);
  const editPath = res.headers.get('location');
  assert.match(editPath, /^\/profiles\/[A-Za-z0-9_-]+\/edit$/);
  const created = await db.query('SELECT id, owner_user_id, published FROM profiles WHERE username = ?', [second]);
  assert.equal(created.rows[0].owner_user_id, userId, 'the new profile belongs to the account');
  assert.equal(Number(created.rows[0].published), 0, 'a new profile starts unpublished');
  const claim = await db.query('SELECT state, profile_id FROM public_username_claims WHERE username = ?', [second]);
  assert.equal(claim.rows[0].state, 'active');
  assert.equal(claim.rows[0].profile_id, created.rows[0].id);
  res = await post('/profiles/new', { _csrf: csrf, username: second, display_name: 'Duplicate' }, cookies);
  assert.equal(res.status, 409, 'a taken username cannot be claimed twice');
  res = await get('/dashboard', cookies);
  let page = await res.text();
  assert.match(page, /Using 2 of 5 profiles\./);
  assert.doesNotMatch(page, /\/delete/, 'the dashboard never deletes a profile');
  const profileId = created.rows[0].id;
  res = await get(`/profiles/${profileId}/edit`, cookies);
  page = await res.text();
  assert.match(page, new RegExp(`/profiles/${profileId}/delete`), 'the editor carries the delete form');
  csrf = /name="_csrf" value="([^"]+)"/.exec(page)[1];
  res = await post(`/profiles/${profileId}/delete`, { _csrf: csrf, confirmation: 'nope' }, cookies);
  assert.equal(res.status, 400, 'the profile username is required');
  assert.equal((await db.query('SELECT id FROM profiles WHERE id = ?', [profileId])).rows.length, 1);
  res = await post(`/profiles/${profileId}/delete`, { _csrf: csrf, confirmation: second.toUpperCase() }, cookies);
  assert.equal(res.status, 400, 'the confirmation is case sensitive');
  res = await post(`/profiles/${profileId}/delete`, { _csrf: csrf, confirmation: second }, cookies);
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/dashboard');
  assert.equal((await db.query('SELECT id FROM profiles WHERE id = ?', [profileId])).rows.length, 0);
  const held = await db.query('SELECT state, reserved_user_id, reserved_until FROM public_username_claims WHERE username = ?', [second]);
  assert.equal(held.rows[0].state, 'reserved');
  assert.equal(held.rows[0].reserved_user_id, userId);
  assert.ok(Number(held.rows[0].reserved_until) - Date.now() > 6 * 24 * 60 * 60 * 1000, 'the hold lasts about seven days');
  const otherEmail = `multi-other-${suffix}@allowed-other-${suffix}.example`;
  await insertUser({ email: otherEmail, password: pw, status: 'approved', role: 'none' });
  const other = jar();
  await loginAs(other, otherEmail, pw);
  res = await get('/profiles/new', other);
  const otherCsrf = /name="_csrf" value="([^"]+)"/.exec(await res.text())[1];
  res = await post('/profiles/new', { _csrf: otherCsrf, username: second, display_name: 'Taken Name' }, other);
  assert.equal(res.status, 409, 'another account cannot take a held username');
  assert.match(await res.text(), /held after a recent deletion/);
  res = await get('/profiles/new', cookies);
  csrf = /name="_csrf" value="([^"]+)"/.exec(await res.text())[1];
  res = await post('/profiles/new', { _csrf: csrf, username: second, display_name: 'Second Again' }, cookies);
  assert.equal(res.status, 302, 'the holding account may reclaim its own username');
  const { releaseExpiredUsernameHolds } = await import('../src/profiles.js');
  const thirdName = `third${suffix}`.slice(0, 30).toLowerCase();
  await db.query(
    `INSERT INTO public_username_claims (username, username_display, state, reserved_user_id, reserved_until, created_at)
     VALUES (?, ?, 'reserved', ?, ?, ?)`,
    [thirdName, thirdName, userId, Date.now() - 1000, Date.now()],
  );
  assert.ok(await releaseExpiredUsernameHolds(Date.now()) >= 1, 'maintenance releases expired holds');
  assert.equal((await db.query('SELECT username FROM public_username_claims WHERE username = ?', [thirdName])).rows.length, 0);
  const reclaimed = await db.query('SELECT id, is_primary FROM profiles WHERE username = ?', [second]);
  assert.equal(Number(reclaimed.rows[0].is_primary), 0, 'a reclaimed profile is not primary');
  const firstRow = await db.query('SELECT id, is_primary FROM profiles WHERE username = ?', [first]);
  assert.equal(Number(firstRow.rows[0].is_primary), 1, 'the original profile still leads');
  res = await get(`/profiles/${reclaimed.rows[0].id}/edit`, cookies);
  const editorPage = await res.text();
  csrf = /name="_csrf" value="([^"]+)"/.exec(editorPage)[1];
  assert.match(editorPage, /contact support if you need this profile to hold it/, 'the owner is told to contact support');
  res = await post(`/profiles/${reclaimed.rows[0].id}/primary`, { _csrf: csrf }, cookies);
  assert.equal(res.status, 404, 'an account cannot move the primary role itself');
  const { makePrimaryStatements } = await import('../src/profiles.js');
  await db.batch(makePrimaryStatements({ userId, profileId: reclaimed.rows[0].id }));
  const after = await db.query('SELECT id, is_primary FROM profiles WHERE owner_user_id = ? ORDER BY created_at', [userId]);
  assert.equal(after.rows.filter((row) => Number(row.is_primary) === 1).length, 1, 'exactly one profile stays primary');
  assert.equal(Number(after.rows.find((row) => row.id === reclaimed.rows[0].id).is_primary), 1, 'the role moved');
  res = await post(`/profiles/${firstRow.rows[0].id}/delete`, { _csrf: csrf, confirmation: first }, cookies);
  assert.equal(res.status, 302, 'the former primary can now be deleted');
  res = await get('/profiles/new', cookies);
  let newPage = await res.text();
  assert.match(newPage, new RegExp(first), 'its username is offered back');
  csrf = /name="_csrf" value="([^"]+)"/.exec(newPage)[1];
  res = await post('/profiles/holds/release', { _csrf: csrf, username: first }, cookies);
  assert.equal(res.status, 302, 'a hold can be released early');
  const gone = await db.query('SELECT username FROM public_username_claims WHERE username = ?', [first]);
  assert.equal(gone.rows.length, 0, 'the username returns to the pool at once');
  res = await post('/profiles/holds/release', { _csrf: csrf, username: `never${suffix}` }, cookies);
  assert.equal(res.status, 404, 'a username this account never held cannot be released');
  await db.query('UPDATE users SET profile_limit = 1 WHERE id = ?', [userId]);
  res = await get('/profiles/new', cookies);
  page = await res.text();
  assert.match(page, /This account uses 1 of its 1 profile\./);
  assert.doesNotMatch(page, /name="username"/, 'an Administrator override caps the account');
  res = await post('/profiles/new', { _csrf: csrf, username: `over${suffix}`.slice(0, 30).toLowerCase(), display_name: 'Over Limit' }, cookies);
  assert.equal(res.status, 409, 'the limit is enforced on the server too');
});
test('accepting the policies records it for a signed-in account, once per version', { skip }, async () => {
  const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const email = `consent-${suffix}@allowed-${suffix}.example`;
  const pw = 'consent-record-Passphrase1!';
  const userId = await insertUser({ email, password: pw, status: 'approved' });
  const { TERMS_VERSION, PRIVACY_VERSION } = await import('../src/policy.js');
  const rowsFor = async () => (await db.query(
    'SELECT terms_version, privacy_version, age_18_attested_at, keyed_ip_hash FROM policy_acceptances WHERE user_id = ?',
    [userId],
  )).rows;
  assert.equal((await rowsFor()).length, 0, 'an account made outside signup starts with none');
  const signedOut = jar();
  await get('/consent', signedOut);
  await post('/consent', { policies: 'on', age18: 'on', next: '/' }, signedOut);
  assert.equal((await rowsFor()).length, 0, 'a signed-out browser records nothing against the account');
  const cookies = jar();
  await loginAs(cookies, email, pw);
  const consentPage = await (await get('/consent', cookies)).text();
  const consentCsrf = /name="_csrf" value="([^"]+)"/.exec(consentPage)[1];
  const accept = () => post('/consent', { _csrf: consentCsrf, policies: 'on', age18: 'on', next: '/' }, cookies);
  const accepted = await accept();
  assert.equal(accepted.status, 302, 'a signed-in acceptance goes through');
  const recorded = await rowsFor();
  assert.equal(recorded.length, 1, 'accepting while signed in is recorded');
  assert.equal(recorded[0].terms_version, TERMS_VERSION);
  assert.equal(recorded[0].privacy_version, PRIVACY_VERSION);
  assert.ok(Number(recorded[0].age_18_attested_at) > 0, 'the age attestation is stamped');
  assert.ok(recorded[0].keyed_ip_hash, 'the acceptance keeps a keyed IP hash');
  await accept();
  await accept();
  assert.equal((await rowsFor()).length, 1, 'the same version is never recorded twice');
  await db.query(
    `INSERT INTO policy_acceptances (id, user_id, terms_version, privacy_version, age_18_attested_at, accepted_at)
     VALUES (?, ?, '1999-01-01.1', '1999-01-01.1', ?, ?)`,
    [(await import('../src/util/ids.js')).newId(), userId, Date.now(), Date.now()],
  );
  const { recordAcceptance } = await import('../src/policy.js');
  assert.equal(await recordAcceptance({ userId }), false, 'the current version is already on file');
  assert.equal((await rowsFor()).filter((row) => row.terms_version === TERMS_VERSION).length, 1);
});
test('a signed-in account with no stored acceptance is forced back through consent', { skip }, async () => {
  const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const email = `forced-consent-${suffix}@allowed-${suffix}.example`;
  const pw = 'forced-consent-Passphrase1!';
  const userId = await insertUser({ email, password: pw, status: 'approved' });
  const rowsFor = async () => (await db.query(
    'SELECT id FROM policy_acceptances WHERE user_id = ?',
    [userId],
  )).rows;
  const cookies = jar();
  await get('/consent', cookies);
  await post('/consent', { policies: 'on', age18: 'on', next: '/' }, cookies);
  let res = await get('/login', cookies);
  const altcha = await solveAltcha(await res.text());
  outbox.length = 0;
  await post('/login', { email, password: pw, altcha }, cookies);
  const codeMail = outbox.find((m) => m.to === email && /sign-in code/i.test(m.subject));
  await post('/login/2fa', { code: /code is:\s*(\d{6})/.exec(codeMail.text)[1] }, cookies);
  assert.equal((await rowsFor()).length, 0, 'the cookie alone leaves nothing on file');
  res = await get('/settings', cookies);
  assert.equal(res.status, 302, 'a valid policy cookie no longer satisfies the gate');
  assert.equal(res.headers.get('location'), '/consent?next=%2Fsettings');
  await acceptPoliciesSignedIn(cookies);
  assert.equal((await rowsFor()).length, 1, 're-accepting stores the acceptance');
  res = await get('/settings', cookies);
  assert.equal(res.status, 200, 'the gate opens once the acceptance is on file');
});
test('usernames are case-insensitive but the URL canonicalizes to the stored casing', { skip }, async () => {
  const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const email = `case-${suffix}@allowed-${suffix}.example`;
  const userId = await insertUser({ email, password: 'case-user-Passphrase1!-xx', status: 'approved', role: 'none' });
  const display = `CaseUser${suffix}`.slice(0, 32);
  const key = display.toLowerCase();
  await insertPublishedProfile({ key, display, userId });
  const viewer = jar();
  await get('/consent', viewer);
  await post('/consent', { policies: 'on', age18: 'on', next: '/' }, viewer);
  let res = await get(`/u/${display}`, viewer);
  assert.equal(res.status, 200);
  assert.match(await res.text(), new RegExp(`@${display}`));
  res = await get(`/u/${key}`, viewer);
  assert.equal(res.status, 301);
  assert.equal(res.headers.get('location'), `/u/${display}`);
  res = await get(`/u/${display.toUpperCase()}`, viewer);
  assert.equal(res.status, 301);
  assert.equal(res.headers.get('location'), `/u/${display}`);
  res = await get(`/@${key}`, viewer);
  assert.equal(res.status, 301);
  assert.equal(res.headers.get('location'), `/u/${key}`);
  res = await get(res.headers.get('location'), viewer);
  assert.equal(res.status, 301);
  assert.equal(res.headers.get('location'), `/u/${display}`);
  res = await get(`/user/${display}`, viewer);
  assert.equal(res.status, 301);
  assert.equal(res.headers.get('location'), `/u/${display}`);
});
test('signup stores the username casing while enforcing case-insensitive uniqueness', { skip }, async () => {
  const cookies = jar();
  const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const email = `mc-${suffix}@allowed-${suffix}.example`;
  const password = 'mixed-case-Passphrase1!-x';
  const display = `MixedCase${suffix}`.slice(0, 32);
  await get('/consent', cookies);
  await post('/consent', { policies: 'on', age18: 'on', next: '/' }, cookies);
  let a = await solveAltcha(await (await get('/signup', cookies)).text());
  let res = await post('/signup', { email, password, profile_username: display, display_name: 'Mixed Case', reason: 'I want a personal profile.', policies: 'on', age18: 'on', altcha: a }, cookies);
  assert.equal(res.status, 200);
  const claim = await db.query('SELECT username, username_display FROM public_username_claims WHERE username = ?', [display.toLowerCase()]);
  assert.equal(claim.rows.length, 1);
  assert.equal(claim.rows[0].username_display, display);
  const other = jar();
  await get('/consent', other);
  await post('/consent', { policies: 'on', age18: 'on', next: '/' }, other);
  a = await solveAltcha(await (await get('/signup', other)).text());
  res = await post('/signup', { email: `mc2-${suffix}@allowed-${suffix}.example`, password, profile_username: display.toUpperCase(), display_name: 'Mixed Case', reason: 'I want a personal profile.', policies: 'on', age18: 'on', altcha: a }, other);
  assert.equal(res.status, 400);
  assert.match(await res.text(), /unavailable/i);
});
test('magic link is inert without the matching pending cookie', { skip }, async () => {
  const cookies = jar();
  const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const email = `magic-${suffix}@allowed-${suffix}.example`;
  const password = 'another-long-enough-Passphrase1!';
  const uname = `magic${suffix}`.slice(0, 20);
  await get('/consent', cookies);
  await post('/consent', { policies: 'on', age18: 'on', next: '/' }, cookies);
  let res = await get('/signup', cookies);
  const a1 = await solveAltcha(await res.text());
  await post('/signup', { email, password, profile_username: uname, display_name: 'Magic Tester', reason: 'I want a personal profile.', policies: 'on', age18: 'on', altcha: a1 }, cookies);
  await db.query('UPDATE users SET signup_status = ?, email_verified_at = ? WHERE email = ?', ['approved', Date.now(), email]);
  res = await get('/login', cookies);
  const a2 = await solveAltcha(await res.text());
  outbox.length = 0;
  await post('/login', { email, password, altcha: a2 }, cookies);
  const codeMail = outbox.find((m) => m.to === email && /sign-in code/i.test(m.subject));
  const link = /\/login\/2fa\/email-link\/[^\s]+/.exec(codeMail.text)[0];
  const other = jar();
  await get('/consent', other);
  await post('/consent', { policies: 'on', age18: 'on', next: '/' }, other);
  const inert = await get(link, other);
  assert.equal(inert.status, 200);
  assert.match(await inert.text(), /original browser/i);
  const code = /code is:\s*(\d{6})/.exec(codeMail.text)[1];
  const done = await post('/login/2fa', { code }, cookies);
  assert.equal(done.headers.get('location'), '/dashboard');
});
async function reauthFor(cookies, email, password, next) {
  let page = await (await get(`/account/reauth?next=${encodeURIComponent(next)}`, cookies)).text();
  const csrf = /name="_csrf" value="([^"]+)"/.exec(page)[1];
  const mail = [...outbox].reverse().find((m) => m.to === email && /confirm a sensitive change/i.test(m.subject));
  const code = /code is:\s*(\d{6})/.exec(mail.text)[1];
  await post('/account/reauth', { _csrf: csrf, password, code, next }, cookies);
}
test('an Administrator can require every account to choose a new password', { skip }, async () => {
  const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const adminEmail = `mandate-admin-${suffix}@allowed-${suffix}.example`;
  const userEmail = `mandate-user-${suffix}@allowed-${suffix}.example`;
  const adminPw = 'mandate-admin-Passphrase1!';
  const userPw = 'mandate-user-Passphrase1!';
  const newPw = 'Mandate-fresh-Passphrase2!';
  await insertUser({ email: adminEmail, password: adminPw, status: 'approved', role: 'administrator' });
  const userId = await insertUser({ email: userEmail, password: userPw, status: 'approved' });
  const admin = jar();
  await loginAs(admin, adminEmail, adminPw);
  await reauthFor(admin, adminEmail, adminPw, '/admin/password-resets');
  let page = await (await get('/admin/password-resets', admin)).text();
  const csrf = /name="_csrf" value="([^"]+)"/.exec(page)[1];
  const reason = 'The session signing key was rotated after a vendor breach.';
  let res = await post('/admin/password-resets', { _csrf: csrf, reason, confirmation: 'nope' }, admin);
  assert.equal(res.status, 400, 'the confirmation phrase is required');
  const userBefore = jar();
  await loginAs(userBefore, userEmail, userPw);
  assert.equal((await get('/dashboard', userBefore)).status, 200, 'the account is signed in before the mandate');
  res = await post('/admin/password-resets', { _csrf: csrf, reason, confirmation: 'FORCE PASSWORD RESET' }, admin);
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/login', 'the acting Administrator is signed out too');
  assert.equal((await get('/dashboard', userBefore)).headers.get('location'), '/login', 'every live session was signed out');
  assert.equal((await get('/admin/password-resets', admin)).headers.get('location'), '/login');
  const liveSessions = await db.query(
    "SELECT COUNT(*) AS count FROM sessions WHERE revoked_at IS NULL AND user_id IN (SELECT id FROM users WHERE signup_status = 'approved')",
  );
  assert.equal(Number(liveSessions.rows[0].count), 0, 'no approved account keeps a session');
  const flagged = (await db.query('SELECT password_reset_required_at, password_reset_required_reason FROM users WHERE id = ?', [userId])).rows[0];
  assert.ok(Number(flagged.password_reset_required_at) > 0, 'the account owes a new password');
  assert.equal(flagged.password_reset_required_reason, reason);
  const mandate = (await db.query('SELECT reason, accounts, sessions_revoked FROM password_reset_mandates ORDER BY created_at DESC LIMIT 1')).rows[0];
  assert.equal(mandate.reason, reason);
  assert.ok(Number(mandate.accounts) >= 2, 'every approved account was counted');
  assert.ok(Number(mandate.sessions_revoked) >= 2, 'the sign-out is recorded with the mandate');
  let notice = null;
  for (let attempt = 0; attempt < 50 && !notice; attempt += 1) {
    notice = outbox.find((m) => m.to === userEmail && /set a new password/i.test(m.subject));
    if (!notice) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(notice, 'the account was emailed about the required reset');
  assert.match(notice.text, new RegExp(reason.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'the notice carries the reason');
  const user = jar();
  await loginAs(user, userEmail, userPw);
  res = await get('/dashboard', user);
  assert.equal(res.headers.get('location'), '/account/password-reset-required', 'the site stays closed until the reset');
  page = await (await get('/account/password-reset-required', user)).text();
  assert.match(page, /session signing key was rotated/);
  const userCsrf = /name="_csrf" value="([^"]+)"/.exec(page)[1];
  res = await post('/account/password-reset-required', {
    _csrf: userCsrf, current_password: 'Wrong-current-Passphrase1!', password: newPw, confirm_password: newPw,
  }, user);
  assert.equal(res.status, 400);
  assert.match(await res.text(), /current password is incorrect/i);
  res = await post('/account/password-reset-required', {
    _csrf: userCsrf, current_password: userPw, password: 'nosymbolsorcaps1', confirm_password: 'nosymbolsorcaps1',
  }, user);
  assert.equal(res.status, 400);
  assert.match(await res.text(), /uppercase letter/i);
  res = await post('/account/password-reset-required', {
    _csrf: userCsrf, current_password: userPw, password: newPw, confirm_password: newPw,
  }, user);
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/settings');
  const cleared = (await db.query('SELECT password_reset_required_at FROM users WHERE id = ?', [userId])).rows[0];
  assert.equal(cleared.password_reset_required_at, null);
  assert.equal((await get('/dashboard', user)).status, 200, 'the account is free again');
  const again = jar();
  await loginAs(again, userEmail, newPw);
  assert.equal((await get('/dashboard', again)).status, 200);
});
