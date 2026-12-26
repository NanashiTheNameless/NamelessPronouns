import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { resolveChromium } from './helpers/chromium.js';
import { launchBrowser, startLocalhostApp, insertE2EUser } from './helpers/chromium-cdp.js';

const DB_URL = process.env.NP_TEST_DATABASE_URL;
const CHROMIUM = DB_URL ? resolveChromium() : null;
const skipReason = !DB_URL ? 'NP_TEST_DATABASE_URL is not set' : (!CHROMIUM ? 'Chromium is not installed' : null);
const PASSWORD = 'e2e-Passkey-Passphrase1!';
const STEP_TIMEOUT = 45000;
const CONDITIONAL_OFF = 'if (window.PublicKeyCredential) Object.defineProperty(PublicKeyCredential, "isConditionalMediationAvailable", { value: () => Promise.resolve(false), configurable: true });';

const CONDITIONAL_SPY = `(() => {
  if (!window.PublicKeyCredential || location.pathname !== '/login') return;
  const check = PublicKeyCredential.isConditionalMediationAvailable;
  if (typeof check === 'function') {
    PublicKeyCredential.isConditionalMediationAvailable = function () {
      return check.call(this).then((value) => { sessionStorage.setItem('np_e2e_conditional_available', String(value)); return value; });
    };
  }
  const get = navigator.credentials.get.bind(navigator.credentials);
  navigator.credentials.get = (options) => { sessionStorage.setItem('np_e2e_mediation', String(options && options.mediation)); return get(options); };
})();`;

let app;
let browser;
let page;
let conditionalGuard = null;
const user = { email: `e2e-passkey-${Date.now()}@example.com`, id: null };

function url(path) {
  return `${app.baseUrl}${path}`;
}

function toBase64url(standard) {
  return Buffer.from(standard, 'base64').toString('base64url');
}

async function acceptPolicies(target) {
  await target.goto(url('/consent'));
  await target.check('form[action="/consent"] input[name="policies"]');
  await target.check('form[action="/consent"] input[name="age18"]');
  await target.navigation(() => target.click('form[action="/consent"] button[type="submit"]'));
}

async function freshVisitor(target) {
  await target.clearCookies();
  await acceptPolicies(target);
}

async function passwordStep(target, email, password) {
  await target.goto(url('/login'));
  assert.equal(await target.location(), '/login');
  await target.fill('#email', email);
  await target.fill('#password', password);
  app.outbox.length = 0;
  return target.navigation(() => target.click('form[action="/login"] button[type="submit"]'), { timeout: STEP_TIMEOUT });
}

function latestCode(email, subject) {
  const message = [...app.outbox].reverse().find((m) => m.to === email && subject.test(m.subject));
  assert.ok(message, `a ${subject} message was sent to ${email}`);
  return /code is:\s*(\d{6})/.exec(message.text)[1];
}

async function passwordLogin(target, email, password) {
  assert.equal(await passwordStep(target, email, password), '/login/2fa');
  await target.fill('#code', latestCode(email, /sign-in code/i));
  return target.navigation(() => target.click('form[action="/login/2fa"]:not([data-passkey]) button[type="submit"]'));
}

async function freshenWithEmail(target, email, password, next) {
  const landed = await target.goto(url(`/account/reauth?next=${encodeURIComponent(next)}`));
  assert.match(landed, /^\/account\/reauth/);
  await target.fill('form[action="/account/reauth"]:not([data-passkey]) input[name="password"]', password);
  await target.fill('form[action="/account/reauth"]:not([data-passkey]) input[name="code"]', latestCode(email, /confirm a sensitive change/i));
  return target.navigation(() => target.click('form[action="/account/reauth"]:not([data-passkey]) button[type="submit"]'));
}

async function sessionCookie(target) {
  const cookies = await target.cookies([app.baseUrl]);
  return cookies.find((c) => c.name === 'np_sid') || null;
}

async function auditCount(type, userId) {
  const { rows } = await app.db.query('SELECT COUNT(*) AS c FROM audit_events WHERE event_type = ? AND subject_user_id = ?', [type, userId]);
  return Number(rows[0].c);
}

async function passkeyRows(userId) {
  const { rows } = await app.db.query(
    'SELECT id, credential_id, name, last_used_at FROM webauthn_credentials WHERE user_id = ? ORDER BY created_at',
    [userId],
  );
  return rows;
}

async function visible(target, selector) {
  return target.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    const r = el.getBoundingClientRect();
    return !el.closest('[hidden]') && r.width > 0 && r.height > 0;
  })()`);
}

async function blockConditional(target) {
  const { identifier } = await target.send('Page.addScriptToEvaluateOnNewDocument', { source: CONDITIONAL_OFF });
  return identifier;
}

before(async () => {
  if (skipReason) return;
  app = await startLocalhostApp();
  browser = await launchBrowser();
  page = await browser.newPage();
  await page.addVirtualAuthenticator();
  conditionalGuard = await blockConditional(page);
  user.id = await insertE2EUser(app.db, { email: user.email, password: PASSWORD });
});

beforeEach(() => {
  if (skipReason) return;
  app.ratelimit._reset();
  app.altcha._reset();
});

after(async () => {
  if (browser) await browser.close();
  if (app) await app.stop();
});

test('registers a passkey on the security page and shows recovery codes', { timeout: 120000 }, async (t) => {
  if (skipReason) return t.skip(skipReason);
  await freshVisitor(page);
  assert.equal(await passwordLogin(page, user.email, PASSWORD), '/dashboard');
  assert.ok(await sessionCookie(page), 'a session cookie exists after password sign-in');
  const security = await page.goto(url('/account/security'));
  assert.match(security, /^\/account\/reauth\?next=/, 'the security page asks for fresh authentication');
  assert.equal(await freshenWithEmail(page, user.email, PASSWORD, '/account/security'), '/account/security');
  assert.equal(await visible(page, 'form[action="/account/security/passkeys"]'), true, 'the add-passkey form is revealed');
  assert.equal((await page.credentials()).length, 0);
  await page.fill('form[action="/account/security/passkeys"] input[name="name"]', 'E2E virtual key');
  const landed = await page.navigation(() => page.click('form[action="/account/security/passkeys"] button[type="submit"]'), { timeout: STEP_TIMEOUT });
  assert.equal(landed, '/account/security/passkeys');
  assert.match(await page.text('h1'), /Save your recovery codes/);
  const codes = await page.evaluate("[...document.querySelectorAll('.recovery-code-list code')].map((c) => c.textContent)");
  assert.equal(codes.length, 10);
  codes.forEach((code) => assert.match(code, /^[0-9a-f]{4}-[0-9a-f]{4}$/));
  assert.match(await page.text('main'), /Your passkey was added/);
  const rows = await passkeyRows(user.id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].name, 'E2E virtual key');
  const held = await page.credentials();
  assert.equal(held.length, 1);
  assert.equal(held[0].isResidentCredential, true);
  assert.equal(toBase64url(held[0].credentialId), rows[0].credential_id, 'the stored credential is the one the authenticator holds');
  const { rows: unused } = await app.db.query('SELECT COUNT(*) AS c FROM recovery_codes WHERE user_id = ? AND used_at IS NULL', [user.id]);
  assert.equal(Number(unused[0].c), 10);
  assert.equal(await auditCount('passkey.registered', user.id), 1);
  assert.equal(await page.goto(url('/account/security')), '/account/security');
  assert.match(await page.text('main'), /E2E virtual key/);
});

test('conditional UI on the sign-in page', { timeout: 120000 }, async (t) => {
  if (skipReason) return t.skip(skipReason);
  await freshVisitor(page);
  await page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: conditionalGuard });
  conditionalGuard = null;
  const spy = await page.send('Page.addScriptToEvaluateOnNewDocument', { source: CONDITIONAL_SPY });
  const requests = page.track('Network.requestWillBeSent');
  const posted = (path) => requests.events.some((e) => e.request.url === url(path) && e.request.method === 'POST');
  try {
    const before = await auditCount('login.success_passkey', user.id);
    await page.goto(url('/login'));
    let completed = true;
    try {
      await page.waitFor("location.pathname === '/dashboard' && document.readyState === 'complete'", { timeout: 10000 });
    } catch {
      completed = false;
    }
    const seen = await page.evaluate("({ available: sessionStorage.getItem('np_e2e_conditional_available'), mediation: sessionStorage.getItem('np_e2e_mediation') })");
    const conditionalSupported = seen.available === 'true';
    if (!conditionalSupported) {
      assert.equal(completed, false);
      assert.equal(posted('/login/passkey/options'), false, 'no conditional request starts when the browser reports it unavailable');
      t.diagnostic('Chromium reports conditional mediation unavailable; only the modal button is exercised');
      return;
    }
    assert.ok(posted('/login/passkey/options'), 'the conditional request fetched login options on page load');
    assert.equal(seen.mediation, 'conditional', 'navigator.credentials.get was called with conditional mediation');
    if (completed) {
      assert.ok(posted('/login/passkey'), 'the assertion was posted to /login/passkey');
      assert.ok(await sessionCookie(page), 'conditional sign-in created a session');
      assert.equal(await auditCount('login.success_passkey', user.id), before + 1);
      t.diagnostic('conditional UI completed through the virtual authenticator without any click');
    } else {
      assert.equal(await page.location(), '/login');
      t.diagnostic('conditional request started but the virtual authenticator did not satisfy it');
    }
  } finally {
    requests.stop();
    await page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: spy.identifier });
    conditionalGuard = await blockConditional(page);
  }
});

test('passwordless sign-in with the passkey button lands on the dashboard', { timeout: 120000 }, async (t) => {
  if (skipReason) return t.skip(skipReason);
  await page.clearCookies();
  assert.equal(await sessionCookie(page), null);
  await acceptPolicies(page);
  await page.goto(url('/login'));
  assert.equal(await visible(page, 'form[data-passkey-login] button[type="submit"]'), true, 'the passkey button is revealed');
  const before = await auditCount('login.success_passkey', user.id);
  const landed = await page.navigation(() => page.click('form[data-passkey-login] button[type="submit"]'), { timeout: STEP_TIMEOUT });
  assert.equal(landed, '/dashboard');
  const sid = await sessionCookie(page);
  assert.ok(sid, 'a session cookie was issued');
  assert.equal(sid.httpOnly, true);
  assert.equal(await auditCount('login.success_passkey', user.id), before + 1);
  const { rows } = await app.db.query('SELECT COUNT(*) AS c FROM sessions WHERE user_id = ? AND revoked_at IS NULL', [user.id]);
  assert.ok(Number(rows[0].c) >= 1);
  const [row] = await passkeyRows(user.id);
  assert.ok(row.last_used_at != null, 'last_used_at was recorded');
});

test('passkey replaces the code as the second factor after the password step', { timeout: 120000 }, async (t) => {
  if (skipReason) return t.skip(skipReason);
  await freshVisitor(page);
  assert.equal(await passwordStep(page, user.email, PASSWORD), '/login/2fa');
  assert.equal(await visible(page, 'form[action="/login/2fa"][data-passkey] button[type="submit"]'), true, 'the passkey option is offered');
  const before = await auditCount('login.passkey_second_factor', user.id);
  const landed = await page.navigation(() => page.click('form[action="/login/2fa"][data-passkey] button[type="submit"]'), { timeout: STEP_TIMEOUT });
  assert.equal(landed, '/dashboard');
  assert.ok(await sessionCookie(page));
  assert.equal(await auditCount('login.passkey_second_factor', user.id), before + 1);
});

test('re-authenticates with a passkey and reaches the security page', { timeout: 120000 }, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const landed = await page.goto(url('/account/security'));
  assert.equal(landed, `/account/reauth?next=${encodeURIComponent('/account/security')}`);
  assert.equal(await visible(page, 'form[action="/account/reauth"][data-passkey] button[type="submit"]'), true);
  const before = await auditCount('reauth.success_passkey', user.id);
  const after = await page.navigation(() => page.click('form[action="/account/reauth"][data-passkey] button[type="submit"]'), { timeout: STEP_TIMEOUT });
  assert.equal(after, '/account/security');
  assert.match(await page.text('h1'), /Security/);
  assert.equal(await auditCount('reauth.success_passkey', user.id), before + 1);
});

test('passkey-only mode rejects the password exactly like a wrong one and keeps passkey sign-in', { timeout: 180000 }, async (t) => {
  if (skipReason) return t.skip(skipReason);
  assert.equal(await page.location(), '/account/security');
  await page.fill('form[action="/account/security/passkey-only"] input[name="confirm"]', 'USE PASSKEYS ONLY');
  const landed = await page.navigation(() => page.click('form[action="/account/security/passkey-only"] button[type="submit"]'));
  assert.equal(landed, '/account/security');
  assert.match(await page.text('main'), /Passkey-only sign-in is on/);
  const { rows } = await app.db.query('SELECT password_login_disabled FROM users WHERE id = ?', [user.id]);
  assert.equal(Number(rows[0].password_login_disabled), 1);

  const responses = page.track('Network.responseReceived');
  try {
    await freshVisitor(page);
    const disabled = await passwordStep(page, user.email, PASSWORD);
    assert.equal(disabled, '/login');
    const disabledError = await page.text('main [role="alert"]');
    const disabledStatus = responses.events.filter((e) => e.type === 'Document' && e.response.url === url('/login')).at(-1)?.response.status;
    assert.equal(await sessionCookie(page), null);
    const wrong = await passwordStep(page, user.email, 'not-the-Right-passphrase9!');
    assert.equal(wrong, '/login');
    const wrongError = await page.text('main [role="alert"]');
    const wrongStatus = responses.events.filter((e) => e.type === 'Document' && e.response.url === url('/login')).at(-1)?.response.status;
    assert.equal(disabledError, 'Incorrect email or password.');
    assert.equal(disabledError, wrongError);
    assert.equal(disabledStatus, 401);
    assert.equal(disabledStatus, wrongStatus);
    assert.equal(app.outbox.filter((m) => m.to === user.email && /sign-in code/i.test(m.subject)).length, 0, 'no sign-in code was sent');
  } finally {
    responses.stop();
  }

  await page.goto(url('/login'));
  const signedIn = await page.navigation(() => page.click('form[data-passkey-login] button[type="submit"]'), { timeout: STEP_TIMEOUT });
  assert.equal(signedIn, '/dashboard');
  assert.ok(await sessionCookie(page));
});

test('without JavaScript the sign-in page shows no passkey UI and keeps the password form', { timeout: 60000 }, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const plain = await browser.newPage({ javascript: false });
  try {
    await plain.clearCookies();
    await acceptPolicies(plain);
    assert.equal(await plain.goto(url('/login')), '/login');
    assert.equal(await plain.evaluate("typeof window.NPPasskeys"), 'undefined', 'the passkey script did not run');
    assert.equal(await plain.evaluate("document.querySelector('form[data-passkey-login]').hasAttribute('hidden')"), true);
    assert.equal(await visible(plain, 'form[data-passkey-login]'), false);
    assert.equal(await visible(plain, 'form[data-passkey-login] button'), false);
    assert.equal(await plain.evaluate("[...document.querySelectorAll('[data-passkey]')].every((el) => el.hidden && el.getBoundingClientRect().height === 0)"), true);
    const form = await plain.evaluate(`(() => {
      const f = document.querySelector('form[action="/login"]');
      return {
        method: f.getAttribute('method'),
        email: !!f.querySelector('input#email[name="email"][type="email"][required]'),
        password: !!f.querySelector('input#password[name="password"][type="password"][required]'),
        autocomplete: f.querySelector('#email').getAttribute('autocomplete'),
        submit: f.querySelector('button[type="submit"]').textContent.trim(),
      };
    })()`);
    assert.deepEqual(form, { method: 'post', email: true, password: true, autocomplete: 'username webauthn', submit: 'Continue' });
    assert.equal(await visible(plain, 'form[action="/login"] button[type="submit"]'), true);
    assert.equal(await visible(plain, '#email'), true);
    assert.equal(await visible(plain, '#password'), true);
    assert.doesNotMatch(await plain.text('main'), /Sign in with a passkey/);
  } finally {
    await plain.close();
  }
});
