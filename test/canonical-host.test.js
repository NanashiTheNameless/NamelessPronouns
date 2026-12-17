import './setup.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { canonicalHost } from '../src/middleware/canonical-host.js';
const app = express();
app.set('trust proxy', 1);
app.use(canonicalHost({ baseUrl: 'https://pronouns.dev', legacyHosts: ['pronouns.namelessnanashi.dev', 'pronouns.dev'] }));
app.all('*splat', (req, res) => res.send('ok'));
const server = app.listen(0);
await new Promise((r) => server.once('listening', r));
const base = `http://127.0.0.1:${server.address().port}`;
after(() => server.close());
const hit = (path, host, init = {}) => fetch(`${base}${path}`, { redirect: 'manual', ...init, headers: { 'x-forwarded-host': host, ...(init.headers || {}) } });
test('legacy host permanently redirects to the canonical origin with path and query', async () => {
  const res = await hit('/u/someone?x=1&y=2', 'Pronouns.NamelessNanashi.dev');
  assert.equal(res.status, 301);
  assert.equal(res.headers.get('location'), 'https://pronouns.dev/u/someone?x=1&y=2');
});
test('legacy host preserves the method for non-GET requests', async () => {
  const res = await hit('/login', 'pronouns.namelessnanashi.dev', { method: 'POST' });
  assert.equal(res.status, 308);
  assert.equal(res.headers.get('location'), 'https://pronouns.dev/login');
});
test('canonical and unknown hosts pass through', async () => {
  assert.equal((await hit('/', 'pronouns.dev')).status, 200);
  assert.equal((await hit('/', '127.0.0.1')).status, 200);
});
test('protocol-relative paths cannot escape the canonical origin', async () => {
  const res = await hit('//evil.example/x', 'pronouns.namelessnanashi.dev');
  assert.equal(new URL(res.headers.get('location')).host, 'pronouns.dev');
});
