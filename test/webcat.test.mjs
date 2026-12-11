import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { crc32 } from 'node:zlib';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { parse } from 'parse5';

async function freePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

function zip(files) {
  const local = [];
  const central = [];
  let offset = 0;
  for (const [name, value] of Object.entries(files)) {
    const path = Buffer.from(name);
    const data = Buffer.from(value);
    const crc = crc32(data);
    const entry = Buffer.alloc(30);
    entry.writeUInt32LE(0x04034b50);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt32LE(crc, 14);
    entry.writeUInt32LE(data.length, 18);
    entry.writeUInt32LE(data.length, 22);
    entry.writeUInt16LE(path.length, 26);
    local.push(entry, path, data);
    const directory = Buffer.alloc(46);
    directory.writeUInt32LE(0x02014b50);
    directory.writeUInt16LE(20, 4);
    directory.writeUInt16LE(20, 6);
    directory.writeUInt32LE(crc, 16);
    directory.writeUInt32LE(data.length, 20);
    directory.writeUInt32LE(data.length, 24);
    directory.writeUInt16LE(path.length, 28);
    directory.writeUInt32LE(offset, 42);
    central.push(directory, path);
    offset += entry.length + path.length + data.length;
  }
  const footer = Buffer.alloc(22);
  footer.writeUInt32LE(0x06054b50);
  footer.writeUInt16LE(central.length / 2, 8);
  footer.writeUInt16LE(central.length / 2, 10);
  footer.writeUInt32LE(central.reduce((total, file) => total + file.length, 0), 12);
  footer.writeUInt32LE(offset, 16);
  return new Blob([...local, ...central, footer], { type: 'application/zip' });
}

function requestAtPort(port, host, path, headers = {}, method = 'GET', body) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers: { Host: `${host}:${port}`, ...headers } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const bytes = Buffer.concat(chunks);
        resolve({ status: res.statusCode, headers: res.headers, text: bytes.toString(), bytes });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('Docker entry point hosts PWA revisions and honors account ownership on dashboard and MCP', { timeout: 50_000 }, async t => {
  const [adminPort, appsPort, mcpPort] = await Promise.all([freePort(), freePort(), freePort()]);
  const admin = `http://127.0.0.1:${adminPort}`;
  const mcpOrigin = `http://127.0.0.1:${mcpPort}`;
  const mcpUrl = new URL('/mcp', mcpOrigin);
  const dir = await mkdtemp(join(tmpdir(), 'webcat-integration-'));
  const freshDir = await mkdtemp(join(tmpdir(), 'webcat-restore-'));
  const oldActivity = new DatabaseSync(join(dir, 'activity.sqlite'));
  oldActivity.exec(`CREATE TABLE webcat_activity (
    id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp INTEGER NOT NULL, source TEXT NOT NULL,
    event TEXT NOT NULL, level TEXT NOT NULL, actor TEXT, app TEXT, ip TEXT, status INTEGER, duration_ms INTEGER
  )`);
  oldActivity.prepare("INSERT INTO webcat_activity (timestamp, source, event, level, actor) VALUES (?, 'mcp', 'Legacy event', 'info', 'original-user')").run(Date.now());
  oldActivity.close();
  const setupKey = randomBytes(24).toString('hex');
  const oauthSecret = randomBytes(24).toString('hex');
  const callback = 'https://chatgpt.com/connector_platform_oauth_redirect';
  const password = 'my sample strong password';
  let service;
  let logs = '';
  async function start(dataDir = dir) {
    service = spawn(process.execPath, ['dist/main.js'], { env: {
      ...process.env, WEBCAT_BIND_ADDRESS: '127.0.0.1', WEBCAT_DATA_DIR: dataDir,
      WEBCAT_ADMIN_PORT: String(adminPort), WEBCAT_APPS_PORT: String(appsPort), WEBCAT_MCP_PORT: String(mcpPort),
      WEBCAT_ADMIN_URL: admin, WEBCAT_ADMIN_LAN_URL: '', WEBCAT_MCP_URL: mcpUrl.href, WEBCAT_MCP_LAN_URL: '',
      WEBCAT_APPS_DOMAIN: 'apps.localhost', WEBCAT_APP_HOST_PREFIX: '', WEBCAT_SHARE_URL: '',
      WEBCAT_SETUP_KEY: setupKey, WEBCAT_OAUTH_CLIENT_SECRET: oauthSecret, WEBCAT_OAUTH_REDIRECT_URI: callback,
      WEBCAT_TRUSTED_PROXY_IPS: '',
    } });
    for (const stream of [service.stdout, service.stderr]) stream.on('data', chunk => { logs += chunk.toString(); });
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (service.exitCode !== null) break;
      try { if ((await fetch(`${admin}/healthz`)).ok) return; } catch { /* Wait for the listener. */ }
      await delay(30);
    }
    assert.fail(`WebCat failed to start\n${logs}`);
  }
  async function stop() {
    if (service && service.exitCode === null && service.signalCode === null) {
      const exited = once(service, 'exit');
      service.kill();
      await exited;
    }
  }
  t.after(async () => {
    await stop();
    await Promise.all([dir, freshDir].map(item => rm(item, { recursive: true, force: true })));
  });
  await start();
  assert.equal((await requestAtPort(adminPort, '192.168.50.10', '/', { Host: '192.168.50.10:8787' })).status, 404);

  await t.test('the dashboard serves install and share metadata and PNGs before sign-in', async () => {
    const hash = createHash('sha256');
    const assets = ['app.css', 'workspace.css', 'app.js'];
    for (const asset of assets) hash.update(await readFile(join('public', asset)));
    const version = hash.digest('hex').slice(0, 16);
    const touchIconPng = await readFile(join('public', 'webcat-icon-180.png'));
    const touchIconVersion = createHash('sha256').update(touchIconPng).digest('hex').slice(0, 16);
    const touchIconPath = `/apple-touch-icon.png?v=${touchIconVersion}`;
    for (const path of ['/', '/index.html']) {
      const page = await fetch(`${admin}${path}`, { headers: {
        'X-Forwarded-Host': 'unrelated.example.test', 'X-Forwarded-Proto': 'https',
      } });
      assert.equal(page.status, 200);
      const directives = page.headers.get('content-security-policy').split(';').map(directive => directive.trim());
      assert.ok(directives.includes("manifest-src 'self'"));
      const nodes = [parse(await page.text())];
      for (const node of nodes) nodes.push(...(node.childNodes ?? []));
      const dashboardAssets = nodes.flatMap(node => (node.attrs ?? []).map(attr => attr.value))
        .filter(value => assets.some(asset => value.startsWith(`/${asset}?`)));
      assert.deepEqual(dashboardAssets, assets.map(asset => `/${asset}?v=${version}`));
      const tags = nodes.filter(node => node.tagName === 'link' || node.tagName === 'meta')
        .map(node => Object.fromEntries(node.attrs.map(({ name, value }) => [name, value])));
      assert.equal(tags.find(tag => tag.rel === 'manifest')?.href, '/webcat.webmanifest');
      const touchIcon = tags.find(tag => tag.rel === 'apple-touch-icon');
      assert.equal(touchIcon?.href, touchIconPath);
      assert.equal(touchIcon?.sizes, '180x180');
      for (const [property, expected] of Object.entries({
        'og:title': 'WebCat',
        'og:image': `${admin}/webcat-icon-512.png`,
        'og:url': `${admin}/`,
        'og:image:width': '512',
        'og:image:height': '512',
      })) {
        assert.deepEqual(tags.filter(tag => tag.property === property).map(tag => tag.content), [expected], property);
      }
      assert.ok(tags.find(tag => tag.property === 'og:description')?.content?.trim());
    }

    for (const path of [touchIconPath, '/apple-touch-icon.png', '/apple-touch-icon-180x180.png', '/apple-touch-icon-precomposed.png']) {
      const request = await fetch(`${admin}${path}`, { redirect: 'manual' });
      assert.equal(request.status, 200, path);
      assert.equal(request.headers.get('content-type'), 'image/png');
      assert.equal(request.headers.get('cache-control'), 'no-cache');
      assert.deepEqual(Buffer.from(await request.arrayBuffer()), touchIconPng);
    }

    const manifestResponse = await fetch(`${admin}/webcat.webmanifest`);
    assert.equal(manifestResponse.status, 200);
    assert.match(manifestResponse.headers.get('content-type'), /^application\/manifest\+json\b/);
    const { id, start_url, scope, display, icons } = await manifestResponse.json();
    assert.deepEqual({ id, start_url, scope, display }, { id: '/', start_url: '/', scope: '/', display: 'standalone' });
    for (const size of [192, 512]) {
      assert.ok(icons.some(icon => icon.src === `/webcat-icon-${size}.png` && icon.sizes === `${size}x${size}`));
    }
    const signature = Buffer.from('89504e470d0a1a0a', 'hex');
    for (const size of [180, 192, 512]) {
      const iconResponse = await fetch(`${admin}/webcat-icon-${size}.png`);
      assert.equal(iconResponse.status, 200);
      assert.match(iconResponse.headers.get('content-type'), /^image\/png\b/);
      const png = Buffer.from(await iconResponse.arrayBuffer());
      assert.deepEqual(png.subarray(0, 8), signature);
      assert.equal(png.toString('ascii', 12, 16), 'IHDR');
      assert.equal(png.readUInt32BE(16), size);
      assert.equal(png.readUInt32BE(20), size);
    }
  });

  function api(path, { method = 'GET', cookie, body } = {}) {
    const headers = { Origin: admin, 'X-WebCat-Request': '1' };
    if (cookie) headers.Cookie = cookie;
    if (body && !(body instanceof FormData)) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(body);
    }
    return fetch(`${admin}/api${path}`, { method, headers, body });
  }
  async function json(res, status) {
    const body = await res.json();
    assert.equal(res.status, status, `${JSON.stringify(body)}\n${logs}`);
    return body;
  }
  const setup = await api('/setup', { method: 'POST', body: { username: 'webcat-owner', password, setupKey } });
  let ownerCookie = setup.headers.get('set-cookie').split(';', 1)[0];
  assert.equal((await json(setup, 201)).user.role, 'owner');
  const member = await json(await api('/users', { method: 'POST', cookie: ownerCookie, body: { username: 'webcat-member', password } }), 201);
  const login = await api('/login', { method: 'POST', body: { username: 'webcat-member', password } });
  const memberCookie = login.headers.get('set-cookie').split(';', 1)[0];
  assert.equal((await json(login, 200)).user.role, 'member');
  const token = (await json(await api('/connections/tokens', { method: 'POST', cookie: memberCookie, body: { name: 'Codex' } }), 201)).token;
  assert.equal((await api('/connections/tokens', { method: 'POST', cookie: memberCookie, body: { name: 'Unauthorized', permission: 'admin' } })).status, 403);

  async function mcp(authToken) {
    const client = new Client({ name: 'webcat-integration-test', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(mcpUrl, { requestInit: authToken ? { headers: { Authorization: `Bearer ${authToken}` } } : {} });
    await client.connect(transport);
    t.after(() => client.close());
    return client;
  }
  const anonymous = await mcp();
  const challenge = await anonymous.callTool({ name: 'list_apps' });
  assert.equal(challenge.isError, true);
  assert.match(challenge._meta['mcp/www_authenticate'][0], /oauth-protected-resource\/mcp/);
  const client = await mcp(token);
  const tools = new Set((await client.listTools()).tools.map(tool => tool.name));
  assert.ok(tools.has('deploy_app'));

  const createUpload = await client.callTool({ name: 'prepare_upload' });
  const { uploadId, uploadUrl } = createUpload.structuredContent.result;
  await stop();
  await start();
  const manifest = JSON.stringify({ name: 'WebCat PWA', start_url: '/', scope: '/' });
  const bundle = new FormData();
  bundle.append('file', zip({ 'dist/index.html': '<link rel="manifest" href="/manifest.webmanifest"><h1>Original PWA</h1>', 'dist/manifest.webmanifest': manifest, 'dist/sw.js': 'self.addEventListener("fetch", () => {});' }), 'pwa.zip');
  await json(await fetch(uploadUrl, { method: 'POST', body: bundle }), 200);
  const published = await client.callTool({ name: 'deploy_app', arguments: { uploadId, slug: 'example-pwa', spa: true } });
  assert.equal(published.isError, undefined, JSON.stringify(published));
  assert.equal(published.structuredContent.result.name, 'WebCat PWA');
  const host = 'example-pwa.apps.localhost';
  assert.match((await requestAtPort(appsPort, host, '/')).text, /Original PWA/);
  assert.match((await requestAtPort(appsPort, host, '/manifest.webmanifest')).headers['content-type'], /manifest\+json/);
  assert.equal((await requestAtPort(appsPort, host, '/missing.js')).status, 404);
  assert.match((await requestAtPort(appsPort, host, '/client/route', { Accept: 'text/html' })).text, /Original PWA/);
  assert.equal((await requestAtPort(appsPort, 'unknown.apps.localhost', '/')).status, 404);
  assert.equal((await fetch(`${mcpOrigin}/api/users`)).status, 404);

  const ownerView = await json(await api('/apps', { cookie: ownerCookie }), 200);
  assert.equal(ownerView.apps[0].canRemove, true);
  assert.equal(ownerView.apps[0].owned, false);
  assert.equal(ownerView.apps[0].url, `http://${host}:${appsPort}/`);
  assert.equal((await api('/apps/example-pwa/state', { method: 'POST', cookie: ownerCookie, body: { enabled: false } })).status, 403);
  const updated = await client.callTool({ name: 'update_app', arguments: { slug: 'example-pwa', html: '<h1>New version</h1>', expectedRevision: 1 } });
  assert.equal(updated.isError, undefined, JSON.stringify(updated));
  assert.match((await requestAtPort(appsPort, host, '/')).text, /New version/);
  await json(await api('/apps/example-pwa/rollback', { method: 'POST', cookie: memberCookie }), 200);
  assert.match((await requestAtPort(appsPort, host, '/')).text, /Original PWA/);

  await t.test('the Owner can filter activity without exposing request secrets', async () => {
    assert.equal((await api('/activity')).status, 401);
    assert.equal((await api('/activity', { cookie: memberCookie })).status, 403);
    const failedPassword = 'password-only-in-the-failed-request';
    const failedLogin = await api('/login', {
      method: 'POST', body: { username: 'webcat-member', password: failedPassword },
    });
    assert.equal(failedLogin.status, 401);

    const { uploadId: dashboardUpload } = await json(await api('/apps/import', {
      method: 'POST', cookie: memberCookie, body: bundle,
    }), 201);
    const queryValue = 'query-value-not-for-the-log';
    await json(await api(`/apps/example-pwa/update?private=${queryValue}`, {
      method: 'POST', cookie: memberCookie, body: { uploadId: dashboardUpload },
    }), 200);
    const visit = await requestAtPort(appsPort, host, `/?private=${queryValue}`, {
      Accept: 'text/html', 'CF-Connecting-IP': '203.0.113.18', Authorization: `Bearer ${token}`,
    });
    assert.equal(visit.status, 200, visit.text);

    const { events } = await json(await api('/activity?limit=100', { cookie: ownerCookie }), 200);
    const has = (fields) => events.some(event => Object.entries(fields).every(([key, value]) => event[key] === value));
    assert.ok(has({ source: 'server', event: 'WebCat started' }));
    assert.ok(has({ source: 'dashboard', event: 'Sign in', status: 200, actor: 'webcat-member' }));
    assert.ok(has({ source: 'dashboard', event: 'Update app', status: 200, actor: 'webcat-member', app: 'example-pwa' }));
    for (const event of ['Publish app', 'Update app', 'Upload app bundle']) {
      assert.ok(has({ source: 'mcp', event, actor: 'webcat-member', connectionName: 'Codex' }), event);
    }
    assert.ok(has({ source: 'mcp', event: 'Legacy event', actor: 'original-user', connectionName: null }));
    const named = await json(await api('/activity?source=mcp&search=codex%20-%20mcp', { cookie: ownerCookie }), 200);
    assert.ok(named.events.length > 0 && named.events.every(event => event.connectionName === 'Codex'));

    const warnings = await json(await api('/activity?source=dashboard&level=warning&search=sign%20in&limit=1', {
      cookie: ownerCookie,
    }), 200);
    assert.equal(warnings.events.length, 1);
    const [warning] = warnings.events;
    assert.deepEqual([warning.source, warning.level, warning.event, warning.actor, warning.status], [
      'dashboard', 'warning', 'Sign in', null, 401,
    ]);

    const visits = await json(await api('/activity?source=apps&search=example-pwa&limit=1', {
      cookie: ownerCookie,
    }), 200);
    assert.equal(visits.events.length, 1);
    const [opened] = visits.events;
    assert.deepEqual([opened.event, opened.actor, opened.app, opened.ip, opened.status], [
      'Open app', null, 'example-pwa', '127.0.0.1', 200,
    ]);
    assert.equal(opened.connectionName, null);
    assert.ok(Number.isFinite(Date.parse(opened.timestamp)));
    assert.ok(Number.isFinite(opened.durationMs) && opened.durationMs >= 0);

    const serialized = JSON.stringify(events);
    for (const value of [password, failedPassword, token, setupKey, uploadId, dashboardUpload, queryValue, ownerCookie.split('=')[1]]) {
      assert.ok(!serialized.includes(value), 'activity excludes private request data');
    }
  });

  const oauthMetadata = await json(await fetch(`${mcpOrigin}/.well-known/oauth-authorization-server`), 200);
  assert.equal(oauthMetadata.issuer, `${mcpOrigin}/`);
  const verifier = randomBytes(32).toString('base64url');
  const authUrl = new URL(oauthMetadata.authorization_endpoint);
  authUrl.search = new URLSearchParams({ client_id: 'webcat-chatgpt', response_type: 'code', redirect_uri: callback,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
    resource: mcpUrl.href, scope: 'webcat:manage', state: 'bound-state' });
  const authorize = await fetch(authUrl);
  assert.equal(authorize.status, 200);
  const requestId = (await authorize.text()).match(/name="requestId" value="([^"]+)"/)[1];
  const { code } = await json(await api('/connections/oauth-code', { method: 'POST', cookie: memberCookie }), 201);
  const paired = await fetch(`${mcpOrigin}/oauth/pair`, { method: 'POST', headers: { Origin: mcpOrigin }, redirect: 'manual', body: new URLSearchParams({ requestId, code }) });
  assert.equal(paired.status, 303);
  const redirect = new URL(paired.headers.get('location'));
  assert.equal(redirect.searchParams.get('state'), 'bound-state');
  assert.equal(redirect.searchParams.get('iss'), oauthMetadata.issuer);
  const exchange = new URLSearchParams({ grant_type: 'authorization_code', code: redirect.searchParams.get('code'),
    client_id: 'webcat-chatgpt', client_secret: oauthSecret, redirect_uri: callback, code_verifier: verifier, resource: mcpUrl.href });
  const credentials = await json(await fetch(oauthMetadata.token_endpoint, { method: 'POST', body: exchange }), 200);
  assert.equal((await fetch(oauthMetadata.token_endpoint, { method: 'POST', body: exchange })).status, 400);
  const oauthClient = await mcp(credentials.access_token);
  assert.equal((await oauthClient.callTool({ name: 'list_apps' })).structuredContent.result.length, 1);
  const oauthEvents = await json(await api('/activity?source=mcp&search=chatgpt%20-%20mcp', { cookie: ownerCookie }), 200);
  assert.ok(oauthEvents.events.some(event => event.connectionName === 'ChatGPT' && event.actor === 'webcat-member'));

  await stop();
  await start();
  assert.match((await requestAtPort(appsPort, host, '/')).text, /Original PWA/);

  let savedAdminToken;
  await t.test('Owner administration requires a dedicated token and preserves ownership', async () => {
    const tokensPath = '/connections/tokens';
    const mint = async (name, permission) => json(await api(tokensPath, { method: 'POST', cookie: ownerCookie, body: { name, permission } }), 201);
    const publisher = await mint('Owner publisher');
    const admin = await mint('Owner console', 'admin');
    assert.equal(publisher.permission, 'publish');
    assert.equal(admin.permission, 'admin');
    const adminClient = await mcp(admin.token);
    const publisherClient = await mcp(publisher.token);
    for (const limited of [client, oauthClient, publisherClient]) {
      assert.ok(!(await limited.listTools()).tools.some(tool => tool.name === 'remove_app' || tool.name === 'create_member'));
      assert.equal((await limited.callTool({ name: 'remove_app', arguments: { slug: 'example-pwa' } })).isError, true);
    }

    const call = (name, args = {}) => adminClient.callTool({ name, arguments: args });
    assert.ok((await adminClient.listTools()).tools.some(tool => tool.name === 'create_member'));
    const temporaryPassword = 'member initial password fixture';
    const added = await call('create_member', { username: 'mcp-member', password: temporaryPassword });
    const created = added.structuredContent.result;
    assert.equal(created.role, 'member');
    assert.ok(!JSON.stringify(added).includes(temporaryPassword));
    assert.equal((await api('/login', { method: 'POST', body: { username: created.username, password: temporaryPassword } })).status, 200);
    const listed = (await call('list_users')).structuredContent.result;
    assert.ok(listed.some(user => user.id === created.id && user.username === created.username));
    const owner = listed.find(user => user.role === 'owner');
    assert.equal((await call('remove_member', { id: owner.id })).isError, true);
    assert.notEqual((await call('remove_member', { id: created.id })).isError, true);
    assert.equal((await api('/login', { method: 'POST', body: { username: created.username, password: temporaryPassword } })).status, 401);

    const testSlug = 'owner-demo';
    assert.notEqual((await call('deploy_app', { slug: testSlug, name: 'Owner Demo', html: '<h1>First</h1>' })).isError, true);
    assert.notEqual((await call('update_app', { slug: testSlug, html: '<h1>Second</h1>' })).isError, true);
    assert.ok(!(await client.callTool({ name: 'list_apps' })).structuredContent.result.some(app => app.slug === testSlug));
    assert.equal((await client.callTool({ name: 'get_app', arguments: { slug: testSlug } })).isError, true);
    assert.equal((await client.callTool({ name: 'update_app', arguments: { slug: testSlug, html: '<h1>Forbidden</h1>' } })).isError, true);
    assert.equal((await call('set_app_state', { slug: 'example-pwa', enabled: false })).isError, true);
    assert.deepEqual((await call('list_app_revisions', { slug: testSlug })).structuredContent.result.map(item => item.revision), [2, 1]);
    assert.equal((await call('activate_app_revision', { slug: testSlug, revision: 1, expectedRevision: 2 })).structuredContent.result.revision, 1);
    assert.equal((await call('set_app_state', { slug: testSlug, enabled: false })).structuredContent.result.enabled, false);
    assert.notEqual((await call('remove_app', { slug: testSlug })).isError, true);
    const memberApp = await client.callTool({ name: 'deploy_app', arguments: { slug: 'member-demo', name: 'Member Demo', html: '<h1>Member app</h1>' } });
    assert.notEqual(memberApp.isError, true);
    assert.notEqual((await call('remove_app', { slug: 'member-demo' })).isError, true);

    const events = await json(await api('/activity?source=mcp&search=owner%20console', { cookie: ownerCookie }), 200);
    assert.ok(events.events.some(event => event.connectionName === 'Owner console' && event.actor === 'webcat-owner'));
    assert.ok(!JSON.stringify(events).includes(temporaryPassword));
    assert.equal((await api(`${tokensPath}/${admin.id}`, { method: 'DELETE', cookie: ownerCookie })).status, 204);
    assert.equal((await call('list_users')).isError, true);
    savedAdminToken = (await mint('Restore fixture', 'admin')).token;
  });

  const historyPath = '/apps/example-pwa/revisions';
  const deployTokenPath = '/apps/example-pwa/deploy-token';
  const deployUrl = `${admin}/api/automation/apps/example-pwa/deploy`;
  let savedRevisions;
  let automationToken;
  async function deployFromActions(token, label, url = deployUrl) {
    const body = new FormData();
    body.append('file', zip({ 'index.html': `<h1>Original PWA: ${label}</h1>` }), 'build.zip');
    return fetch(url, { method: 'PUT', headers: token ? { Authorization: `Bearer ${token}` } : {}, body });
  }

  await t.test('GitHub deploy tokens are app-scoped and support five switchable revisions', async () => {
    assert.equal((await api(deployTokenPath, { cookie: ownerCookie })).status, 403);
    assert.equal((await api(historyPath, { cookie: ownerCookie })).status, 403);
    assert.deepEqual(await json(await api(deployTokenPath, { cookie: memberCookie }), 200), { createdAt: null, deployUrl });
    automationToken = (await json(await api(deployTokenPath, { method: 'POST', cookie: memberCookie }), 201)).token;
    assert.match(automationToken, /^wcd_[\w-]+$/);
    assert.ok(!('token' in await json(await api(deployTokenPath, { cookie: memberCookie }), 200)));
    assert.equal((await deployFromActions(null, 'unauthorized')).status, 401);
    assert.equal((await deployFromActions(automationToken, 'wrong app', deployUrl.replace('example-pwa', 'another-app'))).status, 401);

    const initial = await json(await api('/apps/example-pwa', { cookie: memberCookie }), 200);
    for (let update = 1; update <= 5; update += 1) {
      const app = await json(await deployFromActions(automationToken, `GitHub deploy ${update}`), 200);
      assert.equal(app.revision, initial.revision + update);
      assert.equal(app.url, initial.url);
    }
    const { revisions } = await json(await api(historyPath, { cookie: memberCookie }), 200);
    assert.deepEqual(revisions.map(revision => revision.revision), [5, 4, 3, 2, 1].map(offset => initial.revision + offset));
    assert.equal(revisions[0].active, true);
    assert.match((await requestAtPort(appsPort, host, '/')).text, /GitHub deploy 5/);

    const oldRevision = revisions.at(-1).revision;
    const activate = (revision, expectedRevision) => api(`${historyPath}/${revision}/activate`, {
      method: 'POST', cookie: memberCookie, body: { expectedRevision },
    });
    assert.equal((await activate(initial.revision, revisions[0].revision)).status, 404);
    assert.equal((await activate(oldRevision, initial.revision)).status, 409);
    const restored = await json(await activate(oldRevision, revisions[0].revision), 200);
    assert.equal(restored.revision, oldRevision);
    assert.match((await requestAtPort(appsPort, host, '/')).text, /GitHub deploy 1/);
    ({ revisions: savedRevisions } = await json(await api(historyPath, { cookie: memberCookie }), 200));
    assert.deepEqual(savedRevisions.map(({ revision, active }) => [revision, active]),
      revisions.map(({ revision }) => [revision, revision === oldRevision]));

    const oldToken = automationToken;
    automationToken = (await json(await api(deployTokenPath, { method: 'POST', cookie: memberCookie }), 201)).token;
    assert.equal((await deployFromActions(oldToken, 'superseded token')).status, 401);
  });

  assert.equal((await api('/backup', { cookie: memberCookie })).status, 403);
  const download = await api('/backup', { cookie: ownerCookie });
  assert.equal(download.status, 200);
  assert.match(download.headers.get('content-disposition'), /attachment.*\.zip/i);
  const archive = await download.blob();
  assert.ok(archive.size > 100);
  assert.equal((await api('/apps/example-pwa/state', { method: 'POST', cookie: memberCookie, body: { enabled: false } })).status, 200);
  assert.equal((await requestAtPort(appsPort, host, '/')).status, 404);
  assert.equal((await api('/apps/example-pwa/install', { cookie: memberCookie })).status, 404);

  const restore = new FormData();
  restore.append('confirm', 'RESTORE');
  restore.append('file', archive, 'backup.zip');
  assert.equal((await api('/backup/restore', { method: 'POST', cookie: memberCookie, body: restore })).status, 403);
  assert.equal((await json(await api('/backup/restore', { method: 'POST', cookie: ownerCookie, body: restore }), 202)).restored, true);

  async function waitForRestore() {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      try {
        const status = await api('/session', { cookie: ownerCookie });
        const session = await status.json();
        if (!session.setupRequired && !session.user && (await requestAtPort(appsPort, host, '/')).status === 200) return;
      } catch { /* The listeners briefly close during restore. */ }
      await delay(40);
    }
    assert.fail(`WebCat did not apply the backup\n${logs}`);
  }
  await waitForRestore();
  assert.match((await requestAtPort(appsPort, host, '/')).text, /GitHub deploy 1/);
  const ownerLogin = await api('/login', { method: 'POST', body: { username: 'webcat-owner', password } });
  ownerCookie = ownerLogin.headers.get('set-cookie').split(';', 1)[0];
  assert.equal((await json(ownerLogin, 200)).user.role, 'owner');
  assert.equal((await api(`/users/${member.user.id}`, { method: 'DELETE', cookie: ownerCookie })).status, 204);
  assert.equal((await oauthClient.callTool({ name: 'list_apps' })).isError, true);
  assert.equal((await requestAtPort(appsPort, host, '/')).status, 200);
  assert.equal((await api('/apps/example-pwa', { method: 'DELETE', cookie: ownerCookie })).status, 204);
  assert.equal((await requestAtPort(appsPort, host, '/')).status, 404);

  await stop();
  await start(freshDir);
  assert.equal((await json(await api('/session'), 200)).setupRequired, true);
  const firstRun = new FormData();
  firstRun.append('setupKey', setupKey);
  firstRun.append('file', archive, 'backup.zip');
  assert.equal((await json(await api('/backup/restore', { method: 'POST', body: firstRun }), 202)).restored, true);
  await waitForRestore();
  const restoredLogin = await api('/login', { method: 'POST', body: { username: 'webcat-member', password } });
  assert.equal((await json(restoredLogin, 200)).user.role, 'member');
  const restoredCookie = restoredLogin.headers.get('set-cookie').split(';', 1)[0];
  const staleAdmin = await mcp(savedAdminToken);
  assert.equal((await staleAdmin.callTool({ name: 'list_users' })).isError, true);
  assert.deepEqual((await json(await api(historyPath, { cookie: restoredCookie }), 200)).revisions, savedRevisions);
  assert.deepEqual(await json(await api(deployTokenPath, { cookie: restoredCookie }), 200), { createdAt: null, deployUrl });
  assert.equal((await deployFromActions(automationToken, 'pre-restore token')).status, 401);
});

test('the optional LAN dashboard and MCP endpoint use their own hosts and authentication', { timeout: 15_000 }, async t => {
  const [adminPort, appsPort, mcpPort] = await Promise.all([freePort(), freePort(), freePort()]);
  const primary = new URL('https://pwa.example.com');
  const lan = new URL('http://192.168.50.10:8787');
  const primaryMcp = new URL('https://mcp.webcat.example.test/mcp');
  const lanMcp = new URL('http://192.168.50.10:8789/mcp');
  const dir = await mkdtemp(join(tmpdir(), 'webcat-lan-'));
  const setupKey = randomBytes(24).toString('hex');
  const user = { username: 'lan-owner', password: 'sample password for LAN test' };
  const service = spawn(process.execPath, ['dist/main.js'], { env: {
    ...process.env, WEBCAT_BIND_ADDRESS: '127.0.0.1', WEBCAT_DATA_DIR: dir,
    WEBCAT_ADMIN_PORT: String(adminPort), WEBCAT_APPS_PORT: String(appsPort), WEBCAT_MCP_PORT: String(mcpPort),
    WEBCAT_SETUP_KEY: setupKey, WEBCAT_SETUP_KEY_FILE: '', WEBCAT_ADMIN_URL: primary.origin,
    WEBCAT_ADMIN_LAN_URL: lan.origin, WEBCAT_MCP_URL: primaryMcp.href, WEBCAT_MCP_LAN_URL: lanMcp.href,
    WEBCAT_OAUTH_CLIENT_SECRET: randomBytes(24).toString('hex'), WEBCAT_OAUTH_CLIENT_SECRET_FILE: '',
    WEBCAT_APPS_DOMAIN: 'example.com', WEBCAT_APP_HOST_PREFIX: 'webcat-', WEBCAT_SHARE_URL: primary.origin,
  } });
  const exited = once(service, 'exit');
  let logs = '';
  for (const stream of [service.stdout, service.stderr]) stream.on('data', chunk => { logs += chunk.toString(); });
  t.after(async () => {
    if (service.exitCode === null && service.signalCode === null) service.kill();
    await exited;
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  function dashboard(url, path, { body, method = body ? 'POST' : 'GET', origin = url.origin, headers = {} } = {}) {
    return requestAtPort(adminPort, url.hostname, path, {
      Host: url.host, Origin: origin, 'X-WebCat-Request': '1', 'Content-Type': 'application/json', ...headers,
    }, method, body && JSON.stringify(body));
  }

  let ready = false;
  for (let attempt = 0; attempt < 100 && service.exitCode === null; attempt += 1) {
    try { ready = (await dashboard(primary, '/healthz')).status === 200; } catch { /* Wait for the listener. */ }
    if (ready) break;
    await delay(30);
  }
  assert.ok(ready, logs);

  assert.match((await dashboard(primary, '/')).text, /WebCat/);
  assert.match((await dashboard(lan, '/')).text, /WebCat/);
  assert.equal((await dashboard(new URL('http://192.168.50.10:8788'), '/')).status, 404);
  assert.equal((await dashboard(new URL('http://192.168.50.99:8787'), '/', {
    headers: { 'X-Forwarded-Host': lan.host },
  })).status, 404);

  const setup = { ...user, setupKey };
  assert.equal((await dashboard(lan, '/api/setup', { body: setup, origin: primary.origin })).status, 403);
  assert.equal((await dashboard(lan, '/api/setup', { body: setup, headers: { 'X-WebCat-Request': '0' } })).status, 403);
  const created = await dashboard(lan, '/api/setup', { body: setup });
  assert.equal(created.status, 201, created.text);
  const [lanCookie] = created.headers['set-cookie'];
  assert.match(lanCookie, /^webcat_session=/);
  assert.match(lanCookie, /; HttpOnly\b/);
  assert.doesNotMatch(lanCookie, /; (?:Secure\b|Domain=)/i);
  const lanHeaders = { Cookie: lanCookie.split(';', 1)[0] };
  assert.equal(JSON.parse((await dashboard(lan, '/api/session', { headers: lanHeaders })).text).user.username, user.username);
  assert.equal(JSON.parse((await dashboard(primary, '/api/session', { headers: lanHeaders })).text).user, null);
  assert.equal((await dashboard(primary, '/api/users', {
    headers: { Cookie: `__Host-${lanHeaders.Cookie}` },
  })).status, 401);

  assert.equal((await dashboard(primary, '/api/login', { body: user, origin: lan.origin })).status, 403);
  const login = await dashboard(primary, '/api/login', { body: user });
  assert.equal(login.status, 200, login.text);
  const [primaryCookie] = login.headers['set-cookie'];
  assert.match(primaryCookie, /^__Host-webcat_session=/);
  assert.match(primaryCookie, /; Secure\b/);
  assert.doesNotMatch(primaryCookie, /; Domain=/i);
  const primaryHeaders = { Cookie: primaryCookie.split(';', 1)[0] };
  assert.equal((await dashboard(primary, '/api/users', { headers: primaryHeaders })).status, 200);
  assert.equal((await dashboard(lan, '/api/users', { headers: primaryHeaders })).status, 401);
  assert.equal((await dashboard(lan, '/api/users', {
    headers: { Cookie: primaryHeaders.Cookie.slice('__Host-'.length) },
  })).status, 401);

  for (const [dashboardUrl, headers, endpoint, oauthConfigured] of [
    [primary, primaryHeaders, primaryMcp, true],
    [lan, lanHeaders, lanMcp, false],
  ]) {
    const config = await dashboard(dashboardUrl, '/api/config', { headers });
    assert.equal(config.status, 200, config.text);
    const { mcpUrl, oauthConfigured: oauth, mcpRemoteUrl, mcpLanUrl, mcpLocalUrl, remoteOAuthConfigured } = JSON.parse(config.text);
    assert.deepEqual({ mcpUrl, oauth }, { mcpUrl: endpoint.href, oauth: oauthConfigured });
    assert.deepEqual({ mcpRemoteUrl, mcpLanUrl, mcpLocalUrl, remoteOAuthConfigured }, {
      mcpRemoteUrl: primaryMcp.href, mcpLanUrl: lanMcp.href, mcpLocalUrl: null, remoteOAuthConfigured: true,
    });
  }

  const tokenResponse = await dashboard(lan, '/api/connections/tokens', { headers: lanHeaders, body: { name: 'LAN test' } });
  assert.equal(tokenResponse.status, 201, tokenResponse.text);
  const { token } = JSON.parse(tokenResponse.text);
  const adminTokenResponse = await dashboard(lan, '/api/connections/tokens', { headers: lanHeaders, body: { name: 'Admin fixture', permission: 'admin' } });
  assert.equal(adminTokenResponse.status, 201, adminTokenResponse.text);
  const { token: adminToken } = JSON.parse(adminTokenResponse.text);

  function mcpTool(endpoint, headers = {}, name = 'prepare_upload', args = {}) {
    return requestAtPort(mcpPort, endpoint.hostname, endpoint.pathname, {
      Host: endpoint.host, Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json', ...headers,
    }, 'POST', JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }));
  }

  const unauthorized = await mcpTool(lanMcp);
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorized.headers['www-authenticate'], 'Bearer');
  const bearer = { Authorization: `Bearer ${token}` };
  assert.equal((await mcpTool(lanMcp, { ...bearer, Origin: 'https://foreign.example.test' })).status, 403);
  assert.equal((await mcpTool(new URL('http://192.168.50.99:8789/mcp'), {
    ...bearer, 'X-Forwarded-Host': lanMcp.host,
  })).status, 404);

  const metadataPath = '/.well-known/oauth-protected-resource/mcp';
  assert.equal((await requestAtPort(mcpPort, lanMcp.hostname, metadataPath, { Host: lanMcp.host })).status, 404);
  const metadata = await requestAtPort(mcpPort, primaryMcp.hostname, metadataPath, { Host: primaryMcp.host });
  assert.equal(metadata.status, 200, metadata.text);
  assert.equal(JSON.parse(metadata.text).resource, primaryMcp.href);

  for (const endpoint of [primaryMcp, lanMcp]) {
    const users = await mcpTool(endpoint, { Authorization: `Bearer ${adminToken}` }, 'list_users');
    assert.equal(users.status, 200, users.text);
    assert.equal(JSON.parse(users.text).result.structuredContent.result[0].username, user.username);
    const prepared = await mcpTool(endpoint, bearer);
    assert.equal(prepared.status, 200, prepared.text);
    const { uploadId, uploadUrl } = JSON.parse(prepared.text).result.structuredContent.result;
    assert.equal(uploadUrl, new URL(`/upload/${uploadId}`, endpoint).href);
    const upload = await requestAtPort(mcpPort, endpoint.hostname, new URL(uploadUrl).pathname, { Host: endpoint.host });
    assert.equal(upload.status, 200, upload.text);
  }

  await t.test('a public share link launches the isolated app without redirecting', async () => {
    const slug = 'shared-app';
    const alias = `/${slug}`;
    const publicLink = new URL(alias, primary).href;
    const appUrl = new URL(`https://webcat-${slug}.example.com/`);
    const query = '?view=items&source=share%20link';
    const target = new URL(query, appUrl).href;
    const publicRequest = (path, method) => requestAtPort(adminPort, primary.hostname, path, { Host: primary.host }, method);
    const deployed = await mcpTool(primaryMcp, bearer, 'deploy_app', {
      name: 'Share link fixture', slug, html: '<h1>Share link fixture</h1>',
    });
    assert.equal(deployed.status, 200, deployed.text);
    const published = JSON.parse(deployed.text).result;
    assert.ok(!published.isError, deployed.text);
    assert.equal(published.structuredContent.result.url, publicLink);

    const listed = await dashboard(lan, '/api/apps', { headers: lanHeaders });
    const listedApp = JSON.parse(listed.text).apps.find(app => app.slug === slug);
    assert.equal(listedApp.url, publicLink);
    assert.equal(listedApp.openUrl, appUrl.href);

    const installPath = `/api/apps/${slug}/install`;
    assert.equal((await publicRequest(installPath)).status, 401);
    const install = await dashboard(lan, installPath, { headers: lanHeaders });
    assert.equal(install.status, 200, install.text);
    const { url, qrUrl } = JSON.parse(install.text);
    assert.equal(url, appUrl.href);
    assert.equal(qrUrl, `${installPath}-qr`);
    const qr = await dashboard(lan, qrUrl, { headers: lanHeaders });
    assert.equal(qr.status, 200, qr.text);
    assert.match(qr.headers['content-type'], /^image\/png\b/);
    assert.deepEqual(qr.bytes.subarray(0, 8), Buffer.from('89504e470d0a1a0a', 'hex'));
    const launcher = await publicRequest(`${alias}${query}`, 'GET');
    assert.equal(launcher.status, 200, launcher.text);
    assert.equal(launcher.headers.location, undefined);
    assert.equal(launcher.headers['cache-control'], 'no-store');
    assert.match(launcher.headers['content-type'], /^text\/html\b/);
    const directives = launcher.headers['content-security-policy'].split(';').map(directive => directive.trim());
    assert.ok(directives.includes(`frame-src ${appUrl.origin}`));
    const nodes = [parse(launcher.text)];
    for (const node of nodes) nodes.push(...(node.childNodes ?? []));
    const iframe = nodes.find(node => node.tagName === 'iframe');
    assert.ok(iframe, launcher.text);
    const frameAttributes = new Map(iframe.attrs.map(({ name, value }) => [name, value]));
    assert.equal(frameAttributes.get('src'), target);
    assert.ok(frameAttributes.has('sandbox'));
    const sandbox = frameAttributes.get('sandbox').split(/\s+/);
    assert.ok(sandbox.includes('allow-scripts'));
    assert.ok(sandbox.includes('allow-same-origin'));
    assert.ok(!sandbox.some(flag => flag.startsWith('allow-top-navigation')));
    const launchLink = nodes.find(node => node.tagName === 'a' && node.childNodes.some(child => child.value?.includes('Open full app')));
    assert.equal(launchLink?.attrs.find(attribute => attribute.name === 'href')?.value, target);
    const head = await publicRequest(`${alias}${query}`, 'HEAD');
    assert.equal(head.status, 200);
    assert.equal(head.headers.location, undefined);
    assert.equal(head.headers['content-security-policy'], launcher.headers['content-security-policy']);
    assert.equal(head.text, '');
    assert.equal((await dashboard(lan, alias)).status, 404);
    assert.equal((await publicRequest('/missing-app')).status, 404);
    assert.equal((await publicRequest(alias, 'POST')).status, 404);

    const asset = await requestAtPort(appsPort, appUrl.hostname, '/index.html', { Host: appUrl.host });
    assert.equal(asset.status, 200, asset.text);
    assert.match(asset.text, /Share link fixture/);
    assert.equal((await requestAtPort(appsPort, 'shared-app.example.com', '/', { Host: 'shared-app.example.com' })).status, 404);

    const disabled = await dashboard(primary, `/api/apps/${slug}/state`, {
      headers: primaryHeaders, body: { enabled: false },
    });
    assert.equal(disabled.status, 200, disabled.text);
    assert.equal((await publicRequest(alias)).status, 404);
    assert.equal((await requestAtPort(appsPort, appUrl.hostname, '/', { Host: appUrl.host })).status, 404);
  });
});

test('the optional LAN endpoints reject public IPs and unexpected paths at startup', async () => {
  const run = promisify(execFile);
  for (const [name, candidate] of [
    ['WEBCAT_ADMIN_LAN_URL', 'http://8.8.8.8:8787'],
    ['WEBCAT_ADMIN_LAN_URL', 'http://192.168.50.10:8787/path'],
    ['WEBCAT_MCP_LAN_URL', 'http://8.8.8.8:8789/mcp'],
    ['WEBCAT_MCP_LAN_URL', 'http://192.168.50.10:8789/other'],
  ]) {
    await assert.rejects(run(process.execPath, ['dist/main.js'], { timeout: 5000, env: {
      ...process.env, WEBCAT_ADMIN_URL: 'https://webcat.example.test', WEBCAT_ADMIN_LAN_URL: '', WEBCAT_MCP_LAN_URL: '',
      [name]: candidate,
    } }), error => error.code === 1 && error.stderr.includes(name));
  }
});
