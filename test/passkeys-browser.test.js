import './setup.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import ejs from 'ejs';
import { ChromiumMissing, dumpHarness } from './helpers/chromium.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const view = (name) => path.join(root, 'views', name);
const SCRIPT_TAG = '<script src="/static/js/passkeys.js" defer></script>';

function render(name, locals) {
  return ejs.renderFile(view(name), locals, { async: true });
}

function assertNoInlineCode(html, name) {
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i, `${name} has no inline script`);
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i, `${name} has no inline event handler`);
  assert.doesNotMatch(html, /\sstyle\s*=/i, `${name} has no inline style`);
}

function passkeyElementsHidden(html) {
  const tags = html.match(/<[a-z]+\b[^>]*\sdata-passkey(?:\s|>|=)[^>]*>/g) || [];
  return tags.length > 0 && tags.every((tag) => /\shidden(?:\s|>)/.test(tag));
}

async function runHarness(route) {
  const server = createServer((req, res) => {
    const files = {
      '/': 'test/fixtures/passkeys-harness.html',
      '/absent': 'test/fixtures/passkeys-harness.html',
      '/static/js/passkeys.js': 'public/js/passkeys.js',
    };
    const file = files[req.url];
    if (!file) return res.writeHead(404).end();
    if (file.endsWith('.js')) res.setHeader('content-type', 'text/javascript');
    res.end(readFileSync(path.join(root, file)));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    return (await dumpHarness(['--virtual-time-budget=40000', '--dump-dom', `http://127.0.0.1:${server.address().port}${route}`])).result;
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('passkey helpers convert options and credentials and drive each ceremony in Chromium', async (t) => {
  let result;
  try {
    result = await runHarness('/');
  } catch (error) {
    if (error instanceof ChromiumMissing) return t.skip('Chromium is not installed');
    throw error;
  }
  assert.ok(result, 'the harness finished');
  assert.equal(result.error, undefined, result.error);
  assert.equal(result.supported, true);
  assert.ok(result.hiddenAfterInit.every((hidden) => hidden === false), 'passkey UI is revealed when WebAuthn exists');

  for (const trip of result.helpers.roundTrips) {
    assert.equal(trip.back, true, `length ${trip.length} round trips`);
    assert.equal(trip.padded, true, `length ${trip.length} round trips with padding`);
    assert.doesNotMatch(trip.text, /[=+/]/, 'encoding is unpadded base64url');
    assert.equal(trip.text.length, Math.ceil((trip.length * 4) / 3));
  }
  assert.equal(result.helpers.allBytes, true);
  assert.equal(result.helpers.urlSafe, '-_8');
  assert.equal(result.helpers.fromView, 'AQI', 'typed array views encode only their own window');
  assert.deepEqual(result.helpers.rejects, [true, true, true, true, true], 'malformed text is refused');

  assert.deepEqual(result.options.creationChallenge, [4, 5, 6]);
  assert.deepEqual(result.options.creationUser, [7, 8, 9]);
  assert.equal(result.options.userName, 'a@b.c');
  assert.deepEqual(result.options.exclude, [{ id: [10, 11, 12], type: 'public-key', transports: ['internal'] }]);
  assert.equal(result.options.keptFields, true);
  assert.equal(result.options.inputUntouched, true, 'the JSON options are not mutated');
  assert.deepEqual(result.options.requestChallenge, [13, 14, 15]);
  assert.deepEqual(result.options.allow, [[16, 17, 18]]);
  assert.equal(result.options.emptyAllow, 0);
  assert.equal(result.options.uv, 'required');
  if ('matchesNative' in result.options) assert.equal(result.options.matchesNative, true, 'the fallback agrees with the browser parser');

  assert.deepEqual(result.serialized.assertion, {
    id: 'ExQV', rawId: 'ExQV', type: 'public-key', authenticatorAttachment: 'platform', clientExtensionResults: {},
    response: { clientDataJSON: 'AQ', authenticatorData: 'AgM', signature: 'BAUG', userHandle: 'Bw' },
  });
  assert.deepEqual(result.serialized.attestation, {
    id: 'FhcY', rawId: 'FhcY', type: 'public-key', authenticatorAttachment: 'cross-platform', clientExtensionResults: { credProps: { rk: true } },
    response: { clientDataJSON: 'CQ', attestationObject: 'Cgs', transports: ['usb', 'nfc'] },
  });
  assert.equal('userHandle' in result.serialized.noHandle.response, false, 'a missing user handle is omitted');
  assert.equal(result.serialized.viaToJSON, 'native', 'a native toJSON is preferred');

  assert.equal(result.conditionalStarted, 1, 'conditional mediation starts when available');
  assert.equal(result.login.conditionalAborted, true, 'the button aborts the pending conditional request');
  assert.equal(result.login.modal, 1, 'a modal request follows');
  assert.equal(result.login.fetch.length, 2, 'the modal request fetches fresh options');
  for (const call of result.login.fetch) {
    assert.equal(call.method, 'POST');
    assert.equal(call.headers['Content-Type'], 'application/json');
    assert.equal(call.credentials, 'same-origin');
    assert.equal(call.body, '{}');
    assert.equal('X-CSRF-Token' in call.headers, false, 'no token is sent without data-csrf');
  }
  assert.equal(result.login.submitted, true);
  assert.equal(result.login.field.id, 'ExQV');

  assert.deepEqual(result.register.create, [{ challenge: [4, 5, 6], userId: [7, 8, 9], exclude: [[10, 11, 12]] }]);
  assert.equal(result.register.fetch.headers['X-CSRF-Token'], 'csrf-token-1');
  assert.equal(result.register.submitted, true);
  assert.equal(result.register.field.response.attestationObject, 'Cgs');

  assert.equal(result.limited.status, 'Too many passkey attempts. Wait a few minutes and try again.');
  assert.equal(result.limited.submitted, false);
  assert.equal(result.limited.field, '');
  assert.equal(result.limited.buttonEnabled, true, 'a failed ceremony can be retried');

  assert.equal(result.reset.requested, true, 'the reset form goes through normal submission');
  assert.equal(result.reset.secondFactorDisabled, true, 'the replaced code field is not sent');
  assert.equal(result.reset.field, 'ExQV');
  assert.deepEqual(result.reset.allow, [[16, 17, 18]]);

  assert.deepEqual(result.stale, { modal: 1, id: 'ExQV' }, 'a used response never replaces a new request');
  assert.ok(result.restored.fields.length > 0 && result.restored.fields.every((value) => value === ''), 'a restored page drops used responses');
  assert.equal(result.restored.secondFactorDisabled, false, 'a restored page accepts the code field again');
  assert.equal(result.restored.conditional, 1, 'a restored page restarts autofill');
  assert.deepEqual(result.stuckThenBack, { stuck: true, enabled: true, submits: 0, field: '' }, 'an abandoned request cannot lock or submit a restored page');
  assert.deepEqual(result.stalled, {
    enabled: true, status: 'Your browser has not finished the passkey request. Try again or use another method.', lateSubmits: 1,
  }, 'a hung request can be retried and a late answer still counts');
});

test('passkey UI stays hidden when the browser has no WebAuthn', async (t) => {
  let result;
  try {
    result = await runHarness('/absent');
  } catch (error) {
    if (error instanceof ChromiumMissing) return t.skip('Chromium is not installed');
    throw error;
  }
  assert.ok(result, 'the harness finished');
  assert.equal(result.error, undefined, result.error);
  assert.equal(result.supported, false);
  assert.ok(result.hiddenAfterInit.every((hidden) => hidden === true), 'nothing is revealed');
  assert.equal(result.fetchCalls, 0, 'no options are requested');
  assert.equal(result.helpers.allBytes, true, 'helpers still load');
});

test('the passkey client avoids eval and inline-script tricks', () => {
  const source = readFileSync(path.join(root, 'public/js/passkeys.js'), 'utf8');
  assert.doesNotMatch(source, /\beval\s*\(|new Function\s*\(|innerHTML|insertAdjacentHTML|document\.write/);
  assert.doesNotMatch(source, /[^\x00-\x7f]/, 'ASCII only');
});

test('the login page offers a hidden passkey form and webauthn autofill', async () => {
  const html = await render('auth/login.ejs', { title: 'Sign in', error: null });
  assert.match(html, /autocomplete="username webauthn"/);
  assert.match(html, /<form method="post" action="\/login\/passkey"[^>]*data-passkey-login[^>]*hidden>/);
  assert.match(html, /data-passkey-mode="conditional" data-passkey-options="\/login\/passkey\/options" data-passkey-field="passkey_assertion"/);
  assert.match(html, /<input type="hidden" name="passkey_assertion" value="">/);
  assert.match(html, /data-passkey-mode="authenticate" data-passkey-options="\/login\/passkey\/options"/);
  assert.ok(html.includes(SCRIPT_TAG));
  assert.ok(passkeyElementsHidden(html));
  assert.match(html, /<form method="post" action="\/login">[\s\S]*name="password"/, 'password sign-in is unchanged');
  assertNoInlineCode(html, 'login');
});

test('the second-factor page adds passkey and recovery options only when told to', async () => {
  const base = { title: 'Enter your code', method: 'totp', error: null };
  const plain = await render('auth/twofa.ejs', base);
  assert.doesNotMatch(plain, /passkey/i);
  assert.doesNotMatch(plain, /recovery code/i);
  assert.match(plain, /pattern="\[0-9\]\{6\}"/);
  assertNoInlineCode(plain, 'twofa');

  const full = await render('auth/twofa.ejs', { ...base, hasPasskeys: true, recoveryAllowed: true });
  assert.match(full, /<form method="post" action="\/login\/2fa" data-passkey hidden>/);
  assert.match(full, /data-passkey-options="\/login\/2fa\/passkey\/options" data-passkey-field="passkey_assertion"/);
  assert.match(full, /recovery code/i);
  assert.match(full, /pattern="\[0-9\]\{6\}\|\[A-Za-z0-9\]\{4\}-\[A-Za-z0-9\]\{4\}"/, 'recovery codes pass browser validation');
  assert.ok(full.includes(SCRIPT_TAG));
  assert.ok(passkeyElementsHidden(full));
  assert.doesNotMatch(full, /name="_csrf"/, 'pre-login forms carry no session token');
  assertNoInlineCode(full, 'twofa');

  const email = await render('auth/twofa.ejs', { ...base, method: 'email', hasPasskeys: false, recoveryAllowed: false });
  assert.doesNotMatch(email, /passkey/i);
  assert.ok(!email.includes(SCRIPT_TAG));
});

test('the reset page keeps the email code and adds a passkey second factor', async () => {
  const base = { title: 'Choose a new password', token: 'tok_en-1', method: 'totp', error: null };
  const plain = await render('auth/password-reset.ejs', base);
  assert.doesNotMatch(plain, /passkey/i);
  assertNoInlineCode(plain, 'password-reset');

  const full = await render('auth/password-reset.ejs', { ...base, hasPasskeys: true });
  const form = /<form method="post" action="\/forgot-password\/tok_en-1"[\s\S]*?<\/form>/.exec(full)?.[0];
  assert.ok(form, 'the reset form is present');
  assert.match(form, /<input type="hidden" name="passkey_assertion" value="">/, 'the assertion travels in the existing form');
  assert.match(form, /name="email_code"[^>]*required/, 'the email code is still required');
  assert.match(form, /name="second_factor"[^>]*data-passkey-optional/);
  assert.match(form, /data-passkey-options="\/forgot-password\/tok_en-1\/passkey\/options"/);
  assert.match(form, /<button type="button"[^>]*data-passkey-mode="authenticate"/);
  assert.ok(full.includes(SCRIPT_TAG));
  assert.ok(passkeyElementsHidden(full));
  assertNoInlineCode(full, 'password-reset');
});

test('the reauth page offers a separate passkey form with the session token', async () => {
  const base = { title: 'Confirm it is you', method: 'totp', error: null, next: '/account/security', csrfToken: 'csrf-1', user: { id: 'u1', staff_role: 'none' } };
  const plain = await render('account/reauth.ejs', base);
  assert.doesNotMatch(plain, /passkey/i);
  assertNoInlineCode(plain, 'reauth');

  const full = await render('account/reauth.ejs', { ...base, hasPasskeys: true });
  const form = /<form method="post" action="\/account\/reauth" data-passkey hidden>[\s\S]*?<\/form>/.exec(full)?.[0];
  assert.ok(form, 'the passkey form is separate and hidden');
  assert.match(form, /name="_csrf" value="csrf-1"/);
  assert.match(form, /name="next" value="\/account\/security"/);
  assert.match(form, /name="passkey_assertion" value=""/);
  assert.match(form, /data-csrf="csrf-1"/);
  assert.match(form, /data-passkey-options="\/account\/reauth\/passkey\/options"/);
  assert.doesNotMatch(form, /name="password"/);
  assert.match(full, /name="password" type="password"/, 'the password form is still offered');
  assert.ok(full.includes(SCRIPT_TAG));
  assertNoInlineCode(full, 'reauth');

  const email = await render('account/reauth.ejs', { ...base, method: 'email', hasPasskeys: true });
  assert.match(email, /recovery code/i, 'email users with passkeys may use recovery codes');
});

const securityBase = {
  title: 'Security', method: 'email', error: null, step: 'overview', csrfToken: 'csrf-2',
  user: { id: 'u1', staff_role: 'none' },
  sessions: [{ manageId: 'm1', current: true, createdAt: '2026-01-01T00:00:00.000Z', lastSeenAt: '2026-01-02T00:00:00.000Z' }],
  recoveryCodeCount: 0,
};

test('the security page renders unchanged without passkey locals', async () => {
  const html = await render('account/security.ejs', securityBase);
  assert.doesNotMatch(html, /passkey/i);
  assert.doesNotMatch(html, /REPLACE RECOVERY CODES/, 'email users without passkeys cannot regenerate codes');
  assertNoInlineCode(html, 'security');
  const totp = await render('account/security.ejs', { ...securityBase, method: 'totp', recoveryCodeCount: 4 });
  assert.match(totp, /Type REPLACE RECOVERY CODES/);
  assert.match(totp, /4 unused recovery codes remain/);
  assert.match(totp, /removes the authenticator secret and every recovery code/);
  const confirm = await render('account/security.ejs', { title: 'Security', method: 'email', error: null, step: 'confirm', qr: 'data:image/png;base64,AA', secret: 'ABC', csrfToken: 'c' });
  assert.match(confirm, /Scan and confirm/);
});

test('the security page lists passkeys and manages them', async () => {
  const passkeys = [
    { id: 'pk_1', name: 'Laptop <b>', createdAt: Date.UTC(2026, 0, 1), lastUsedAt: null, backedUp: false, deviceType: 'singleDevice' },
    { id: 'pk_2', name: 'Phone', createdAt: Date.UTC(2026, 1, 1), lastUsedAt: Date.UTC(2026, 2, 1), backedUp: true, deviceType: 'multiDevice' },
  ];
  const html = await render('account/security.ejs', {
    ...securityBase, passkeys, passwordLoginDisabled: false, canEnablePasskeyOnly: true, passkeyRequired: false,
    canRegenerateRecoveryCodes: true, recoveryCodeCount: 10,
  });
  assert.match(html, /Laptop &lt;b&gt;/, 'names are escaped');
  assert.doesNotMatch(html, /Laptop <b>/);
  assert.match(html, /This device only/);
  assert.match(html, /Synced/);
  assert.match(html, /2026-01-01T00:00:00\.000Z/);
  assert.match(html, /last used never/);
  assert.match(html, /2026-03-01T00:00:00\.000Z/);
  for (const id of ['pk_1', 'pk_2']) {
    assert.match(html, new RegExp(`<form method="post" action="/account/security/passkeys/${id}/rename"[^>]*>\\s*<input type="hidden" name="_csrf" value="csrf-2">`));
    assert.match(html, new RegExp(`<form method="post" action="/account/security/passkeys/${id}/delete">\\s*<input type="hidden" name="_csrf" value="csrf-2">`));
  }
  const add = /<form method="post" action="\/account\/security\/passkeys" data-passkey hidden>[\s\S]*?<\/form>/.exec(html)?.[0];
  assert.ok(add, 'the add form is hidden until JavaScript reveals it');
  assert.match(add, /name="_csrf" value="csrf-2"/);
  assert.match(add, /name="passkey_attestation" value=""/);
  assert.match(add, /name="name" maxlength="64"/);
  assert.match(add, /data-passkey-mode="register" data-passkey-options="\/account\/security\/passkeys\/options" data-passkey-field="passkey_attestation" data-csrf="csrf-2"/);
  const enable = /<form method="post" action="\/account\/security\/passkey-only">[\s\S]*?<\/form>/.exec(html)?.[0];
  assert.match(enable, /name="_csrf" value="csrf-2"/);
  assert.match(enable, /name="action" value="enable"/);
  assert.ok(enable.includes('Type USE PASSKEYS ONLY'));
  assert.ok(enable.includes('name="confirm"'));
  assert.ok(enable.includes('placeholder="USE PASSKEYS ONLY"'));
  assert.match(html, /Type REPLACE RECOVERY CODES/, 'passkey users can replace recovery codes');
  assert.match(html, /<h2>Recovery codes<\/h2>/);
  assert.ok(html.includes(SCRIPT_TAG));
  assert.doesNotMatch(html, /Staff accounts must have a passkey/);
  assertNoInlineCode(html, 'security');
});

test('the security page explains passkey-only requirements, shows the off switch and the staff banner', async () => {
  const missing = await render('account/security.ejs', {
    ...securityBase, passkeys: [], passwordLoginDisabled: false, canEnablePasskeyOnly: false, passkeyRequired: true, canRegenerateRecoveryCodes: false,
  });
  assert.match(missing, /You have no passkeys yet/);
  assert.match(missing, /Add a passkey first/);
  assert.match(missing, /You need unused recovery codes/);
  assert.doesNotMatch(missing, /USE PASSKEYS ONLY/);
  assert.match(missing, /<p role="alert" class="warning">Staff accounts must have a passkey/);

  const on = await render('account/security.ejs', {
    ...securityBase, method: 'totp', recoveryCodeCount: 3,
    passkeys: [{ id: 'pk_1', name: 'Key', createdAt: 0, lastUsedAt: null, backedUp: false, deviceType: 'singleDevice' }],
    passwordLoginDisabled: true, canEnablePasskeyOnly: true, passkeyRequired: false, canRegenerateRecoveryCodes: true,
  });
  assert.match(on, /Passkey-only sign-in is <strong>on<\/strong>/);
  assert.match(on, /name="action" value="disable"/);
  assert.doesNotMatch(on, /name="action" value="enable"/);
  assert.match(on, /Your recovery codes stay/, 'TOTP removal keeps codes when passkeys exist');

  const confirm = await render('account/security.ejs', {
    title: 'Security', method: 'email', error: null, step: 'confirm', qr: 'data:image/png;base64,AA', secret: 'ABC', csrfToken: 'c',
    passkeys: [], passwordLoginDisabled: false, canEnablePasskeyOnly: false, passkeyRequired: true, canRegenerateRecoveryCodes: false,
  });
  assert.match(confirm, /Staff accounts must have a passkey/);
  assert.ok(!confirm.includes(SCRIPT_TAG));
});

test('recovery codes explain their passkey role in the passkey context', async () => {
  const codes = ['abcd-1234', 'ef01-5678'];
  const totp = await render('account/recovery-codes.ejs', { title: 'Recovery codes', codes });
  assert.match(totp, /if you lose your authenticator/);
  assert.match(totp, /href="\/dashboard">I have saved these codes/);
  const passkey = await render('account/recovery-codes.ejs', { title: 'Recovery codes', codes, context: 'passkey' });
  assert.match(passkey, /Your passkey was added/);
  assert.match(passkey, /passkey-only sign-in/);
  assert.match(passkey, /<code>abcd-1234<\/code>/);
  assert.match(passkey, /href="\/account\/security">I have saved these codes/);
  assertNoInlineCode(passkey, 'recovery-codes');
});
