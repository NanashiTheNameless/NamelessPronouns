import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { resolveChromium } from './helpers/chromium.js';
import { launchBrowser, startLocalhostApp, insertE2EUser } from './helpers/chromium-cdp.js';

const DB_URL = process.env.NP_TEST_DATABASE_URL;
const CHROMIUM = DB_URL ? resolveChromium() : null;
const skipReason = !DB_URL ? 'NP_TEST_DATABASE_URL is not set' : (!CHROMIUM ? 'Chromium is not installed' : null);
const PASSWORD = 'e2e-Staff-Passphrase1!';
const STEP_TIMEOUT = 45000;
const CONDITIONAL_OFF = 'if (window.PublicKeyCredential) Object.defineProperty(PublicKeyCredential, "isConditionalMediationAvailable", { value: () => Promise.resolve(false), configurable: true });';
const GATE = '/account/security?passkey_required=1';

let app;
let browser;
let page;
const staff = { email: `e2e-staff-${Date.now()}@example.com`, id: null };

function url(path) {
  return `${app.baseUrl}${path}`;
}

function latestCode(email, subject) {
  const message = [...app.outbox].reverse().find((m) => m.to === email && subject.test(m.subject));
  assert.ok(message, `a ${subject} message was sent to ${email}`);
  return /code is:\s*(\d{6})/.exec(message.text)[1];
}

function documentChain(events, fromIndex) {
  return events.slice(fromIndex)
    .filter((e) => e.type === 'Document')
    .map((e) => ({ path: new URL(e.request.url).pathname + new URL(e.request.url).search, status: e.redirectResponse?.status ?? null }));
}

before(async () => {
  if (skipReason) return;
  app = await startLocalhostApp({ REQUIRE_PASSKEY_FOR_STAFF: 'true' });
  assert.equal(app.config.REQUIRE_PASSKEY_FOR_STAFF, true);
  browser = await launchBrowser();
  page = await browser.newPage();
  await page.addVirtualAuthenticator();
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: CONDITIONAL_OFF });
  staff.id = await insertE2EUser(app.db, { email: staff.email, password: PASSWORD, role: 'administrator' });
});

after(async () => {
  if (browser) await browser.close();
  if (app) await app.stop();
});

test('staff without a passkey are sent to enrol, enrol in the browser, then reach /admin', { timeout: 180000 }, async (t) => {
  if (skipReason) return t.skip(skipReason);
  await page.clearCookies();
  await page.goto(url('/consent'));
  await page.check('form[action="/consent"] input[name="policies"]');
  await page.check('form[action="/consent"] input[name="age18"]');
  await page.navigation(() => page.click('form[action="/consent"] button[type="submit"]'));

  await page.goto(url('/login'));
  await page.fill('#email', staff.email);
  await page.fill('#password', PASSWORD);
  app.outbox.length = 0;
  assert.equal(await page.navigation(() => page.click('form[action="/login"] button[type="submit"]'), { timeout: STEP_TIMEOUT }), '/login/2fa');
  await page.fill('#code', latestCode(staff.email, /sign-in code/i));
  await page.navigation(() => page.click('form[action="/login/2fa"]:not([data-passkey]) button[type="submit"]'));
  assert.ok((await page.cookies([app.baseUrl])).some((c) => c.name === 'np_sid'), 'the staff member is signed in');

  const requests = page.track('Network.requestWillBeSent');
  try {
    const mark = requests.events.length;
    const landed = await page.goto(url('/admin'));
    const chain = documentChain(requests.events, mark);
    assert.deepEqual(chain[0], { path: '/admin', status: null });
    assert.deepEqual(chain[1], { path: GATE, status: 302 }, 'the gate redirects /admin to the passkey enrolment page');
    assert.match(landed, /^\/account\/reauth\?next=/, 'the security page then asks for fresh authentication');
  } finally {
    requests.stop();
  }

  await page.fill('form[action="/account/reauth"]:not([data-passkey]) input[name="password"]', PASSWORD);
  await page.fill('form[action="/account/reauth"]:not([data-passkey]) input[name="code"]', latestCode(staff.email, /confirm a sensitive change/i));
  await page.navigation(() => page.click('form[action="/account/reauth"]:not([data-passkey]) button[type="submit"]'));
  assert.equal(await page.goto(url(GATE)), GATE);
  assert.match(await page.text('main'), /Staff accounts must have a passkey/);

  await page.fill('form[action="/account/security/passkeys"] input[name="name"]', 'Staff virtual key');
  const enrolled = await page.navigation(() => page.click('form[action="/account/security/passkeys"] button[type="submit"]'), { timeout: STEP_TIMEOUT });
  assert.equal(enrolled, '/account/security/passkeys');
  assert.match(await page.text('h1'), /Save your recovery codes/);
  const { rows } = await app.db.query('SELECT COUNT(*) AS c FROM webauthn_credentials WHERE user_id = ?', [staff.id]);
  assert.equal(Number(rows[0].c), 1);
  assert.equal((await page.credentials()).length, 1);

  const responses = page.track('Network.responseReceived');
  try {
    assert.equal(await page.goto(url('/admin')), '/admin');
    const doc = responses.events.filter((e) => e.type === 'Document').at(-1);
    assert.equal(doc.response.status, 200);
  } finally {
    responses.stop();
  }
  assert.doesNotMatch(await page.text('main'), /Staff accounts must have a passkey/);
});
