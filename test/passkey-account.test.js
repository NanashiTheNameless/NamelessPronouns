import {
  skip, startApp, stopApp, insertUser, jar, get, post, postJson, loginAs, freshen, csrfFrom, uniqueSuffix,
} from './helpers/app-harness.js';
import * as harness from './helpers/app-harness.js';
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createSoftAuthenticator } from './helpers/soft-authenticator.js';
const ORIGIN = 'https://test.example.com';
const RP_ID = 'test.example.com';
let db;
before(async () => {
  if (skip) return;
  await insertUser({ email: `pk-seed-${uniqueSuffix()}@example.com`, password: `pk-seed-Passphrase1!-${uniqueSuffix()}` });
  await startApp();
  db = harness.db;
});
after(async () => {
  if (skip) return;
  await stopApp();
});
beforeEach(() => {
  if (!skip) harness.ratelimit._reset();
});
const softAuth = () => createSoftAuthenticator({ origin: ORIGIN, rpID: RP_ID });
async function signedIn(label, { fresh = true } = {}) {
  const email = `${label}-${uniqueSuffix()}@example.com`;
  const password = `${label}-Passphrase1!-${uniqueSuffix()}`;
  const id = await insertUser({ email, password });
  const cookies = jar();
  await loginAs(cookies, email, password);
  if (fresh) await freshen(cookies, email, password, '/account/security');
  return { id, email, password, cookies };
}
async function csrf(cookies) {
  const token = csrfFrom(await (await get('/settings', cookies)).text());
  assert.ok(token, 'csrf token available');
  return token;
}
async function makeStale(userId) {
  await db.query('UPDATE sessions SET reauth_at = NULL WHERE user_id = ?', [userId]);
}
async function registrationOptions(user, token) {
  const res = await postJson(user.cookies, '/account/security/passkeys/options', {}, { csrf: token });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok(body.publicKey?.challenge);
  return body.publicKey;
}
async function registerPasskey(user, auth, name = 'Laptop') {
  const token = await csrf(user.cookies);
  const options = await registrationOptions(user, token);
  const attestation = auth.register(options);
  return post('/account/security/passkeys', {
    _csrf: token, name, passkey_attestation: JSON.stringify(attestation),
  }, user.cookies);
}
async function credentials(userId) {
  return (await db.query('SELECT id, name FROM webauthn_credentials WHERE user_id = ? ORDER BY created_at, id', [userId])).rows;
}
async function unusedCodes(userId) {
  return Number((await db.query('SELECT COUNT(*) AS c FROM recovery_codes WHERE user_id = ? AND used_at IS NULL', [userId])).rows[0].c);
}
async function auditCount(userId, type) {
  return Number((await db.query('SELECT COUNT(*) AS c FROM audit_events WHERE subject_user_id = ? AND event_type = ?', [userId, type])).rows[0].c);
}
async function passwordLoginDisabled(userId) {
  return Number((await db.query('SELECT password_login_disabled FROM users WHERE id = ?', [userId])).rows[0].password_login_disabled);
}
function codesFrom(html) {
  return [...html.matchAll(/<code>([0-9a-f]{4}-[0-9a-f]{4})<\/code>/g)].map((m) => m[1]);
}
test('passkey registration requires fresh authentication', { skip }, async () => {
  const user = await signedIn('pk-stale', { fresh: false });
  const token = await csrf(user.cookies);
  let res = await postJson(user.cookies, '/account/security/passkeys/options', {}, { csrf: token });
  assert.equal(res.status, 401);
  assert.deepEqual(await res.json(), { error: 'reauth_required', redirect: '/account/reauth?next=%2Faccount%2Fsecurity' });
  res = await post('/account/security/passkeys', { _csrf: token, name: 'x', passkey_attestation: '{}' }, user.cookies);
  assert.equal(res.status, 302);
  assert.match(res.headers.get('location'), /^\/account\/reauth\?next=%2Faccount%2Fsecurity/);
  assert.equal((await credentials(user.id)).length, 0);
});
test('passkey endpoints reject requests without the CSRF token', { skip }, async () => {
  const user = await signedIn('pk-csrf');
  const token = await csrf(user.cookies);
  let res = await postJson(user.cookies, '/account/security/passkeys/options', {});
  assert.equal(res.status, 403);
  res = await postJson(user.cookies, '/account/security/passkeys/options', {}, { csrf: 'wrong-token' });
  assert.equal(res.status, 403);
  res = await postJson(user.cookies, '/account/reauth/passkey/options', {});
  assert.equal(res.status, 403);
  const auth = softAuth();
  const options = await registrationOptions(user, token);
  const attestation = auth.register(options);
  res = await post('/account/security/passkeys', { name: 'No token', passkey_attestation: JSON.stringify(attestation) }, user.cookies);
  assert.equal(res.status, 403);
  for (const path of ['/account/security/passkey-only', '/account/security/passkeys/x/rename', '/account/security/passkeys/x/delete']) {
    res = await post(path, { action: 'disable', name: 'x' }, user.cookies);
    assert.equal(res.status, 403, path);
  }
  assert.equal((await credentials(user.id)).length, 0);
});
test('users register, list, rename and delete multiple passkeys', { skip }, async () => {
  const user = await signedIn('pk-manage');
  assert.equal(await unusedCodes(user.id), 0);
  let res = await registerPasskey(user, softAuth(), 'Phone');
  assert.equal(res.status, 200);
  const page = await res.text();
  const issued = codesFrom(page);
  assert.equal(issued.length, 10, 'first passkey issues recovery codes to an email-2FA user');
  assert.equal(await unusedCodes(user.id), 10);
  res = await registerPasskey(user, softAuth(), 'Laptop');
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/account/security');
  assert.equal(await unusedCodes(user.id), 10, 'later passkeys do not replace codes');
  let creds = await credentials(user.id);
  assert.deepEqual(creds.map((c) => c.name), ['Phone', 'Laptop']);
  assert.equal(await auditCount(user.id, 'passkey.registered'), 2);
  const detail = (await db.query("SELECT detail, target FROM audit_events WHERE subject_user_id = ? AND event_type = 'passkey.registered'", [user.id])).rows;
  const stored = (await db.query('SELECT credential_id, public_key FROM webauthn_credentials WHERE user_id = ?', [user.id])).rows;
  for (const row of detail) {
    for (const cred of stored) {
      assert.ok(!String(row.detail).includes(cred.credential_id));
      assert.ok(!String(row.detail).includes(cred.public_key));
      assert.notEqual(row.target, cred.credential_id);
    }
  }
  res = await get('/account/security', user.cookies);
  assert.equal(res.status, 200);
  const token = await csrf(user.cookies);
  res = await post(`/account/security/passkeys/${creds[0].id}/rename`, { _csrf: token, name: '  Work phone  ' }, user.cookies);
  assert.equal(res.status, 302);
  res = await post(`/account/security/passkeys/${creds[1].id}/rename`, { _csrf: token, name: '   ' }, user.cookies);
  assert.equal(res.status, 400);
  res = await post(`/account/security/passkeys/${creds[1].id}/rename`, { _csrf: token, name: 'x'.repeat(65) }, user.cookies);
  assert.equal(res.status, 400);
  res = await post('/account/security/passkeys/not-a-real-id/rename', { _csrf: token, name: 'Ghost' }, user.cookies);
  assert.equal(res.status, 404);
  creds = await credentials(user.id);
  assert.deepEqual(creds.map((c) => c.name), ['Work phone', 'Laptop']);
  assert.equal(await auditCount(user.id, 'passkey.renamed'), 1);
  res = await post(`/account/security/passkeys/${creds[1].id}/delete`, { _csrf: token }, user.cookies);
  assert.equal(res.status, 302);
  res = await post(`/account/security/passkeys/${creds[1].id}/delete`, { _csrf: token }, user.cookies);
  assert.equal(res.status, 404);
  const other = await signedIn('pk-other');
  const otherToken = await csrf(other.cookies);
  res = await post(`/account/security/passkeys/${creds[0].id}/delete`, { _csrf: otherToken }, other.cookies);
  assert.equal(res.status, 404, 'another user cannot delete the passkey');
  res = await post(`/account/security/passkeys/${creds[0].id}/rename`, { _csrf: otherToken, name: 'Stolen' }, other.cookies);
  assert.equal(res.status, 404, 'another user cannot rename the passkey');
  assert.deepEqual((await credentials(user.id)).map((c) => c.name), ['Work phone']);
  assert.equal(await auditCount(user.id, 'passkey.deleted'), 1);
});
test('a failed or replayed registration is rejected and renders the security page', { skip }, async () => {
  const user = await signedIn('pk-fail');
  const token = await csrf(user.cookies);
  let res = await post('/account/security/passkeys', { _csrf: token, name: 'Bad', passkey_attestation: 'not json' }, user.cookies);
  assert.equal(res.status, 400);
  assert.match(await res.text(), /That passkey could not be added/);
  const auth = softAuth();
  const options = await registrationOptions(user, token);
  const attestation = auth.register(options);
  const waCookie = user.cookies.get('np_wa');
  res = await post('/account/security/passkeys', { _csrf: token, name: 'Good', passkey_attestation: JSON.stringify(attestation) }, user.cookies);
  assert.equal(res.status, 200);
  user.cookies.set('np_wa', waCookie);
  res = await post('/account/security/passkeys', { _csrf: token, name: 'Replay', passkey_attestation: JSON.stringify(attestation) }, user.cookies);
  assert.equal(res.status, 400);
  assert.equal((await credentials(user.id)).length, 1);
});
test('a passkey re-authenticates the session without a password', { skip }, async () => {
  const user = await signedIn('pk-reauth');
  const auth = softAuth();
  assert.equal((await registerPasskey(user, auth)).status, 200);
  await makeStale(user.id);
  let res = await get('/account/security', user.cookies);
  assert.equal(res.status, 302);
  const token = await csrf(user.cookies);
  res = await postJson(user.cookies, '/account/reauth/passkey/options', {}, { csrf: token });
  assert.equal(res.status, 200);
  const { publicKey } = await res.json();
  assert.equal(publicKey.userVerification, 'required');
  assert.equal(publicKey.allowCredentials.length, 1);
  const assertion = auth.assert(publicKey);
  res = await post('/account/reauth', { _csrf: token, next: '/account/security', passkey_assertion: JSON.stringify(assertion) }, user.cookies);
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/account/security');
  res = await get('/account/security', user.cookies);
  assert.equal(res.status, 200);
  assert.equal(await auditCount(user.id, 'reauth.success_passkey'), 1);
  await makeStale(user.id);
  res = await post('/account/reauth', { _csrf: token, next: '/account/security', passkey_assertion: JSON.stringify(assertion) }, user.cookies);
  assert.equal(res.status, 401, 'an assertion cannot be replayed');
  res = await post('/account/reauth', { _csrf: token, next: '/account/security', passkey_assertion: '{"broken"' }, user.cookies);
  assert.equal(res.status, 401);
  assert.equal((await get('/account/security', user.cookies)).status, 302);
});
test('reauth passkey options need a passkey', { skip }, async () => {
  const user = await signedIn('pk-reauth-none', { fresh: false });
  const token = await csrf(user.cookies);
  const res = await postJson(user.cookies, '/account/reauth/passkey/options', {}, { csrf: token });
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: 'no_credentials' });
});
test('a reauth challenge from another session cannot be used', { skip }, async () => {
  const user = await signedIn('pk-cross');
  const auth = softAuth();
  assert.equal((await registerPasskey(user, auth)).status, 200);
  const second = jar();
  await loginAs(second, user.email, user.password);
  await makeStale(user.id);
  const token = await csrf(user.cookies);
  const secondToken = await csrf(second);
  const res = await postJson(user.cookies, '/account/reauth/passkey/options', {}, { csrf: token });
  const { publicKey } = await res.json();
  const assertion = auth.assert(publicKey);
  second.set('np_wa', user.cookies.get('np_wa'));
  let attempt = await post('/account/reauth', { _csrf: secondToken, next: '/account/security', passkey_assertion: JSON.stringify(assertion) }, second);
  assert.equal(attempt.status, 401);
  assert.equal((await get('/account/security', second)).status, 302);
  attempt = await post('/account/reauth', { _csrf: token, next: '/account/security', passkey_assertion: JSON.stringify(assertion) }, user.cookies);
  assert.equal(attempt.status, 302, 'the owning session can still use its challenge');
});
test('recovery codes confirm a sensitive change for an email-2FA passkey user', { skip }, async () => {
  const user = await signedIn('pk-reauth-code');
  const page = await (await registerPasskey(user, softAuth())).text();
  const [code] = codesFrom(page);
  await makeStale(user.id);
  const reauthPage = await (await get('/account/reauth?next=/account/security', user.cookies)).text();
  const token = csrfFrom(reauthPage);
  let res = await post('/account/reauth', { _csrf: token, next: '/account/security', password: user.password, code: code.toUpperCase() }, user.cookies);
  assert.equal(res.status, 302);
  assert.equal(await auditCount(user.id, 'reauth.recovery_code_used'), 1);
  assert.equal(await unusedCodes(user.id), 9);
  await makeStale(user.id);
  res = await post('/account/reauth', { _csrf: token, next: '/account/security', password: user.password, code }, user.cookies);
  assert.equal(res.status, 401, 'a used recovery code is rejected');
});
test('passkey-only mode enforces its requirements and the last passkey', { skip }, async () => {
  const user = await signedIn('pk-only');
  let token = await csrf(user.cookies);
  let res = await post('/account/security/passkey-only', { _csrf: token, action: 'enable', confirm: 'USE PASSKEYS ONLY' }, user.cookies);
  assert.equal(res.status, 400, 'no passkey');
  assert.equal(await passwordLoginDisabled(user.id), 0);
  assert.equal((await registerPasskey(user, softAuth())).status, 200);
  token = await csrf(user.cookies);
  res = await post('/account/security/passkey-only', { _csrf: token, action: 'enable', confirm: 'use passkeys only' }, user.cookies);
  assert.equal(res.status, 400, 'wrong phrase');
  res = await post('/account/security/passkey-only', { _csrf: token, action: 'enable' }, user.cookies);
  assert.equal(res.status, 400, 'missing phrase');
  await db.query('UPDATE recovery_codes SET used_at = ? WHERE user_id = ?', [Date.now(), user.id]);
  res = await post('/account/security/passkey-only', { _csrf: token, action: 'enable', confirm: 'USE PASSKEYS ONLY' }, user.cookies);
  assert.equal(res.status, 400, 'no unused recovery codes');
  assert.equal(await passwordLoginDisabled(user.id), 0);
  await db.query('UPDATE recovery_codes SET used_at = NULL WHERE user_id = ?', [user.id]);
  await makeStale(user.id);
  res = await post('/account/security/passkey-only', { _csrf: token, action: 'enable', confirm: 'USE PASSKEYS ONLY' }, user.cookies);
  assert.equal(res.status, 302);
  assert.match(res.headers.get('location'), /^\/account\/reauth/);
  assert.equal(await passwordLoginDisabled(user.id), 0, 'stale sessions cannot enable');
  await freshen(user.cookies, user.email, user.password, '/account/security');
  harness.outbox.length = 0;
  res = await post('/account/security/passkey-only', { _csrf: token, action: 'enable', confirm: 'USE PASSKEYS ONLY' }, user.cookies);
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/account/security');
  assert.equal(await passwordLoginDisabled(user.id), 1);
  assert.equal(await auditCount(user.id, 'passkey.password_login_disabled'), 1);
  assert.ok(harness.outbox.some((m) => m.to === user.email), 'security notice sent');
  assert.equal((await get('/account/security', user.cookies)).status, 200);
  const [cred] = await credentials(user.id);
  res = await post(`/account/security/passkeys/${cred.id}/delete`, { _csrf: token }, user.cookies);
  assert.equal(res.status, 400);
  assert.match(await res.text(), /Turn off passkey-only sign-in before removing your last passkey/);
  assert.equal((await credentials(user.id)).length, 1);
  res = await post('/account/security/passkey-only', { _csrf: token, action: 'disable' }, user.cookies);
  assert.equal(res.status, 302);
  assert.equal(await passwordLoginDisabled(user.id), 0);
  assert.equal(await auditCount(user.id, 'passkey.password_login_enabled'), 1);
  res = await post(`/account/security/passkeys/${cred.id}/delete`, { _csrf: token }, user.cookies);
  assert.equal(res.status, 302);
  assert.equal((await credentials(user.id)).length, 0);
});
test('passkey-only and last-passkey deletion cannot race past the invariant', { skip }, async () => {
  const user = await signedIn('pk-race');
  assert.equal((await registerPasskey(user, softAuth())).status, 200);
  const token = await csrf(user.cookies);
  const [cred] = await credentials(user.id);
  const [enable, remove] = await Promise.all([
    post('/account/security/passkey-only', { _csrf: token, action: 'enable', confirm: 'USE PASSKEYS ONLY' }, user.cookies),
    post(`/account/security/passkeys/${cred.id}/delete`, { _csrf: token }, user.cookies),
  ]);
  assert.ok([302, 400].includes(enable.status));
  assert.ok([302, 400].includes(remove.status));
  const disabled = await passwordLoginDisabled(user.id);
  const count = (await credentials(user.id)).length;
  assert.ok(disabled === 0 || count >= 1, 'passkey-only always keeps a passkey');
});
test('recovery codes can be regenerated by passkey users', { skip }, async () => {
  const user = await signedIn('pk-regen');
  let token = await csrf(user.cookies);
  let res = await post('/account/security/recovery-codes/regenerate', { _csrf: token, confirmation: 'REPLACE RECOVERY CODES' }, user.cookies);
  assert.equal(res.status, 400, 'email users without passkeys cannot regenerate');
  const first = codesFrom(await (await registerPasskey(user, softAuth())).text());
  token = await csrf(user.cookies);
  res = await post('/account/security/recovery-codes/regenerate', { _csrf: token, confirmation: 'REPLACE RECOVERY CODES' }, user.cookies);
  assert.equal(res.status, 200);
  const second = codesFrom(await res.text());
  assert.equal(second.length, 10);
  assert.notDeepEqual(second, first);
  assert.equal(await unusedCodes(user.id), 10);
});
test('disabling TOTP keeps recovery codes for passkey users', { skip }, async () => {
  const user = await signedIn('pk-totp');
  assert.equal((await registerPasskey(user, softAuth())).status, 200);
  await db.query("UPDATE users SET twofa_method = 'totp', totp_confirmed_at = ? WHERE id = ?", [Date.now(), user.id]);
  const token = await csrf(user.cookies);
  const res = await post('/account/security/totp/disable', { _csrf: token, confirmation: 'USE EMAIL CODES' }, user.cookies);
  assert.equal(res.status, 302);
  assert.equal((await db.query('SELECT twofa_method FROM users WHERE id = ?', [user.id])).rows[0].twofa_method, 'email');
  assert.equal(await unusedCodes(user.id), 10);
  assert.equal((await credentials(user.id)).length, 1);
});
test('the TOTP confirm step renders the security page', { skip }, async () => {
  const user = await signedIn('pk-totp-step');
  const token = await csrf(user.cookies);
  let res = await post('/account/security/totp/start', { _csrf: token }, user.cookies);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /TOTP setup QR code/);
  res = await post('/account/security/totp/confirm', { _csrf: token, code: '000000' }, user.cookies);
  assert.equal(res.status, 401);
});
test('passkey endpoints are rate limited', { skip }, async () => {
  const user = await signedIn('pk-rate');
  const token = await csrf(user.cookies);
  let res;
  for (let i = 0; i < 30; i += 1) {
    res = await postJson(user.cookies, '/account/security/passkeys/options', {}, { csrf: token });
    assert.equal(res.status, 200);
  }
  res = await postJson(user.cookies, '/account/security/passkeys/options', {}, { csrf: token });
  assert.equal(res.status, 429);
  assert.deepEqual(await res.json(), { error: 'rate_limited' });
  res = await postJson(user.cookies, '/account/reauth/passkey/options', {}, { csrf: token });
  assert.equal(res.status, 429);
  for (let i = 0; i < 20; i += 1) {
    res = await post('/account/security/passkeys/missing/rename', { _csrf: token, name: '' }, user.cookies);
    assert.equal(res.status, 400);
  }
  for (const [path, body] of [
    ['/account/security/passkeys/missing/rename', { name: 'x' }],
    ['/account/security/passkeys/missing/delete', {}],
    ['/account/security/passkey-only', { action: 'disable' }],
    ['/account/security/passkeys', { name: 'x', passkey_attestation: '{}' }],
  ]) {
    res = await post(path, { _csrf: token, ...body }, user.cookies);
    assert.equal(res.status, 429, path);
  }
});
test('staff without passkeys are not gated while REQUIRE_PASSKEY_FOR_STAFF is off', { skip }, async () => {
  const config = (await import('../src/config.js')).default;
  assert.equal(config.REQUIRE_PASSKEY_FOR_STAFF, false);
  const email = `pk-staff-off-${uniqueSuffix()}@example.com`;
  const password = `pk-staff-off-Passphrase1!-${uniqueSuffix()}`;
  await insertUser({ email, password, role: 'administrator' });
  const cookies = jar();
  await loginAs(cookies, email, password);
  assert.equal((await get('/admin', cookies)).status, 200);
  assert.equal((await get('/dashboard', cookies)).status, 200);
});
test('enabling passkey-only signs out other sessions and reauth then needs a passkey', { skip }, async () => {
  const user = await signedIn('pk-only-sessions');
  const auth = softAuth();
  assert.equal((await registerPasskey(user, auth)).status, 200);
  const other = jar();
  await loginAs(other, user.email, user.password);
  assert.equal((await get('/settings', other)).status, 200);
  const token = await csrf(user.cookies);
  let res = await post('/account/security/passkey-only', { _csrf: token, action: 'enable', confirm: 'USE PASSKEYS ONLY' }, user.cookies);
  assert.equal(res.status, 302);
  assert.equal(await passwordLoginDisabled(user.id), 1);
  res = await get('/settings', other);
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/login');
  assert.equal((await get('/settings', user.cookies)).status, 200, 'the current session survives');
  await makeStale(user.id);
  res = await post('/account/reauth', { _csrf: token, next: '/account/security', password: user.password, code: '000000' }, user.cookies);
  assert.equal(res.status, 401);
  assert.match(await res.text(), /passkey-only sign-in/);
  assert.equal((await get('/account/security', user.cookies)).status, 302);
  res = await postJson(user.cookies, '/account/reauth/passkey/options', {}, { csrf: token });
  const { publicKey } = await res.json();
  res = await post('/account/reauth', { _csrf: token, next: '/account/security', passkey_assertion: JSON.stringify(auth.assert(publicKey)) }, user.cookies);
  assert.equal(res.status, 302);
  assert.equal((await get('/account/security', user.cookies)).status, 200);
});
test('removing the last passkey of an email-2FA user also removes the recovery codes it issued', { skip }, async () => {
  const user = await signedIn('pk-orphan-codes');
  assert.equal((await registerPasskey(user, softAuth(), 'One')).status, 200);
  assert.equal((await registerPasskey(user, softAuth(), 'Two')).status, 302);
  assert.equal(await unusedCodes(user.id), 10);
  const token = await csrf(user.cookies);
  const [first, second] = await credentials(user.id);
  assert.equal((await post(`/account/security/passkeys/${first.id}/delete`, { _csrf: token }, user.cookies)).status, 302);
  assert.equal(await unusedCodes(user.id), 10, 'codes stay while a passkey remains');
  assert.equal((await post(`/account/security/passkeys/${second.id}/delete`, { _csrf: token }, user.cookies)).status, 302);
  assert.equal(await unusedCodes(user.id), 0, 'codes no longer hidden and still usable');
});
