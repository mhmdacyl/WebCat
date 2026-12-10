import assert from 'node:assert/strict';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import express from 'express';
import { createAccounts } from '../dist/accounts.js';
import { handleError } from '../dist/http.js';

const origin = 'https://dashboard.example.test';
const setupKey = 'test-setup-key-for-webcat';
const initialPassword = 'test-long-password';
const changedPassword = 'test-replacement-password';

async function fixture(t) {
  const database = new DatabaseSync(':memory:');
  const accounts = createAccounts(database, { adminOrigin: origin, secureCookies: true, setupKey });
  const app = express();
  app.use(express.json());
  app.use('/api', accounts.router);
  app.use(handleError);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    database.close();
  });
  const base = `http://127.0.0.1:${server.address().port}/api`;

  function request(path, { method = 'GET', body, cookie, requestOrigin = origin } = {}) {
    const headers = { Origin: requestOrigin, 'X-WebCat-Request': '1' };
    if (cookie) headers.Cookie = cookie;
    if (body) headers['Content-Type'] = 'application/json';
    return fetch(base + path, { method, headers, body: JSON.stringify(body) });
  }

  async function login(username, password = initialPassword) {
    const response = await request('/login', { method: 'POST', body: { username, password } });
    assert.equal(response.status, 200);
    return response.headers.get('set-cookie').split(';')[0];
  }

  function setup(username, key = setupKey, requestOrigin = origin) {
    return request('/setup', {
      method: 'POST', requestOrigin, body: { username, password: initialPassword, setupKey: key },
    });
  }

  return { accounts, request, login, setup };
}

test('the guarded first login creates exactly one Owner', async (t) => {
  const { request, setup } = await fixture(t);
  assert.deepEqual(await (await request('/session')).json(), { user: null, setupRequired: true });
  assert.equal((await setup('bad-origin', setupKey, 'https://other.example.test')).status, 403);
  assert.equal((await setup('bad-key', 'wrong-setup-key')).status, 403);

  const responses = await Promise.all([setup('first'), setup('second')]);
  assert.deepEqual(responses.map((response) => response.status).sort(), [201, 409]);
  const success = responses.find((response) => response.status === 201);
  const { user } = await success.json();
  assert.equal(user.role, 'owner');
  const cookieHeader = success.headers.get('set-cookie');
  assert.match(cookieHeader, /^__Host-webcat_session=/);
  assert.match(cookieHeader, /; Secure(?:;|$)/);
  assert.match(cookieHeader, /; HttpOnly(?:;|$)/);
  assert.doesNotMatch(cookieHeader, /; Domain=/i);
  assert.deepEqual(await (await request('/session', { cookie: cookieHeader.split(';')[0] })).json(), {
    user, setupRequired: false,
  });
});

test('only the Owner manages accounts and account removal revokes credentials', async (t) => {
  const { request, login, setup, accounts } = await fixture(t);
  const ownerResponse = await setup('admin');
  const { user: owner } = await ownerResponse.json();
  const ownerCookie = ownerResponse.headers.get('set-cookie').split(';')[0];
  const add = (username) => request('/users', {
    method: 'POST', cookie: ownerCookie, body: { username, password: initialPassword },
  });
  const added = await add('Guest');
  assert.equal(added.status, 201);
  const { user: guest } = await added.json();
  assert.equal(guest.role, 'member');
  assert.equal((await add('guest')).status, 409);
  const guestCookie = await login('guest');
  assert.equal((await request('/users', { cookie: guestCookie })).status, 403);
  assert.equal((await request(`/users/${owner.id}`, { method: 'DELETE', cookie: guestCookie })).status, 403);
  assert.equal((await request(`/users/${owner.id}`, { method: 'DELETE', cookie: ownerCookie })).status, 409);
  assert.deepEqual((await (await request('/users', { cookie: ownerCookie })).json()).users, [owner, guest]);

  const { token } = await (await request('/connections/tokens', {
    method: 'POST', cookie: guestCookie, body: { name: 'Codex' },
  })).json();
  assert.deepEqual(accounts.authenticateToken(token), guest);
  const removed = await request(`/users/${guest.id}`, { method: 'DELETE', cookie: ownerCookie });
  assert.equal(removed.status, 204);
  assert.equal(accounts.authenticateToken(token), null);
  assert.equal(accounts.getCredentialVersion(guest.id), null);
  assert.equal((await (await request('/session', { cookie: guestCookie })).json()).user, null);
  assert.equal((await request('/login', {
    method: 'POST', body: { username: 'guest', password: initialPassword },
  })).status, 401);
});

test('password changes revoke old sessions, bearer tokens and unused pairing codes', async (t) => {
  const { request, login, setup, accounts } = await fixture(t);
  const ownerResponse = await setup('admin');
  const cookie = ownerResponse.headers.get('set-cookie').split(';')[0];
  const { user } = await ownerResponse.json();
  const previousVersion = accounts.getCredentialVersion(user.id);
  const pair = async () => (await (await request('/connections/oauth-code', { method: 'POST', cookie })).json()).code;
  const consumedCode = await pair();
  assert.deepEqual(accounts.consumePairingCode(consumedCode), user);
  assert.equal(accounts.consumePairingCode(consumedCode), null);
  const unusedCode = await pair();
  const { token } = await (await request('/connections/tokens', {
    method: 'POST', cookie, body: { name: 'Claude' },
  })).json();
  const changed = await request('/password', {
    method: 'POST', cookie, body: { currentPassword: initialPassword, newPassword: changedPassword },
  });
  assert.equal(changed.status, 204);
  assert.equal(accounts.authenticateToken(token), null);
  assert.equal(accounts.consumePairingCode(unusedCode), null);
  assert.equal(accounts.getCredentialVersion(user.id), previousVersion + 1);
  assert.equal((await (await request('/session', { cookie })).json()).user, null);
  assert.equal((await request('/login', {
    method: 'POST', body: { username: user.username, password: initialPassword },
  })).status, 401);
  const updatedCookie = await login(user.username, changedPassword);
  assert.deepEqual((await (await request('/session', { cookie: updatedCookie })).json()).user, user);
});
