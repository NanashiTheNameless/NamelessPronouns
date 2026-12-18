import assert from 'node:assert/strict';
import { sha, solveChallenge } from 'altcha/lib';
import { createPrivateDatabase } from './private-db.js';
const SOURCE_DB_URL = process.env.NP_TEST_DATABASE_URL;
export const skip = !SOURCE_DB_URL;
const privateDb = SOURCE_DB_URL ? await createPrivateDatabase(SOURCE_DB_URL, 'h') : null;
const DB_URL = privateDb ? privateDb.url : null;
let migrated = false;
let dropped = false;
async function dropPrivateDb() {
  if (!privateDb || dropped) return;
  dropped = true;
  if (db) await db.close().catch(() => {});
  await privateDb.drop().catch(() => {});
}
if (privateDb) process.once('beforeExit', () => { dropPrivateDb(); });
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
export let server, base, db, outbox, ratelimit;
async function database() {
  if (!db) db = (await import('../../src/db/index.js')).default;
  if (!migrated) {
    await (await import('../../src/db/migrate.js')).migrate({ log: () => {} });
    migrated = true;
  }
  return db;
}
export function jar() {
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
    get(name) {
      return store.get(name);
    },
    set(name, value) {
      store.set(name, value);
    },
    delete(name) {
      store.delete(name);
    },
  };
}
export async function get(path, cookies) {
  const res = await fetch(`${base}${path}`, { headers: cookies ? { cookie: cookies.header() } : {}, redirect: 'manual' });
  if (cookies) cookies.absorb(res);
  return res;
}
export async function post(path, body, cookies) {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...(cookies ? { cookie: cookies.header() } : {}) },
    body: new URLSearchParams(body).toString(),
    redirect: 'manual',
  });
  if (cookies) cookies.absorb(res);
  return res;
}
export async function postJson(cookies, path, body = {}, { csrf, headers = {} } = {}) {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(cookies ? { cookie: cookies.header() } : {}),
      ...(csrf ? { 'x-csrf-token': csrf } : {}),
      ...headers,
    },
    body: JSON.stringify(body),
    redirect: 'manual',
  });
  if (cookies) cookies.absorb(res);
  return res;
}
export function csrfFrom(html) {
  return /name="_csrf" value="([^"]+)"/.exec(html)?.[1];
}
const ALTCHA_FORM_ENDPOINTS = { '/signup': 'signup', '/login': 'login', '/forgot-password': 'forgot_password' };
export async function solveAltcha(html) {
  const action = Object.keys(ALTCHA_FORM_ENDPOINTS).find((path) => html.includes(`action="${path}"`));
  assert.ok(action, 'the page carries a form that needs a challenge');
  const res = await get(`/altcha/challenge?for=${ALTCHA_FORM_ENDPOINTS[action]}`);
  assert.equal(res.status, 200);
  const challenge = await res.json();
  const solution = await solveChallenge({ challenge, deriveKey: sha.deriveKey });
  assert.ok(solution, 'proof of work solved');
  return Buffer.from(JSON.stringify({ challenge, solution })).toString('base64');
}
export async function insertUser({ email, password, status = 'approved', role = 'none' }) {
  const conn = await database();
  const { hashPassword } = await import('../../src/auth/password.js');
  const { newId } = await import('../../src/util/ids.js');
  const { hash, version } = await hashPassword(password);
  const now = Date.now();
  const id = newId();
  await conn.query(
    `INSERT INTO users (id, email, password_hash, password_hash_version, email_verified_at, signup_status, staff_role, twofa_method, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'email', ?, ?)`,
    [id, email, hash, version, now, status, role, now, now],
  );
  return id;
}
export async function acceptPoliciesSignedIn(cookies) {
  const page = await (await get('/consent', cookies)).text();
  const csrf = csrfFrom(page);
  if (!csrf) return;
  await post('/consent', { _csrf: csrf, policies: 'on', age18: 'on', next: '/' }, cookies);
}
export async function loginAs(cookies, email, password) {
  await get('/consent', cookies);
  await post('/consent', { policies: 'on', age18: 'on', next: '/' }, cookies);
  const res = await get('/login', cookies);
  const a = await solveAltcha(await res.text());
  outbox.length = 0;
  await post('/login', { email, password, altcha: a }, cookies);
  const codeMail = outbox.find((m) => m.to === email && /sign-in code/i.test(m.subject));
  const code = /code is:\s*(\d{6})/.exec(codeMail.text)[1];
  await post('/login/2fa', { code }, cookies);
  await acceptPoliciesSignedIn(cookies);
}
export async function freshen(cookies, email, password, next) {
  const res = await get(`/account/reauth?next=${encodeURIComponent(next)}`, cookies);
  const page = await res.text();
  const csrf = csrfFrom(page);
  const message = [...outbox].reverse().find((m) => m.to === email && /confirm a sensitive change/i.test(m.subject));
  const code = /code is:\s*(\d{6})/.exec(message.text)[1];
  await post('/account/reauth', { _csrf: csrf, password, code, next }, cookies);
}
export function uniqueSuffix() {
  return `${Date.now()}${Math.floor(Math.random() * 1000)}`;
}
export async function startApp() {
  const { createApp } = await import('../../src/server.js');
  await database();
  outbox = (await import('../../src/mail.js')).outbox;
  ratelimit = await import('../../src/ratelimit.js');
  ratelimit._reset();
  (await import('../../src/altcha.js'))._reset();
  const { rows } = await db.query('SELECT COUNT(*) AS c FROM users');
  if (Number(rows[0].c) === 0) {
    await insertUser({ email: `seed-${uniqueSuffix()}@seed.example`, password: 'seed-account-Passphrase1!', status: 'approved' });
  }
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  return { server, base, db, outbox, ratelimit };
}
export async function stopApp() {
  if (server) {
    const closing = new Promise((r) => server.close(r));
    server.closeAllConnections?.();
    await closing;
    server = null;
  }
  await dropPrivateDb();
}
