import './setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateRegistrationOptions, verifyRegistrationResponse, generateAuthenticationOptions, verifyAuthenticationResponse } from '@simplewebauthn/server';
import { isoBase64URL } from '@simplewebauthn/server/helpers';
import {
  CHALLENGE_COOKIE,
  CHALLENGE_TTL_MS,
  PURPOSES,
  MAX_FIELD_BYTES,
  WebAuthnError,
  rpConfig,
  parseCeremonyField,
  cleanupStatements,
} from '../src/auth/webauthn.js';
import { issuerName, otpauthUrl } from '../src/auth/totp.js';
import { POLICIES } from '../src/ratelimit.js';
import { createSoftAuthenticator } from './helpers/soft-authenticator.js';
const ORIGIN = 'https://test.example.com';
const RP_ID = 'test.example.com';
test('constants match the contract', () => {
  assert.equal(CHALLENGE_COOKIE, 'np_wa');
  assert.equal(CHALLENGE_TTL_MS, 10 * 60 * 1000);
  assert.deepEqual(PURPOSES, ['register', 'login', 'second_factor', 'reauth', 'reset']);
  assert.equal(MAX_FIELD_BYTES, 16384);
  const err = new WebAuthnError('challenge_invalid');
  assert.ok(err instanceof Error);
  assert.equal(err.code, 'challenge_invalid');
});
test('rpConfig comes from BASE_URL and never from a request', () => {
  const req = { headers: { host: 'evil.example', origin: 'https://evil.example', 'x-forwarded-host': 'evil.example' }, hostname: 'evil.example' };
  const cfg = rpConfig(req);
  assert.deepEqual(cfg, { rpID: RP_ID, rpName: issuerName(), origin: ORIGIN });
  assert.equal(rpConfig.length, 0, 'rpConfig accepts no request');
});
test('issuerName is what otpauthUrl already used', () => {
  assert.equal(issuerName(), 'test.example.com');
  const url = otpauthUrl('ABCDEFGH', 'person@example.com');
  assert.equal(url, 'otpauth://totp/test.example.com:person%40example.com?secret=ABCDEFGH&issuer=test.example.com&algorithm=SHA1&digits=6&period=30');
});
test('passkey rate-limit policies exist', () => {
  const MIN = 60 * 1000;
  assert.deepEqual(POLICIES.passkey_options_ip, { max: 30, window: 15 * MIN });
  assert.deepEqual(POLICIES.passkey_login_ip, { max: 10, window: 15 * MIN });
  assert.deepEqual(POLICIES.passkey_options_user, { max: 30, window: 15 * MIN });
  assert.deepEqual(POLICIES.passkey_manage, { max: 20, window: 60 * MIN });
});
test('parseCeremonyField accepts only bounded JSON credential objects', () => {
  const ok = { id: 'abc', rawId: 'abc', type: 'public-key', response: { clientDataJSON: 'x' } };
  assert.deepEqual(parseCeremonyField(JSON.stringify(ok)), ok);
  assert.equal(parseCeremonyField(undefined), null);
  assert.equal(parseCeremonyField(null), null);
  assert.equal(parseCeremonyField(''), null);
  assert.equal(parseCeremonyField(42), null);
  assert.equal(parseCeremonyField(['{}']), null);
  assert.equal(parseCeremonyField('{not json'), null);
  assert.equal(parseCeremonyField('[]'), null);
  assert.equal(parseCeremonyField('"str"'), null);
  assert.equal(parseCeremonyField(JSON.stringify({ id: 1, response: {} })), null);
  assert.equal(parseCeremonyField(JSON.stringify({ id: 'a' })), null);
  assert.equal(parseCeremonyField(JSON.stringify({ id: 'a', response: 'x' })), null);
  assert.equal(parseCeremonyField(JSON.stringify({ id: 'a', response: [] })), null);
  const big = JSON.stringify({ id: 'a', response: { pad: 'x'.repeat(MAX_FIELD_BYTES) } });
  assert.equal(parseCeremonyField(big), null);
  const edge = { id: 'a', response: { pad: '' } };
  edge.response.pad = 'x'.repeat(MAX_FIELD_BYTES - JSON.stringify(edge).length);
  assert.equal(JSON.stringify(edge).length, MAX_FIELD_BYTES);
  assert.ok(parseCeremonyField(JSON.stringify(edge)));
  const multibyte = JSON.stringify({ id: 'a', response: { pad: '\u00e9'.repeat(MAX_FIELD_BYTES / 2) } });
  assert.ok(multibyte.length < MAX_FIELD_BYTES * 2);
  assert.equal(parseCeremonyField(multibyte), null, 'the limit counts bytes, not characters');
});
test('cleanupStatements returns batchable statements', () => {
  assert.deepEqual(cleanupStatements('u1'), [{ sql: 'DELETE FROM webauthn_challenges WHERE user_id = ?', params: ['u1'] }]);
  const all = cleanupStatements('u1', { credentials: true });
  assert.equal(all.length, 4);
  assert.deepEqual(all.map((s) => s.params), [['u1'], ['u1'], ['u1'], ['u1', 'u1', 'u1']]);
  assert.match(all[1].sql, /DELETE FROM webauthn_credentials WHERE user_id = \?/);
  assert.match(all[2].sql, /UPDATE users SET password_login_disabled = 0 WHERE id = \?/);
  assert.match(all[3].sql, /DELETE FROM recovery_codes WHERE user_id = \?/);
  assert.match(all[3].sql, /twofa_method <> 'totp'/);
});
async function softRegister(auth, overrides) {
  const options = await generateRegistrationOptions({
    rpName: 'test', rpID: RP_ID, userName: 'a@example.com', userID: isoBase64URL.toBuffer('dXNlcmhhbmRsZQ'),
    attestationType: 'none', authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
  });
  const response = auth.register(options, overrides);
  return { options, response };
}
test('the soft authenticator produces responses the library accepts', async () => {
  const auth = createSoftAuthenticator({ origin: ORIGIN, rpID: RP_ID, backupEligible: true, backupState: true });
  const { options, response } = await softRegister(auth);
  const reg = await verifyRegistrationResponse({ response, expectedChallenge: options.challenge, expectedOrigin: ORIGIN, expectedRPID: RP_ID, requireUserVerification: true });
  assert.equal(reg.verified, true);
  assert.equal(reg.registrationInfo.credential.id, response.id);
  assert.equal(reg.registrationInfo.credentialDeviceType, 'multiDevice');
  assert.equal(reg.registrationInfo.credentialBackedUp, true);
  const credential = { id: reg.registrationInfo.credential.id, publicKey: reg.registrationInfo.credential.publicKey, counter: 0 };
  const authOptions = await generateAuthenticationOptions({ rpID: RP_ID, allowCredentials: [], userVerification: 'required' });
  const assertion = auth.assert(authOptions);
  assert.equal(assertion.response.userHandle, 'dXNlcmhhbmRsZQ');
  const result = await verifyAuthenticationResponse({ response: assertion, expectedChallenge: authOptions.challenge, expectedOrigin: ORIGIN, expectedRPID: RP_ID, credential, requireUserVerification: true });
  assert.equal(result.verified, true);
  assert.equal(result.authenticationInfo.newCounter, 1);
  auth.setCounter(response.id, 41);
  const next = auth.assert(authOptions);
  const again = await verifyAuthenticationResponse({ response: next, expectedChallenge: authOptions.challenge, expectedOrigin: ORIGIN, expectedRPID: RP_ID, credential, requireUserVerification: true });
  assert.equal(again.authenticationInfo.newCounter, 42);
});
test('the soft authenticator can be told to misbehave', async () => {
  const auth = createSoftAuthenticator({ origin: ORIGIN, rpID: RP_ID });
  const verify = (options, response) => verifyRegistrationResponse({ response, expectedChallenge: options.challenge, expectedOrigin: ORIGIN, expectedRPID: RP_ID, requireUserVerification: true });
  let attempt = await softRegister(auth, { uv: false });
  await assert.rejects(verify(attempt.options, attempt.response), /verif/i);
  attempt = await softRegister(auth, { origin: 'https://evil.example' });
  await assert.rejects(verify(attempt.options, attempt.response), /origin/i);
  attempt = await softRegister(auth, { rpID: 'evil.example' });
  await assert.rejects(verify(attempt.options, attempt.response), /RP ID/i);
  const excluded = await generateRegistrationOptions({
    rpName: 'test', rpID: RP_ID, userName: 'a@example.com', excludeCredentials: [{ id: attempt.response.id }],
  });
  assert.throws(() => auth.register(excluded), /InvalidStateError/);
});
