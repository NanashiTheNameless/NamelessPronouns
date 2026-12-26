import { randomBytes } from 'node:crypto';
import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} from '@simplewebauthn/server';
import { COSEALG, isoBase64URL } from '@simplewebauthn/server/helpers';
import db from '../db/index.js';
import config from '../config.js';
import { newId } from '../util/ids.js';
import { keyedHash, safeEqual } from '../util/crypto.js';
import { signJson, unsignJson, cookieOptions } from '../util/cookies.js';
import { record as auditRecord } from '../audit.js';
import { issuerName } from './totp.js';
export const CHALLENGE_COOKIE = 'np_wa';
export const CHALLENGE_TTL_MS = 10 * 60 * 1000;
export const PURPOSES = ['register', 'login', 'second_factor', 'reauth', 'reset'];
export const MAX_FIELD_BYTES = 16384;
// Some password managers create EdDSA or ML-DSA passkeys that they cannot sign
// in with, so offer only algorithms with broad support.
const REGISTRATION_ALGORITHMS = [COSEALG.ES256, COSEALG.RS256];
const AUTH_PURPOSES = ['login', 'second_factor', 'reauth', 'reset'];
const TRANSPORTS = new Set(['ble', 'cable', 'hybrid', 'internal', 'nfc', 'smart-card', 'usb']);
export class WebAuthnError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = 'WebAuthnError';
    this.code = code;
  }
}
export function rpConfig() {
  const url = new URL(config.BASE_URL);
  return { rpID: url.hostname, rpName: issuerName(), origin: url.origin };
}
export function parseCeremonyField(raw) {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  if (Buffer.byteLength(raw, 'utf8') > MAX_FIELD_BYTES) return null;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  if (typeof parsed.id !== 'string' || !parsed.response || typeof parsed.response !== 'object' || Array.isArray(parsed.response)) return null;
  return parsed;
}
function parseTransports(value) {
  if (!value) return undefined;
  try {
    const list = JSON.parse(value);
    if (!Array.isArray(list)) return undefined;
    const clean = list.filter((t) => typeof t === 'string' && TRANSPORTS.has(t));
    return clean.length ? clean : undefined;
  } catch {
    return undefined;
  }
}
function serializeTransports(list) {
  if (!Array.isArray(list)) return null;
  const clean = [...new Set(list.filter((t) => typeof t === 'string' && TRANSPORTS.has(t)))];
  return clean.length ? JSON.stringify(clean) : null;
}
function cleanName(name) {
  const trimmed = String(name ?? '').trim();
  if (trimmed.length < 1 || trimmed.length > 64) return null;
  return trimmed;
}
export async function ensureUserHandle(userId) {
  const handle = randomBytes(32).toString('base64url');
  await db.query('UPDATE users SET webauthn_user_handle = ? WHERE id = ? AND webauthn_user_handle IS NULL', [handle, userId]);
  const { rows } = await db.query('SELECT webauthn_user_handle FROM users WHERE id = ?', [userId]);
  const stored = rows[0]?.webauthn_user_handle;
  if (!stored) throw new Error('User not found');
  return stored;
}
export async function listCredentials(userId) {
  const { rows } = await db.query(
    `SELECT id, name, created_at, last_used_at, backed_up, device_type
       FROM webauthn_credentials WHERE user_id = ? ORDER BY created_at, id`,
    [userId],
  );
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    createdAt: Number(row.created_at),
    lastUsedAt: row.last_used_at == null ? null : Number(row.last_used_at),
    backedUp: Number(row.backed_up) === 1,
    deviceType: row.device_type,
  }));
}
export async function countCredentials(userId) {
  const { rows } = await db.query('SELECT COUNT(*) AS c FROM webauthn_credentials WHERE user_id = ?', [userId]);
  return Number(rows[0]?.c ?? 0);
}
async function credentialDescriptors(userId) {
  const { rows } = await db.query(
    'SELECT credential_id, transports FROM webauthn_credentials WHERE user_id = ? ORDER BY created_at, id',
    [userId],
  );
  return rows.map((row) => {
    const transports = parseTransports(row.transports);
    return transports ? { id: row.credential_id, transports } : { id: row.credential_id };
  });
}
async function createChallenge(res, { purpose, challenge, userId = null, sessionId = null, now }) {
  const id = newId();
  await db.query(
    `INSERT INTO webauthn_challenges (id, purpose, user_id, session_id, challenge_hash, used, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
    [id, purpose, userId, sessionId, keyedHash(challenge), now + CHALLENGE_TTL_MS, now],
  );
  res.cookie(CHALLENGE_COOKIE, signJson(config.COOKIE_SECRET, { cid: id, p: purpose }), cookieOptions(CHALLENGE_TTL_MS));
  return id;
}
async function consumeChallenge(req, res, { purpose, userId = null, sessionId = null, now }) {
  const raw = req.cookies?.[CHALLENGE_COOKIE];
  res.clearCookie(CHALLENGE_COOKIE, cookieOptions(0));
  const cookie = raw ? unsignJson(config.COOKIE_SECRET, raw) : null;
  if (!cookie || typeof cookie.cid !== 'string' || cookie.p !== purpose) throw new WebAuthnError('challenge_invalid');
  const params = [cookie.cid, purpose, now];
  let userClause = 'user_id IS NULL';
  if (userId != null) {
    userClause = 'user_id = ?';
    params.push(userId);
  }
  let sessionClause = 'session_id IS NULL';
  if (sessionId != null) {
    sessionClause = 'session_id = ?';
    params.push(sessionId);
  }
  const { rows } = await db.query(
    `UPDATE webauthn_challenges SET used = 1
      WHERE id = ? AND purpose = ? AND used = 0 AND expires_at > ? AND ${userClause} AND ${sessionClause}
      RETURNING challenge_hash`,
    params,
  );
  if (rows.length === 0) throw new WebAuthnError('challenge_invalid');
  return rows[0].challenge_hash;
}
function challengeMatcher(hash) {
  return (challenge) => safeEqual(keyedHash(challenge), hash);
}
export async function registrationOptions(res, { user, sessionId, now = Date.now() }) {
  const { rpID, rpName } = rpConfig();
  const handle = await ensureUserHandle(user.id);
  const options = await generateRegistrationOptions({
    rpName,
    rpID,
    userName: user.email,
    userDisplayName: user.email,
    userID: isoBase64URL.toBuffer(handle),
    attestationType: 'none',
    supportedAlgorithmIDs: REGISTRATION_ALGORITHMS,
    excludeCredentials: await credentialDescriptors(user.id),
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
  });
  await createChallenge(res, { purpose: 'register', challenge: options.challenge, userId: user.id, sessionId, now });
  return options;
}
function isUniqueViolation(err) {
  return err?.code === '23505' || /UNIQUE constraint failed/i.test(String(err?.message || ''));
}
export async function verifyRegistration(req, res, { user, sessionId, response, name, now = Date.now() }) {
  const hash = await consumeChallenge(req, res, { purpose: 'register', userId: user.id, sessionId, now });
  if (!response || typeof response !== 'object') throw new WebAuthnError('verification_failed');
  const { rpID, origin } = rpConfig();
  let verification;
  try {
    verification = await verifyRegistrationResponse({
      response,
      expectedChallenge: challengeMatcher(hash),
      expectedOrigin: origin,
      expectedRPID: rpID,
      requireUserVerification: true,
      supportedAlgorithmIDs: REGISTRATION_ALGORITHMS,
    });
  } catch {
    throw new WebAuthnError('verification_failed');
  }
  if (!verification?.verified || !verification.registrationInfo) throw new WebAuthnError('verification_failed');
  const info = verification.registrationInfo;
  const credentialId = info.credential.id;
  const existing = await db.query('SELECT id FROM webauthn_credentials WHERE credential_id = ?', [credentialId]);
  if (existing.rows.length > 0) throw new WebAuthnError('duplicate_credential');
  const id = newId();
  const finalName = cleanName(name) || 'Passkey';
  try {
    await db.query(
      `INSERT INTO webauthn_credentials (id, user_id, credential_id, public_key, sign_count, transports, backed_up, device_type, name, created_at, last_used_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      [
        id,
        user.id,
        credentialId,
        isoBase64URL.fromBuffer(info.credential.publicKey),
        Number(info.credential.counter) || 0,
        serializeTransports(info.credential.transports ?? response.response?.transports),
        info.credentialBackedUp ? 1 : 0,
        info.credentialDeviceType === 'multiDevice' ? 'multiDevice' : 'singleDevice',
        finalName,
        now,
      ],
    );
  } catch (err) {
    if (isUniqueViolation(err)) throw new WebAuthnError('duplicate_credential');
    throw err;
  }
  return { id, name: finalName };
}
export async function authenticationOptions(res, { purpose, userId = null, sessionId = null, now = Date.now() }) {
  if (!AUTH_PURPOSES.includes(purpose)) throw new Error(`Unsupported passkey purpose: ${purpose}`);
  if (purpose !== 'login' && !userId) throw new Error(`Passkey purpose ${purpose} requires a user`);
  if (purpose === 'reauth' && !sessionId) throw new Error('Passkey reauth requires a session');
  const { rpID } = rpConfig();
  let allowCredentials = [];
  if (purpose !== 'login') {
    allowCredentials = await credentialDescriptors(userId);
    if (allowCredentials.length === 0) throw new WebAuthnError('no_credentials');
  }
  const options = await generateAuthenticationOptions({ rpID, allowCredentials, userVerification: 'required' });
  await createChallenge(res, {
    purpose,
    challenge: options.challenge,
    userId: purpose === 'login' ? null : userId,
    sessionId: purpose === 'reauth' ? sessionId : null,
    now,
  });
  return options;
}
export async function verifyAuthentication(req, res, { purpose, response, userId = null, sessionId = null, ipHash = null, now = Date.now() }) {
  if (!AUTH_PURPOSES.includes(purpose)) throw new WebAuthnError('challenge_invalid');
  const hash = await consumeChallenge(req, res, {
    purpose,
    userId: purpose === 'login' ? null : userId,
    sessionId: purpose === 'reauth' ? sessionId : null,
    now,
  });
  if (purpose !== 'login' && !userId) throw new WebAuthnError('challenge_invalid');
  if (!response || typeof response !== 'object' || typeof response.id !== 'string' || !response.id) {
    throw new WebAuthnError('unknown_credential');
  }
  const { rows } = await db.query(
    `SELECT c.id, c.user_id, c.credential_id, c.public_key, c.sign_count, c.transports, u.webauthn_user_handle
       FROM webauthn_credentials c JOIN users u ON u.id = c.user_id
      WHERE c.credential_id = ?`,
    [response.id],
  );
  const cred = rows[0];
  if (!cred) throw new WebAuthnError('unknown_credential');
  if (userId != null && cred.user_id !== userId) throw new WebAuthnError('unknown_credential');
  if (purpose === 'login') {
    const userHandle = response.response?.userHandle;
    if (typeof userHandle !== 'string' || !cred.webauthn_user_handle || !safeEqual(userHandle, cred.webauthn_user_handle)) {
      throw new WebAuthnError('verification_failed');
    }
  }
  const { rpID, origin } = rpConfig();
  const stored = Number(cred.sign_count) || 0;
  let verification;
  try {
    verification = await verifyAuthenticationResponse({
      response,
      expectedChallenge: challengeMatcher(hash),
      expectedOrigin: origin,
      expectedRPID: rpID,
      requireUserVerification: true,
      credential: {
        id: cred.credential_id,
        publicKey: isoBase64URL.toBuffer(cred.public_key),
        counter: 0,
        transports: parseTransports(cred.transports),
      },
    });
  } catch {
    throw new WebAuthnError('verification_failed');
  }
  if (!verification?.verified) throw new WebAuthnError('verification_failed');
  const received = Number(verification.authenticationInfo.newCounter) || 0;
  let counterAnomaly = false;
  if (received > stored) {
    await db.query(
      'UPDATE webauthn_credentials SET sign_count = ? WHERE id = ? AND sign_count < ?',
      [received, cred.id, received],
    );
  } else if (stored > 0) {
    counterAnomaly = true;
    await auditRecord({
      type: 'passkey.counter_anomaly',
      subjectUserId: cred.user_id,
      target: cred.id,
      ipHash,
      detail: { stored, received },
    });
  }
  await db.query('UPDATE webauthn_credentials SET last_used_at = ? WHERE id = ?', [now, cred.id]);
  return { userId: cred.user_id, credentialRowId: cred.id, counterAnomaly };
}
export async function renameCredential(userId, id, name) {
  const clean = cleanName(name);
  if (!clean) return false;
  const { rows } = await db.query(
    'UPDATE webauthn_credentials SET name = ? WHERE id = ? AND user_id = ? RETURNING id',
    [clean, id, userId],
  );
  return rows.length > 0;
}
function orphanedRecoveryCodesStatement(userId) {
  return {
    sql: `DELETE FROM recovery_codes WHERE user_id = ?
            AND NOT EXISTS (SELECT 1 FROM webauthn_credentials WHERE user_id = ?)
            AND EXISTS (SELECT 1 FROM users WHERE id = ? AND twofa_method <> 'totp')`,
    params: [userId, userId, userId],
  };
}
export async function deleteCredential(userId, id, { now = Date.now() } = {}) {
  const results = await db.batch([
    { sql: 'UPDATE users SET updated_at = ? WHERE id = ?', params: [now, userId] },
    {
      sql: `DELETE FROM webauthn_credentials WHERE id = ? AND user_id = ? AND (
              (SELECT password_login_disabled FROM users WHERE id = ?) = 0
              OR (SELECT COUNT(*) FROM webauthn_credentials WHERE user_id = ?) > 1) RETURNING id`,
      params: [id, userId, userId, userId],
    },
    orphanedRecoveryCodesStatement(userId),
  ]);
  if (results[1].rows.length > 0) return 'deleted';
  const { rows } = await db.query('SELECT id FROM webauthn_credentials WHERE id = ? AND user_id = ?', [id, userId]);
  return rows.length > 0 ? 'last_passkey_only' : 'not_found';
}
export async function setPasswordLoginDisabled(userId, enabled, { now = Date.now() } = {}) {
  if (!enabled) {
    await db.query('UPDATE users SET password_login_disabled = 0, updated_at = ? WHERE id = ?', [now, userId]);
    return 'ok';
  }
  const results = await db.batch([
    { sql: 'UPDATE users SET updated_at = ? WHERE id = ?', params: [now, userId] },
    {
      sql: `UPDATE users SET password_login_disabled = 1 WHERE id = ?
              AND EXISTS (SELECT 1 FROM webauthn_credentials WHERE user_id = ?)
              AND EXISTS (SELECT 1 FROM recovery_codes WHERE user_id = ? AND used_at IS NULL) RETURNING id`,
      params: [userId, userId, userId],
    },
    {
      sql: `DELETE FROM login_challenges WHERE user_id = ?
              AND EXISTS (SELECT 1 FROM users WHERE id = ? AND password_login_disabled = 1)`,
      params: [userId, userId],
    },
  ]);
  return results[1].rows.length > 0 ? 'ok' : 'requirements_not_met';
}
export function cleanupStatements(userId, { credentials = false } = {}) {
  const statements = [{ sql: 'DELETE FROM webauthn_challenges WHERE user_id = ?', params: [userId] }];
  if (credentials) {
    statements.push(
      { sql: 'DELETE FROM webauthn_credentials WHERE user_id = ?', params: [userId] },
      { sql: 'UPDATE users SET password_login_disabled = 0 WHERE id = ?', params: [userId] },
      orphanedRecoveryCodesStatement(userId),
    );
  }
  return statements;
}
