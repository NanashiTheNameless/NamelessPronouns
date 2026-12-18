import { createPrivateDatabase } from './private-db.js';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { resolveChromium, HEADLESS_FLAGS } from './chromium.js';

export const VIRTUAL_AUTHENTICATOR = Object.freeze({
  protocol: 'ctap2',
  transport: 'internal',
  hasResidentKey: true,
  hasUserVerification: true,
  isUserVerified: true,
  automaticPresenceSimulation: true,
});

export function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.unref();
    probe.once('error', reject);
    probe.listen(0, () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

function profileRoot(binary) {
  if (binary.includes('/snap/')) {
    const dir = path.join(os.homedir(), 'snap', 'chromium', 'common');
    mkdirSync(dir, { recursive: true });
    return dir;
  }
  return os.tmpdir();
}

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out after ${ms} ms: ${label}`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

class Connection {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Set();
    this.closed = false;
    socket.addEventListener('message', (event) => this.receive(event.data));
    socket.addEventListener('close', () => {
      this.closed = true;
      for (const { reject } of this.pending.values()) reject(new Error('CDP connection closed'));
      this.pending.clear();
    });
  }

  receive(data) {
    const message = JSON.parse(typeof data === 'string' ? data : Buffer.from(data).toString('utf8'));
    if (message.id !== undefined) {
      const entry = this.pending.get(message.id);
      if (!entry) return;
      this.pending.delete(message.id);
      if (message.error) entry.reject(new Error(`${entry.method}: ${message.error.message}${message.error.data ? ` (${message.error.data})` : ''}`));
      else entry.resolve(message.result);
      return;
    }
    for (const listener of [...this.listeners]) listener(message);
  }

  send(method, params = {}, sessionId, timeout = 30000) {
    if (this.closed) return Promise.reject(new Error('CDP connection closed'));
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    const result = new Promise((resolve, reject) => this.pending.set(id, { resolve, reject, method }));
    this.socket.send(JSON.stringify(payload));
    return withTimeout(result, timeout, method).finally(() => this.pending.delete(id));
  }

  listen(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  waitFor(predicate, timeout, label) {
    let stop;
    const promise = new Promise((resolve) => {
      stop = this.listen((message) => {
        if (predicate(message)) resolve(message);
      });
    });
    return withTimeout(promise, timeout, label).finally(() => stop());
  }
}

export class Page {
  constructor(browser, targetId, sessionId) {
    this.browser = browser;
    this.targetId = targetId;
    this.sessionId = sessionId;
    this.authenticatorId = null;
  }

  send(method, params = {}, timeout) {
    return this.browser.connection.send(method, params, this.sessionId, timeout);
  }

  event(method, predicate = () => true, timeout = 30000) {
    return this.browser.connection.waitFor(
      (message) => message.sessionId === this.sessionId && message.method === method && predicate(message.params),
      timeout,
      method,
    );
  }

  async evaluate(expression, { timeout = 30000 } = {}) {
    const result = await this.send('Runtime.evaluate', {
      expression, returnByValue: true, awaitPromise: true, userGesture: true,
    }, timeout);
    if (result.exceptionDetails) {
      const detail = result.exceptionDetails.exception?.description || result.exceptionDetails.text;
      throw new Error(`Evaluation failed: ${detail}`);
    }
    return result.result.value;
  }

  async navigation(action, { timeout = 30000 } = {}) {
    const loaded = this.event('Page.loadEventFired', () => true, timeout);
    loaded.catch(() => {});
    await action();
    try {
      await loaded;
    } catch (error) {
      const where = await this.snapshot().catch(() => '');
      throw new Error(`${error.message}; page: ${where}`);
    }
    return this.location();
  }

  goto(url, options) {
    return this.navigation(() => this.send('Page.navigate', { url }), options);
  }

  async location() {
    return this.evaluate('location.pathname + location.search');
  }

  async text(selector = 'body') {
    return this.evaluate(`(document.querySelector(${JSON.stringify(selector)})?.innerText || '')`);
  }

  async snapshot() {
    return this.evaluate("location.href + ' :: ' + (document.body ? document.body.innerText.replace(/\\s+/g, ' ').slice(0, 600) : '')");
  }

  async waitFor(expression, { timeout = 15000, interval = 100 } = {}) {
    const deadline = Date.now() + timeout;
    let last;
    while (Date.now() < deadline) {
      try {
        last = await this.evaluate(expression);
        if (last) return last;
      } catch (error) {
        last = error.message;
      }
      await new Promise((resolve) => setTimeout(resolve, interval));
    }
    const where = await this.snapshot().catch(() => '');
    throw new Error(`Timed out waiting for ${expression} (last ${JSON.stringify(last)}); page: ${where}`);
  }

  async fill(selector, value) {
    const ok = await this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      el.focus();
      el.value = ${JSON.stringify(value)};
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    if (!ok) throw new Error(`No element for ${selector}`);
  }

  async check(selector) {
    const ok = await this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      el.checked = true;
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    if (!ok) throw new Error(`No element for ${selector}`);
  }

  async click(selector) {
    const box = await this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      el.scrollIntoView({ block: 'center', inline: 'center' });
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return { hidden: true };
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    if (!box) throw new Error(`No element for ${selector}`);
    if (box.hidden) throw new Error(`Element ${selector} is not visible`);
    const base = { x: box.x, y: box.y, button: 'left', clickCount: 1 };
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y });
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...base });
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...base });
  }

  track(method) {
    const events = [];
    const stop = this.browser.connection.listen((message) => {
      if (message.sessionId === this.sessionId && message.method === method) events.push(message.params);
    });
    return { events, stop };
  }

  async addVirtualAuthenticator(options = VIRTUAL_AUTHENTICATOR) {
    await this.send('WebAuthn.enable', { enableUI: false });
    const { authenticatorId } = await this.send('WebAuthn.addVirtualAuthenticator', { options });
    this.authenticatorId = authenticatorId;
    return authenticatorId;
  }

  async credentials(authenticatorId = this.authenticatorId) {
    const { credentials } = await this.send('WebAuthn.getCredentials', { authenticatorId });
    return credentials;
  }

  async cookies(urls) {
    const { cookies } = await this.send('Network.getCookies', urls ? { urls } : {});
    return cookies;
  }

  async clearCookies() {
    await this.send('Network.clearBrowserCookies');
  }

  async close() {
    await this.browser.connection.send('Target.closeTarget', { targetId: this.targetId }).catch(() => {});
  }
}

export class Browser {
  constructor(child, connection, profileDir) {
    this.child = child;
    this.connection = connection;
    this.profileDir = profileDir;
    this.exited = new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) resolve();
      else child.once('exit', () => resolve());
    });
  }

  async newPage({ javascript = true } = {}) {
    const { targetId } = await this.connection.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await this.connection.send('Target.attachToTarget', { targetId, flatten: true });
    const page = new Page(this, targetId, sessionId);
    await page.send('Page.enable');
    await page.send('Runtime.enable');
    await page.send('Network.enable');
    await page.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    if (!javascript) await page.send('Emulation.setScriptExecutionDisabled', { value: true });
    return page;
  }

  async close() {
    try {
      if (!this.connection.closed) await this.connection.send('Browser.close', {}, undefined, 5000).catch(() => {});
      await withTimeout(this.exited, 10000, 'Chromium exit').catch(() => {
        this.child.kill('SIGKILL');
        return withTimeout(this.exited, 5000, 'Chromium kill').catch(() => {});
      });
    } finally {
      try {
        this.connection.socket.close();
      } catch {
      }
      removeProfile(this.profileDir);
    }
  }
}

function removeProfile(dir) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
    }
  }
}

export async function launchBrowser({ timeout = 60000 } = {}) {
  const binary = resolveChromium();
  if (!binary) return null;
  const profileDir = mkdtempSync(path.join(profileRoot(binary), 'np-e2e-'));
  const child = spawn(binary, [
    ...HEADLESS_FLAGS,
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--disable-extensions',
    '--password-store=basic',
    '--use-mock-keychain',
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  try {
    const endpoint = await withTimeout(new Promise((resolve, reject) => {
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf8');
        const match = /DevTools listening on (ws:\/\/\S+)/.exec(stderr);
        if (match) resolve(match[1]);
      });
      child.once('error', reject);
      child.once('exit', (code) => reject(new Error(`Chromium exited early with ${code}: ${stderr.slice(-2000)}`)));
    }), timeout, 'Chromium DevTools endpoint');
    child.stderr.removeAllListeners('data');
    child.stderr.resume();
    const socket = new WebSocket(endpoint);
    await withTimeout(new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', () => reject(new Error('CDP socket failed to open')), { once: true });
    }), timeout, 'CDP socket');
    return new Browser(child, new Connection(socket), profileDir);
  } catch (error) {
    child.kill('SIGKILL');
    removeProfile(profileDir);
    throw error;
  }
}

const secret = (s) => `${s}${'x'.repeat(Math.max(0, 32 - s.length))}`;

export async function startLocalhostApp(extraEnv = {}) {
  const sourceUrl = process.env.NP_TEST_DATABASE_URL;
  if (!sourceUrl) throw new Error('NP_TEST_DATABASE_URL is not set');
  const privateDb = await createPrivateDatabase(sourceUrl, 'b');
  try {
    return await bootApp(privateDb, extraEnv);
  } catch (error) {
    await privateDb.drop().catch(() => {});
    throw error;
  }
}

async function bootApp(privateDb, extraEnv) {
  const dbUrl = privateDb.url;
  const port = await freePort();
  const baseUrl = `http://localhost:${port}`;
  Object.assign(process.env, {
    NODE_ENV: 'test',
    BASE_URL: baseUrl,
    LEGACY_HOSTS: '',
    SECURE_COOKIES: 'false',
    BOT_IP_REFRESH_ENABLED: 'false',
    COOKIE_SECRET: secret('cookie-secret-'),
    POLICY_COOKIE_SECRET: secret('policy-secret-'),
    TOKEN_HASH_KEY: secret('token-hash-key-'),
    ALTCHA_HMAC_KEY: secret('altcha-hmac-key-'),
    ALTCHA_MAX_NUMBER: '4000',
    PASSWORD_PEPPER: '',
    TOTP_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
    CONTENT_FLAG_ENCRYPTION_KEY: Buffer.alloc(32, 9).toString('base64'),
    DB_BACKEND: 'postgres',
    DATABASE_URL: dbUrl,
    RESEND_API_KEY: 're_test_key',
    RESEND_FROM: 'Test <t@test.example.com>',
    ADMIN_NOTIFY_TO: 'Admin <admin@test.example.com>',
    ...extraEnv,
  });
  const config = (await import('../../src/config.js')).default;
  if (config.BASE_URL !== baseUrl || config.NODE_ENV !== 'test') {
    throw new Error('Configuration was frozen before the E2E environment was set');
  }
  const { createApp } = await import('../../src/server.js');
  const db = (await import('../../src/db/index.js')).default;
  await (await import('../../src/db/migrate.js')).migrate({ log: () => {} });
  const { outbox } = await import('../../src/mail.js');
  const ratelimit = await import('../../src/ratelimit.js');
  const altcha = await import('../../src/altcha.js');
  ratelimit._reset();
  altcha._reset();
  const server = createApp().listen(port);
  try {
    await new Promise((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });
  } catch (error) {
    await db.close().catch(() => {});
    throw error;
  }
  const stop = async () => {
    const closing = new Promise((resolve) => server.close(resolve));
    server.closeAllConnections?.();
    await closing;
    await db.close().catch(() => {});
    await privateDb.drop();
  };
  return { server, baseUrl, port, db, outbox, ratelimit, altcha, config, stop };
}

export async function insertE2EUser(db, { email, password, status = 'approved', role = 'none' }) {
  const { hashPassword } = await import('../../src/auth/password.js');
  const { newId } = await import('../../src/util/ids.js');
  const { recordAcceptance } = await import('../../src/policy.js');
  const { hash, version } = await hashPassword(password);
  const now = Date.now();
  const id = newId();
  await db.query(
    `INSERT INTO users (id, email, password_hash, password_hash_version, email_verified_at, signup_status, staff_role, twofa_method, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'email', ?, ?)`,
    [id, email, hash, version, now, status, role, now, now],
  );
  await recordAcceptance({ userId: id });
  return id;
}
