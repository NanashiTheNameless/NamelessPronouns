process.env.REQUIRE_PASSKEY_FOR_STAFF = 'true';
const {
  skip, startApp, stopApp, insertUser, jar, get, post, postJson, loginAs, freshen, csrfFrom, uniqueSuffix,
} = await import('./helpers/app-harness.js');
const { test, before, after, beforeEach } = await import('node:test');
const { default: assert } = await import('node:assert/strict');
const { createSoftAuthenticator } = await import('./helpers/soft-authenticator.js');
let harness;
let config;
let staffPasskeyGate;
before(async () => {
  harness = await import('./helpers/app-harness.js');
  config = (await import('../src/config.js')).default;
  ({ staffPasskeyGate } = await import('../src/middleware/staff-passkey-gate.js'));
  if (skip) return;
  await insertUser({ email: `gate-seed-${uniqueSuffix()}@example.com`, password: `gate-seed-Passphrase1!-${uniqueSuffix()}` });
  await startApp();
});
after(async () => {
  if (skip) return;
  await stopApp();
});
beforeEach(() => {
  if (!skip) harness.ratelimit._reset();
});
async function signedIn(label, role) {
  const email = `${label}-${uniqueSuffix()}@example.com`;
  const password = `${label}-Passphrase1!-${uniqueSuffix()}`;
  const id = await insertUser({ email, password, role });
  const cookies = jar();
  await loginAs(cookies, email, password);
  return { id, email, password, cookies };
}
function runGate(user, path) {
  let redirected = null;
  let passed = false;
  staffPasskeyGate()({ user, path }, { redirect: (to) => { redirected = to; } }, () => { passed = true; });
  return { redirected, passed };
}
test('the flag is read from the environment', () => {
  assert.equal(config.REQUIRE_PASSKEY_FOR_STAFF, true);
});
test('the gate only acts on staff without a passkey and allows enrolment paths', () => {
  const staff = { staff_role: 'moderator', passkey_count: 0 };
  assert.deepEqual(runGate(staff, '/admin'), { redirected: '/account/security?passkey_required=1', passed: false });
  assert.deepEqual(runGate(staff, '/dashboard'), { redirected: '/account/security?passkey_required=1', passed: false });
  for (const path of ['/account/security', '/account/security/passkeys/options', '/account/reauth', '/account/reauth/passkey/options', '/logout', '/static/js/passkeys.js', '/login']) {
    assert.equal(runGate(staff, path).passed, true, path);
  }
  assert.equal(runGate({ staff_role: 'moderator', passkey_count: 1 }, '/admin').passed, true);
  assert.equal(runGate({ staff_role: 'none', passkey_count: 0 }, '/dashboard').passed, true);
  assert.equal(runGate(null, '/admin').passed, true);
});
test('staff without a passkey must enrol before reaching staff routes', { skip }, async () => {
  const staff = await signedIn('gate-staff', 'administrator');
  let res = await get('/admin', staff.cookies);
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/account/security?passkey_required=1');
  res = await get('/dashboard', staff.cookies);
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/account/security?passkey_required=1');
  res = await get('/account/security?passkey_required=1', staff.cookies);
  assert.equal(res.status, 302);
  assert.match(res.headers.get('location'), /^\/account\/reauth\?/);
  await freshen(staff.cookies, staff.email, staff.password, '/account/security?passkey_required=1');
  res = await get('/account/security?passkey_required=1', staff.cookies);
  assert.equal(res.status, 200);
  const token = csrfFrom(await res.text());
  assert.ok(token);
  res = await postJson(staff.cookies, '/account/security/passkeys/options', {}, { csrf: token });
  assert.equal(res.status, 200);
  const { publicKey } = await res.json();
  const auth = createSoftAuthenticator({ origin: 'https://test.example.com', rpID: 'test.example.com' });
  res = await post('/account/security/passkeys', {
    _csrf: token, name: 'Staff key', passkey_attestation: JSON.stringify(auth.register(publicKey)),
  }, staff.cookies);
  assert.equal(res.status, 200);
  res = await get('/admin', staff.cookies);
  assert.equal(res.status, 200);
  res = await get('/dashboard', staff.cookies);
  assert.equal(res.status, 200);
});
test('non-staff members are not gated', { skip }, async () => {
  const member = await signedIn('gate-member', 'none');
  const res = await get('/dashboard', member.cookies);
  assert.equal(res.status, 200);
});
