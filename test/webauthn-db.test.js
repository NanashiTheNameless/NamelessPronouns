import { skip, startApp, stopApp, insertUser, jar, get, postJson, loginAs, csrfFrom, uniqueSuffix } from './helpers/app-harness.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createSoftAuthenticator } from './helpers/soft-authenticator.js';
const ORIGIN = 'https://test.example.com';
const RP_ID = 'test.example.com';
let db, wa, signJson, newId;
before(async () => {
  if (skip) return;
  await startApp();
  db = (await import('../src/db/index.js')).default;
  wa = await import('../src/auth/webauthn.js');
  ({ signJson } = await import('../src/util/cookies.js'));
  ({ newId } = await import('../src/util/ids.js'));
});
after(async () => {
  if (skip) return;
  await stopApp();
});
function browser(headers = {}) {
  const cookies = {};
  return {
    cookies,
    req: { cookies, headers: { host: 'test.example.com', ...headers } },
    res: {
      cookie(name, value) {
        cookies[name] = value;
      },
      clearCookie(name) {
        delete cookies[name];
      },
    },
  };
}
async function newUser(label = 'wa') {
  const email = `${label}-${uniqueSuffix()}@example.com`;
  const id = await insertUser({ email, password: `${label}-Passphrase1!-${uniqueSuffix()}` });
  return { id, email };
}
async function newSession(userId) {
  const id = newId();
  const now = Date.now();
  await db.query(
    'INSERT INTO sessions (id, user_id, csrf_token, created_at, last_seen_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
    [id, userId, 'csrf', now, now, now + 3600000],
  );
  return id;
}
async function addRecoveryCode(userId, { used = false } = {}) {
  await db.query(
    'INSERT INTO recovery_codes (id, user_id, code_hash, used_at, created_at) VALUES (?, ?, ?, ?, ?)',
    [newId(), userId, `hash-${newId()}`, used ? Date.now() : null, Date.now()],
  );
}
async function register(auth, user, { sessionId, name = 'My key', overrides, b = browser() } = {}) {
  const sid = sessionId ?? await newSession(user.id);
  const options = await wa.registrationOptions(b.res, { user, sessionId: sid });
  assert.deepEqual(options.pubKeyCredParams.map((param) => param.alg), [-7, -257], 'only broadly supported algorithms are offered');
  const response = auth.register(options, overrides);
  const result = await wa.verifyRegistration(b.req, b.res, { user, sessionId: sid, response, name });
  return { options, response, result, sessionId: sid };
}
async function authenticate(auth, { purpose, userId = null, sessionId = null, verifyUserId, verifySessionId, assertOverrides, b = browser(), verifyBrowser }) {
  const options = await wa.authenticationOptions(b.res, { purpose, userId, sessionId });
  const response = auth.assert(options, assertOverrides);
  const vb = verifyBrowser || b;
  return wa.verifyAuthentication(vb.req, vb.res, {
    purpose,
    response,
    userId: verifyUserId === undefined ? userId : verifyUserId,
    sessionId: verifySessionId === undefined ? sessionId : verifySessionId,
  });
}
async function rejectsWith(promise, code) {
  await assert.rejects(promise, (err) => {
    assert.ok(err instanceof wa.WebAuthnError, `expected WebAuthnError, got ${err}`);
    assert.equal(err.code, code);
    return true;
  });
}
const softAuth = (opts = {}) => createSoftAuthenticator({ origin: ORIGIN, rpID: RP_ID, ...opts });
test('registration options follow the passkey policy and use the opaque handle', { skip }, async () => {
  const user = await newUser();
  const sessionId = await newSession(user.id);
  const b = browser({ host: 'evil.example', origin: 'https://evil.example', 'x-forwarded-host': 'evil.example' });
  const options = await wa.registrationOptions(b.res, { user, sessionId });
  assert.equal(options.rp.id, RP_ID, 'the request Host is ignored');
  assert.equal(options.authenticatorSelection.residentKey, 'required');
  assert.equal(options.authenticatorSelection.requireResidentKey, true);
  assert.equal(options.authenticatorSelection.userVerification, 'required');
  assert.equal(options.authenticatorSelection.authenticatorAttachment, undefined);
  assert.equal(options.attestation, 'none');
  assert.deepEqual(options.excludeCredentials, []);
  const { rows } = await db.query('SELECT webauthn_user_handle FROM users WHERE id = ?', [user.id]);
  const handle = rows[0].webauthn_user_handle;
  assert.ok(handle && Buffer.from(handle, 'base64url').length === 32);
  assert.equal(options.user.id, handle);
  assert.notEqual(options.user.id, user.id);
  assert.notEqual(options.user.id, user.email);
  assert.equal(options.user.name, user.email);
  assert.equal(options.user.displayName, user.email);
  assert.ok(b.cookies[wa.CHALLENGE_COOKIE], 'the challenge cookie is set');
  const evil = softAuth({ origin: 'https://evil.example', rpID: 'evil.example' });
  await rejectsWith(wa.verifyRegistration(b.req, b.res, { user, sessionId, response: evil.register(options, { rpID: 'evil.example' }), name: 'x' }), 'verification_failed');
  assert.equal(await wa.ensureUserHandle(user.id), handle, 'the handle is generated once');
  assert.equal(await wa.ensureUserHandle(user.id), handle);
  const auth = softAuth({ transports: ['usb', 'nfc', 'bogus'] });
  const first = await register(auth, user, { sessionId });
  const again = await wa.registrationOptions(browser().res, { user, sessionId });
  assert.equal(again.user.id, handle);
  assert.deepEqual(again.excludeCredentials, [{ id: first.response.id, transports: ['usb', 'nfc'], type: 'public-key' }]);
});
test('register then sign in round-trips with the soft authenticator', { skip }, async () => {
  const user = await newUser();
  const auth = softAuth({ backupEligible: true, backupState: true });
  const { result, response } = await register(auth, user, { name: '  Laptop  ' });
  assert.equal(result.name, 'Laptop');
  const stored = (await db.query('SELECT * FROM webauthn_credentials WHERE id = ?', [result.id])).rows[0];
  assert.equal(stored.user_id, user.id);
  assert.equal(stored.credential_id, response.id);
  assert.equal(Number(stored.backed_up), 1);
  assert.equal(stored.device_type, 'multiDevice');
  assert.deepEqual(JSON.parse(stored.transports), ['internal', 'hybrid']);
  assert.equal(await wa.countCredentials(user.id), 1);
  const b = browser();
  const options = await wa.authenticationOptions(b.res, { purpose: 'login' });
  assert.deepEqual(options.allowCredentials, []);
  assert.equal(options.userVerification, 'required');
  assert.equal(options.rpId, RP_ID);
  const assertion = auth.assert(options);
  const out = await wa.verifyAuthentication(b.req, b.res, { purpose: 'login', response: assertion });
  assert.deepEqual(out, { userId: user.id, credentialRowId: result.id, counterAnomaly: false });
  assert.equal(b.cookies[wa.CHALLENGE_COOKIE], undefined, 'the cookie is cleared');
  const used = (await db.query('SELECT sign_count, last_used_at FROM webauthn_credentials WHERE id = ?', [result.id])).rows[0];
  assert.equal(Number(used.sign_count), 1);
  assert.ok(Number(used.last_used_at) > 0);
  const list = await wa.listCredentials(user.id);
  assert.equal(list.length, 1);
  assert.deepEqual(Object.keys(list[0]).sort(), ['backedUp', 'createdAt', 'deviceType', 'id', 'lastUsedAt', 'name']);
  assert.deepEqual(list[0], { id: result.id, name: 'Laptop', createdAt: Number(stored.created_at), lastUsedAt: Number(used.last_used_at), backedUp: true, deviceType: 'multiDevice' });
  const serialized = JSON.stringify(list);
  assert.ok(!serialized.includes(stored.credential_id));
  assert.ok(!serialized.includes(stored.public_key));
  for (const purpose of ['second_factor', 'reset']) {
    const r = await authenticate(auth, { purpose, userId: user.id });
    assert.equal(r.userId, user.id);
  }
  const sessionId = await newSession(user.id);
  const r = await authenticate(auth, { purpose: 'reauth', userId: user.id, sessionId });
  assert.equal(r.userId, user.id);
});
test('authentication options are scoped to the user outside of login', { skip }, async () => {
  const user = await newUser();
  const empty = await newUser();
  const auth = softAuth();
  const { response } = await register(auth, user);
  const options = await wa.authenticationOptions(browser().res, { purpose: 'second_factor', userId: user.id });
  assert.deepEqual(options.allowCredentials.map((c) => c.id), [response.id]);
  await rejectsWith(wa.authenticationOptions(browser().res, { purpose: 'reset', userId: empty.id }), 'no_credentials');
  await assert.rejects(wa.authenticationOptions(browser().res, { purpose: 'reauth', userId: user.id }));
  await assert.rejects(wa.authenticationOptions(browser().res, { purpose: 'second_factor' }));
  await assert.rejects(wa.authenticationOptions(browser().res, { purpose: 'register', userId: user.id }));
});
test('challenges are single use, expire, and are bound to purpose, browser, user and session', { skip }, async () => {
  const user = await newUser();
  const other = await newUser();
  const auth = softAuth();
  await register(auth, user);
  await register(auth, other);
  let b = browser();
  let options = await wa.authenticationOptions(b.res, { purpose: 'second_factor', userId: user.id });
  const cookie = b.cookies[wa.CHALLENGE_COOKIE];
  let response = auth.assert(options);
  await wa.verifyAuthentication(b.req, b.res, { purpose: 'second_factor', response, userId: user.id });
  b.cookies[wa.CHALLENGE_COOKIE] = cookie;
  await rejectsWith(wa.verifyAuthentication(b.req, b.res, { purpose: 'second_factor', response, userId: user.id }), 'challenge_invalid');
  b = browser();
  options = await wa.authenticationOptions(b.res, { purpose: 'second_factor', userId: user.id, now: Date.now() - wa.CHALLENGE_TTL_MS - 1000 });
  await rejectsWith(wa.verifyAuthentication(b.req, b.res, { purpose: 'second_factor', response: auth.assert(options), userId: user.id }), 'challenge_invalid');
  b = browser();
  options = await wa.authenticationOptions(b.res, { purpose: 'reset', userId: user.id });
  await rejectsWith(wa.verifyAuthentication(b.req, b.res, { purpose: 'second_factor', response: auth.assert(options), userId: user.id }), 'challenge_invalid');
  b = browser();
  options = await wa.authenticationOptions(b.res, { purpose: 'reset', userId: user.id });
  const { unsignJson } = await import('../src/util/cookies.js');
  const { cid } = unsignJson(process.env.COOKIE_SECRET, b.cookies[wa.CHALLENGE_COOKIE]);
  b.cookies[wa.CHALLENGE_COOKIE] = signJson(process.env.COOKIE_SECRET, { cid, p: 'second_factor' });
  await rejectsWith(wa.verifyAuthentication(b.req, b.res, { purpose: 'second_factor', response: auth.assert(options), userId: user.id }), 'challenge_invalid');
  b = browser();
  options = await wa.authenticationOptions(b.res, { purpose: 'second_factor', userId: user.id });
  delete b.cookies[wa.CHALLENGE_COOKIE];
  await rejectsWith(wa.verifyAuthentication(b.req, b.res, { purpose: 'second_factor', response: auth.assert(options), userId: user.id }), 'challenge_invalid');
  b = browser();
  options = await wa.authenticationOptions(b.res, { purpose: 'second_factor', userId: user.id });
  b.cookies[wa.CHALLENGE_COOKIE] = `${b.cookies[wa.CHALLENGE_COOKIE]}x`;
  await rejectsWith(wa.verifyAuthentication(b.req, b.res, { purpose: 'second_factor', response: auth.assert(options), userId: user.id }), 'challenge_invalid');
  const victim = browser();
  options = await wa.authenticationOptions(victim.res, { purpose: 'second_factor', userId: user.id });
  const attacker = browser();
  await wa.authenticationOptions(attacker.res, { purpose: 'second_factor', userId: other.id });
  await rejectsWith(wa.verifyAuthentication(attacker.req, attacker.res, { purpose: 'second_factor', response: auth.assert(options), userId: user.id }), 'challenge_invalid');
  b = browser();
  options = await wa.authenticationOptions(b.res, { purpose: 'second_factor', userId: user.id });
  await rejectsWith(wa.verifyAuthentication(b.req, b.res, { purpose: 'second_factor', response: auth.assert(options), userId: other.id }), 'challenge_invalid');
  const s1 = await newSession(user.id);
  const s2 = await newSession(user.id);
  await rejectsWith(authenticate(auth, { purpose: 'reauth', userId: user.id, sessionId: s1, verifySessionId: s2 }), 'challenge_invalid');
  b = browser();
  options = await wa.authenticationOptions(b.res, { purpose: 'login' });
  await rejectsWith(wa.verifyAuthentication(b.req, b.res, { purpose: 'login', response: auth.assert(options, { credentialId: [...auth.credentials.keys()][0] }), userId: other.id }), 'unknown_credential');
  b = browser();
  const regOptions = await wa.registrationOptions(b.res, { user, sessionId: s1 });
  await rejectsWith(wa.verifyRegistration(b.req, b.res, { user, sessionId: s2, response: softAuth().register(regOptions), name: 'k' }), 'challenge_invalid');
  b = browser();
  const regOther = await wa.registrationOptions(b.res, { user, sessionId: s1 });
  await rejectsWith(wa.verifyRegistration(b.req, b.res, { user: other, sessionId: s1, response: softAuth().register(regOther), name: 'k' }), 'challenge_invalid');
  const challengeTampered = browser();
  options = await wa.authenticationOptions(challengeTampered.res, { purpose: 'second_factor', userId: user.id });
  const wrongChallenge = Buffer.from('not-the-challenge').toString('base64url');
  await rejectsWith(wa.verifyAuthentication(challengeTampered.req, challengeTampered.res, { purpose: 'second_factor', response: auth.assert(options, { challenge: wrongChallenge }), userId: user.id }), 'verification_failed');
});
test('origin, RP ID and user verification are enforced', { skip }, async () => {
  const user = await newUser();
  const auth = softAuth();
  for (const overrides of [{ origin: 'https://evil.example' }, { rpID: 'evil.example' }, { uv: false }, { origin: 'http://test.example.com' }]) {
    const b = browser();
    const sessionId = await newSession(user.id);
    const options = await wa.registrationOptions(b.res, { user, sessionId });
    await rejectsWith(wa.verifyRegistration(b.req, b.res, { user, sessionId, response: auth.register(options, overrides), name: 'k' }), 'verification_failed');
  }
  assert.equal(await wa.countCredentials(user.id), 0);
  await register(auth, user);
  for (const assertOverrides of [{ origin: 'https://evil.example' }, { rpID: 'evil.example' }, { uv: false }, { up: false }, { type: 'webauthn.create' }]) {
    await rejectsWith(authenticate(auth, { purpose: 'second_factor', userId: user.id, assertOverrides }), 'verification_failed');
  }
});
test('login rejects a mismatched user handle and unknown or foreign credentials', { skip }, async () => {
  const user = await newUser();
  const other = await newUser();
  const auth = softAuth();
  await register(auth, user);
  const { response: otherCred } = await register(auth, other);
  const otherHandle = await wa.ensureUserHandle(other.id);
  await rejectsWith(authenticate(auth, { purpose: 'login', assertOverrides: { userHandle: otherHandle, credentialId: [...auth.credentials.keys()][0] } }), 'verification_failed');
  await rejectsWith(authenticate(auth, { purpose: 'login', assertOverrides: { userHandle: null, credentialId: [...auth.credentials.keys()][0] } }), 'verification_failed');
  const stranger = softAuth();
  stranger.register({ rp: { id: RP_ID }, user: { id: 'aGFuZGxl' }, challenge: 'eA' });
  await rejectsWith(authenticate(stranger, { purpose: 'login' }), 'unknown_credential');
  const b = browser();
  const options = await wa.authenticationOptions(b.res, { purpose: 'second_factor', userId: user.id });
  const foreign = auth.assert(options, { credentialId: otherCred.id });
  await rejectsWith(wa.verifyAuthentication(b.req, b.res, { purpose: 'second_factor', response: foreign, userId: user.id }), 'unknown_credential');
});
test('duplicate credential registration is refused', { skip }, async () => {
  const user = await newUser();
  const other = await newUser();
  const auth = softAuth();
  const { response } = await register(auth, user);
  const b = browser();
  const sessionId = await newSession(other.id);
  const options = await wa.registrationOptions(b.res, { user: other, sessionId });
  await rejectsWith(wa.verifyRegistration(b.req, b.res, { user: other, sessionId, response: auth.register(options, { reuseCredentialId: response.id }), name: 'k' }), 'duplicate_credential');
  assert.equal(await wa.countCredentials(other.id), 0);
});
test('sign counters advance, and a regression is audited but not rejected', { skip }, async () => {
  const user = await newUser();
  const auth = softAuth();
  const { result, response } = await register(auth, user);
  const count = async () => Number((await db.query('SELECT sign_count FROM webauthn_credentials WHERE id = ?', [result.id])).rows[0].sign_count);
  const anomalies = async () => (await db.query("SELECT target, subject_user_id, detail FROM audit_events WHERE event_type = 'passkey.counter_anomaly' AND subject_user_id = ?", [user.id])).rows;
  let r = await authenticate(auth, { purpose: 'second_factor', userId: user.id, assertOverrides: { counter: 5 } });
  assert.equal(r.counterAnomaly, false);
  assert.equal(await count(), 5);
  auth.setCounter(response.id, 2);
  r = await authenticate(auth, { purpose: 'second_factor', userId: user.id });
  assert.equal(r.counterAnomaly, true, 'counter 3 after 5 is an anomaly');
  assert.equal(await count(), 5, 'the stored counter never goes backwards');
  r = await authenticate(auth, { purpose: 'second_factor', userId: user.id, assertOverrides: { counter: 5 } });
  assert.equal(r.counterAnomaly, true, 'an equal counter is an anomaly too');
  r = await authenticate(auth, { purpose: 'second_factor', userId: user.id, assertOverrides: { counter: 0 } });
  assert.equal(r.counterAnomaly, true);
  const rows = await anomalies();
  assert.equal(rows.length, 3);
  assert.equal(rows[0].target, result.id);
  const details = rows.map((row) => JSON.parse(row.detail)).sort((a, b) => a.received - b.received);
  assert.deepEqual(details, [{ stored: 5, received: 0 }, { stored: 5, received: 3 }, { stored: 5, received: 5 }]);
  for (const row of rows) {
    assert.ok(!row.detail.includes(response.id), 'the audit detail never carries the credential id');
  }
  r = await authenticate(auth, { purpose: 'second_factor', userId: user.id, assertOverrides: { counter: 9 } });
  assert.equal(r.counterAnomaly, false);
  assert.equal(await count(), 9);
});
test('passkeys that never count always succeed without anomalies', { skip }, async () => {
  const user = await newUser();
  const auth = softAuth();
  const { result } = await register(auth, user);
  for (let i = 0; i < 3; i++) {
    const r = await authenticate(auth, { purpose: 'second_factor', userId: user.id, assertOverrides: { counter: 0 } });
    assert.equal(r.counterAnomaly, false);
  }
  const r = await authenticate(auth, { purpose: 'login', assertOverrides: { counter: 0 } });
  assert.equal(r.credentialRowId, result.id);
  assert.equal(Number((await db.query('SELECT sign_count FROM webauthn_credentials WHERE id = ?', [result.id])).rows[0].sign_count), 0);
  assert.equal((await db.query("SELECT id FROM audit_events WHERE event_type = 'passkey.counter_anomaly' AND subject_user_id = ?", [user.id])).rows.length, 0);
});
test('renaming trims and bounds names and stays within the owner', { skip }, async () => {
  const user = await newUser();
  const other = await newUser();
  const auth = softAuth();
  const { result } = await register(auth, user);
  assert.equal(await wa.renameCredential(user.id, result.id, '  Phone  '), true);
  assert.equal((await wa.listCredentials(user.id))[0].name, 'Phone');
  assert.equal(await wa.renameCredential(user.id, result.id, '   '), false);
  assert.equal(await wa.renameCredential(user.id, result.id, 'x'.repeat(65)), false);
  assert.equal(await wa.renameCredential(other.id, result.id, 'Stolen'), false);
  assert.equal((await wa.listCredentials(user.id))[0].name, 'Phone');
});
test('deleting the last passkey is refused while passkey-only sign-in is on', { skip }, async () => {
  const user = await newUser();
  const other = await newUser();
  const auth = softAuth();
  const first = await register(auth, user);
  const second = await register(softAuth(), user);
  await addRecoveryCode(user.id);
  assert.equal(await wa.setPasswordLoginDisabled(user.id, true), 'ok');
  assert.equal(await wa.deleteCredential(other.id, first.result.id), 'not_found');
  assert.equal(await wa.deleteCredential(user.id, newId()), 'not_found');
  assert.equal(await wa.deleteCredential(user.id, first.result.id), 'deleted');
  assert.equal(await wa.deleteCredential(user.id, second.result.id), 'last_passkey_only');
  assert.equal(await wa.countCredentials(user.id), 1);
  assert.equal(await wa.setPasswordLoginDisabled(user.id, false), 'ok');
  assert.equal(Number((await db.query('SELECT password_login_disabled FROM users WHERE id = ?', [user.id])).rows[0].password_login_disabled), 0);
  assert.equal(await wa.deleteCredential(user.id, second.result.id), 'deleted');
  assert.equal(await wa.countCredentials(user.id), 0);
  assert.equal(await wa.deleteCredential(user.id, second.result.id), 'not_found');
});
test('passkey-only sign-in needs a passkey and an unused recovery code', { skip }, async () => {
  const disabled = async (id) => Number((await db.query('SELECT password_login_disabled FROM users WHERE id = ?', [id])).rows[0].password_login_disabled);
  const noKey = await newUser();
  await addRecoveryCode(noKey.id);
  assert.equal(await wa.setPasswordLoginDisabled(noKey.id, true), 'requirements_not_met');
  assert.equal(await disabled(noKey.id), 0);
  const user = await newUser();
  const auth = softAuth();
  await register(auth, user);
  assert.equal(await wa.setPasswordLoginDisabled(user.id, true), 'requirements_not_met', 'no recovery codes at all');
  await addRecoveryCode(user.id, { used: true });
  assert.equal(await wa.setPasswordLoginDisabled(user.id, true), 'requirements_not_met', 'only a used code');
  assert.equal(await disabled(user.id), 0);
  const { createEmailChallenge } = await import('../src/auth/login-challenge.js');
  await createEmailChallenge(user.id);
  await addRecoveryCode(user.id);
  assert.equal(await wa.setPasswordLoginDisabled(user.id, true), 'ok');
  assert.equal(await disabled(user.id), 1);
  assert.equal((await db.query('SELECT id FROM login_challenges WHERE user_id = ?', [user.id])).rows.length, 0,
    'pending password sign-ins are cancelled');
  await createEmailChallenge(noKey.id);
  assert.equal(await wa.setPasswordLoginDisabled(noKey.id, true), 'requirements_not_met');
  assert.equal((await db.query('SELECT id FROM login_challenges WHERE user_id = ?', [noKey.id])).rows.length, 1,
    'a refused request cancels nothing');
  assert.equal(await wa.setPasswordLoginDisabled(user.id, false), 'ok');
  assert.equal(await disabled(user.id), 0);
});
test('cleanup statements run inside an existing batch', { skip }, async () => {
  const user = await newUser();
  const bystander = await newUser();
  const auth = softAuth();
  await register(auth, user);
  await register(softAuth(), user);
  await register(auth, bystander);
  await addRecoveryCode(user.id);
  assert.equal(await wa.setPasswordLoginDisabled(user.id, true), 'ok');
  await wa.authenticationOptions(browser().res, { purpose: 'second_factor', userId: user.id });
  await wa.authenticationOptions(browser().res, { purpose: 'reset', userId: user.id });
  await wa.authenticationOptions(browser().res, { purpose: 'second_factor', userId: bystander.id });
  const challenges = async (id) => (await db.query('SELECT id FROM webauthn_challenges WHERE user_id = ?', [id])).rows.length;
  assert.ok(await challenges(user.id) >= 2);
  const bystanderChallenges = await challenges(bystander.id);
  assert.ok(bystanderChallenges >= 1);
  const now = Date.now();
  await db.batch([
    { sql: 'UPDATE users SET updated_at = ? WHERE id = ?', params: [now, user.id] },
    ...wa.cleanupStatements(user.id),
  ]);
  assert.equal(await challenges(user.id), 0);
  assert.equal(await wa.countCredentials(user.id), 2, 'temporary cleanup keeps passkeys');
  assert.equal(Number((await db.query('SELECT password_login_disabled FROM users WHERE id = ?', [user.id])).rows[0].password_login_disabled), 1);
  await wa.authenticationOptions(browser().res, { purpose: 'second_factor', userId: user.id });
  await db.batch([
    { sql: 'UPDATE users SET updated_at = ? WHERE id = ?', params: [now, user.id] },
    ...wa.cleanupStatements(user.id, { credentials: true }),
  ]);
  assert.equal(await challenges(user.id), 0);
  assert.equal(await wa.countCredentials(user.id), 0);
  assert.equal(Number((await db.query('SELECT password_login_disabled FROM users WHERE id = ?', [user.id])).rows[0].password_login_disabled), 0);
  assert.equal(await wa.countCredentials(bystander.id), 1, 'other accounts are untouched');
  assert.equal(await challenges(bystander.id), bystanderChallenges);
});
test('the Postgres schema enforces the passkey constraints and cascades', { skip }, async () => {
  const user = await newUser();
  const other = await newUser();
  const handle = await wa.ensureUserHandle(user.id);
  await assert.rejects(db.query('UPDATE users SET webauthn_user_handle = ? WHERE id = ?', [handle, other.id]), /unique/i);
  assert.equal(Number((await db.query('SELECT password_login_disabled FROM users WHERE id = ?', [other.id])).rows[0].password_login_disabled), 0);
  const now = Date.now();
  const insertCredential = (credentialId, deviceType = 'singleDevice') => db.query(
    `INSERT INTO webauthn_credentials (id, user_id, credential_id, public_key, device_type, name, created_at)
     VALUES (?, ?, ?, 'pk', ?, 'Key', ?)`,
    [newId(), user.id, credentialId, deviceType, now],
  );
  const credId = `cred-${newId()}`;
  await insertCredential(credId);
  await assert.rejects(insertCredential(credId), /unique|duplicate/i);
  await assert.rejects(insertCredential(`cred-${newId()}`, 'tripleDevice'), /check/i);
  await assert.rejects(db.query(
    `INSERT INTO webauthn_challenges (id, purpose, challenge_hash, expires_at, created_at) VALUES (?, 'signup', 'h', ?, ?)`,
    [newId(), now + 1000, now],
  ), /check/i);
  const sessionId = await newSession(user.id);
  await wa.authenticationOptions(browser().res, { purpose: 'reauth', userId: user.id, sessionId });
  await wa.authenticationOptions(browser().res, { purpose: 'second_factor', userId: user.id });
  const countBy = async (sql, params) => Number((await db.query(sql, params)).rows[0].c);
  assert.equal(await countBy('SELECT COUNT(*) AS c FROM webauthn_challenges WHERE session_id = ?', [sessionId]), 1);
  await db.query('DELETE FROM sessions WHERE id = ?', [sessionId]);
  assert.equal(await countBy('SELECT COUNT(*) AS c FROM webauthn_challenges WHERE session_id = ?', [sessionId]), 0);
  assert.equal(await countBy('SELECT COUNT(*) AS c FROM webauthn_challenges WHERE user_id = ?', [user.id]), 1);
  await db.query('DELETE FROM users WHERE id = ?', [user.id]);
  assert.equal(await countBy('SELECT COUNT(*) AS c FROM webauthn_challenges WHERE user_id = ?', [user.id]), 0);
  assert.equal(await countBy('SELECT COUNT(*) AS c FROM webauthn_credentials WHERE user_id = ?', [user.id]), 0);
});
test('the app harness drives the real app with sessions and CSRF', { skip }, async () => {
  const email = `harness-${uniqueSuffix()}@example.com`;
  const password = `harness-Passphrase1!-${uniqueSuffix()}`;
  await insertUser({ email, password });
  const cookies = jar();
  await loginAs(cookies, email, password);
  const res = await get('/dashboard', cookies);
  assert.equal(res.status, 200);
  const csrf = csrfFrom(await (await get('/settings', cookies)).text());
  assert.ok(csrf, 'signed-in pages carry a CSRF token');
  const blocked = await postJson(cookies, '/consent', { policies: 'on', age18: 'on', next: '/' });
  assert.equal(blocked.status, 403, 'JSON posts without the header are refused');
  const allowed = await postJson(cookies, '/consent', { policies: 'on', age18: 'on', next: '/' }, { csrf });
  assert.notEqual(allowed.status, 403, 'the X-CSRF-Token header satisfies the CSRF check');
});
