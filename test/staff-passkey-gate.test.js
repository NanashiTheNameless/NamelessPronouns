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
async function followRedirects(cookies, path, limit = 5) {
  let at = path;
  for (let hop = 0; hop <= limit; hop += 1) {
    const res = await get(at, cookies);
    if (res.status !== 302) return { path: at, status: res.status, text: await res.text() };
    at = res.headers.get('location');
  }
  return assert.fail(`redirect loop starting at ${path}, last sent to ${at}`);
}
test('the gate defers to the restricted and pending deletion gates', () => {
  const user = { staff_role: 'moderator', passkey_count: 0 };
  const run = (req) => {
    let redirected = null;
    let passed = false;
    staffPasskeyGate()({ user, ...req }, { redirect: (to) => { redirected = to; } }, () => { passed = true; });
    return { redirected, passed };
  };
  assert.equal(run({ path: '/account/suspended', session: { restricted: true } }).passed, true);
  assert.equal(run({ path: '/account/content-flags', session: { restricted: true } }).passed, true);
  assert.equal(run({ path: '/account/deletion', session: { restricted: false }, deletionRequest: { id: 'del-1' } }).passed, true);
  assert.equal(run({ path: '/account/deletion', session: { restricted: false }, deletionRequest: null }).redirected, '/account/security?passkey_required=1');
});
test('restricted staff without a passkey reach the review flow but no staff pages', { skip }, async () => {
  const staff = await signedIn('gate-restricted', 'administrator');
  await harness.db.query('UPDATE sessions SET restricted = 1 WHERE user_id = ?', [staff.id]);
  for (const path of ['/account/security', '/dashboard', '/admin', '/account/suspended']) {
    const landed = await followRedirects(staff.cookies, path);
    assert.deepEqual([landed.path, landed.status], ['/account/suspended', 200], path);
  }
  assert.equal((await get('/account/content-flags', staff.cookies)).status, 200);
  await harness.db.query('UPDATE sessions SET restricted = 0 WHERE user_id = ?', [staff.id]);
  assert.equal((await get('/admin', staff.cookies)).headers.get('location'), '/account/security?passkey_required=1');
});
test('a restricted session with a pending deletion lands on the restriction notice', { skip }, async () => {
  const { newId } = await import('../src/util/ids.js');
  for (const role of ['none', 'administrator']) {
    const user = await signedIn(`gate-both-${role}`, role);
    const now = Date.now();
    const purgeAfter = now + 86400000;
    await harness.db.query('UPDATE sessions SET restricted = 1 WHERE user_id = ?', [user.id]);
    assert.doesNotMatch((await followRedirects(user.cookies, '/account/suspended')).text, /scheduled for deletion/);
    await harness.db.query(
      `INSERT INTO deletion_requests (id, user_id, active_user_key, status, requested_at, purge_after)
       VALUES (?, ?, ?, 'pending', ?, ?)`,
      [newId(), user.id, user.id, now, purgeAfter],
    );
    for (const path of ['/dashboard', '/admin', '/account/deletion', '/account/security', '/account/suspended']) {
      const landed = await followRedirects(user.cookies, path);
      assert.deepEqual([landed.path, landed.status], ['/account/suspended', 200], `${role} ${path}`);
      assert.ok(landed.text.includes(new Date(purgeAfter).toISOString()), 'the purge date is shown');
    }
    assert.equal((await get('/account/content-flags', user.cookies)).status, 200);
    await harness.db.query('UPDATE sessions SET restricted = 0 WHERE user_id = ?', [user.id]);
    const landed = await followRedirects(user.cookies, '/dashboard');
    assert.deepEqual([landed.path, landed.status], ['/account/deletion', 200], role);
  }
});
test('staff without a passkey can cancel a pending deletion and are then gated again', { skip }, async () => {
  const staff = await signedIn('gate-deletion', 'administrator');
  const { newId } = await import('../src/util/ids.js');
  const now = Date.now();
  await harness.db.query(
    `INSERT INTO deletion_requests (id, user_id, active_user_key, status, requested_at, purge_after)
     VALUES (?, ?, ?, 'pending', ?, ?)`,
    [newId(), staff.id, staff.id, now, now + 86400000],
  );
  for (const path of ['/account/security', '/dashboard', '/admin', '/account/deletion']) {
    const landed = await followRedirects(staff.cookies, path);
    assert.deepEqual([landed.path, landed.status], ['/account/deletion', 200], path);
  }
  await freshen(staff.cookies, staff.email, staff.password, '/account/deletion');
  const { text } = await followRedirects(staff.cookies, '/account/deletion');
  await post('/account/deletion/cancel', { _csrf: csrfFrom(text), confirmation: 'CANCEL DELETION' }, staff.cookies);
  const { rows } = await harness.db.query('SELECT status FROM deletion_requests WHERE user_id = ?', [staff.id]);
  assert.equal(rows[0].status, 'cancelled');
  assert.equal((await get('/dashboard', staff.cookies)).headers.get('location'), '/account/security?passkey_required=1');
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
