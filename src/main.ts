import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { isIPv4 } from 'node:net';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import express from 'express';
import QRCode from 'qrcode';
import { z } from 'zod';
import { createAccounts } from './accounts.js';
import { activityEvent, activityLevels, activitySources, createActivity } from './activity.js';
import { createAutomation } from './automation.js';
import { createBackups } from './backup.js';
import { createDeployments } from './deployments.js';
import { browserOnly, exactHost, handleError, httpError, noStore } from './http.js';
import { appView } from './launch.js';
import { createMcp } from './mcp.js';
import { createOAuth } from './oauth.js';
import { createStorage } from './storage.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const publicDir = join(root, 'public');
const configuration = process.env;

function port(value: string | undefined, fallback: number) {
  const number = Number(value ?? fallback);
  if (!Number.isInteger(number) || number < 1 || number > 65535) throw new Error('WebCat ports must be between 1 and 65535.');
  return number;
}

function secret(name: string) {
  const file = configuration[`${name}_FILE`];
  const value = configuration[name];
  if (file && value) throw new Error(`Set ${name} or ${name}_FILE individually.`);
  return file ? readFileSync(file, 'utf8').trimEnd() : value || '';
}

function endpoint(value: string, path: string, name: string) {
  const url = new URL(value);
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname.endsWith('.localhost');
  if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:')) || url.pathname !== path ||
    url.username || url.password || url.search || url.hash) throw new Error(`Set ${name} to an HTTPS URL with the expected path ${path}.`);
  return url;
}

function lanEndpoint(value: string | undefined, path: '/' | '/mcp', name: string) {
  if (!value) return undefined;
  const address = /^http:\/\/(\d{1,3}(?:\.\d{1,3}){3})(?::[1-9]\d{0,4})?(?:\/mcp|\/)?$/.exec(value)?.[1];
  if (address && isIPv4(address) && URL.canParse(value)) {
    const url = new URL(value);
    const [first, second] = address.split('.').map(Number);
    const privateAddress = first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168);
    if (privateAddress && url.pathname === path) return url;
  }
  throw new Error(`Set ${name} to an HTTP URL with a private IPv4 address and the expected path ${path}.`);
}

function secureHeaders(app: express.Express) {
  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    res.set({
      'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; manifest-src 'self'; form-action 'self' https://chatgpt.com; frame-ancestors 'none'; base-uri 'none'",
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
    });
    next();
  });
}

function parsed<T>(schema: z.ZodType<T>, payload: unknown) {
  const result = schema.safeParse(payload);
  if (!result.success) throw httpError(400, result.error.issues.map(issue => `${issue.path.join('.') || 'Request'} ${issue.message}`).join('. '));
  return result.data;
}

const adminPort = port(configuration.WEBCAT_ADMIN_PORT, 8787);
const appsPort = port(configuration.WEBCAT_APPS_PORT, 8788);
const mcpPort = port(configuration.WEBCAT_MCP_PORT, 8789);
const adminUrl = endpoint(configuration.WEBCAT_ADMIN_URL || `http://localhost:${adminPort}`, '/', 'WEBCAT_ADMIN_URL');
const adminLanUrl = lanEndpoint(configuration.WEBCAT_ADMIN_LAN_URL, '/', 'WEBCAT_ADMIN_LAN_URL');
const adminOrigins = new Map([[adminUrl.host, adminUrl.origin]]);
if (adminLanUrl) {
  if (adminOrigins.has(adminLanUrl.host)) throw new Error('Use distinct hostnames or ports for the two WebCat dashboard URLs.');
  adminOrigins.set(adminLanUrl.host, adminLanUrl.origin);
}
const mcpUrl = endpoint(configuration.WEBCAT_MCP_URL || `http://localhost:${mcpPort}/mcp`, '/mcp', 'WEBCAT_MCP_URL');
const mcpLanUrl = lanEndpoint(configuration.WEBCAT_MCP_LAN_URL, '/mcp', 'WEBCAT_MCP_LAN_URL');
if (mcpLanUrl?.host === mcpUrl.host) throw new Error('Use distinct hostnames or ports for the two WebCat MCP URLs.');
const appsDomain = (configuration.WEBCAT_APPS_DOMAIN || 'apps.localhost').toLowerCase();
const appHostPrefix = configuration.WEBCAT_APP_HOST_PREFIX || '';
const shareUrl = configuration.WEBCAT_SHARE_URL ? endpoint(configuration.WEBCAT_SHARE_URL, '/', 'WEBCAT_SHARE_URL') : undefined;
const localApps = appsDomain.endsWith('.localhost');
const oauthRedirect = configuration.WEBCAT_OAUTH_REDIRECT_URI || 'https://chatgpt.com/connector_platform_oauth_redirect';
const oauthSecret = secret('WEBCAT_OAUTH_CLIENT_SECRET');
const oauthClientId = configuration.WEBCAT_OAUTH_CLIENT_ID || 'webcat-chatgpt';
const setupKey = secret('WEBCAT_SETUP_KEY');
const dataRoot = resolve(configuration.WEBCAT_DATA_DIR || 'data');

if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/.test(appsDomain)) {
  throw new Error('Set WEBCAT_APPS_DOMAIN to an app domain without a leading wildcard.');
}
if (appHostPrefix && !/^[a-z0-9][a-z0-9-]{0,28}-$/.test(appHostPrefix)) {
  throw new Error('Set WEBCAT_APP_HOST_PREFIX to a lowercase hostname prefix ending in a hyphen, up to 30 characters.');
}
if (shareUrl && (shareUrl.origin !== adminUrl.origin || shareUrl.protocol !== 'https:')) {
  throw new Error('Set WEBCAT_SHARE_URL to the canonical HTTPS dashboard origin.');
}
if ([adminUrl.hostname, mcpUrl.hostname].some(host => host === appsDomain || (host.endsWith(`.${appsDomain}`) && host.startsWith(appHostPrefix)))) {
  throw new Error('Use separate hostnames for app hosting and the WebCat dashboard and MCP service.');
}
if (new Set([adminPort, appsPort, mcpPort]).size !== 3) throw new Error('WebCat listeners each need a distinct port.');
if (oauthSecret && (oauthSecret.length < 24 || new URL(oauthRedirect).protocol !== 'https:')) {
  throw new Error('ChatGPT OAuth requires a secret of at least 24 characters and an HTTPS redirect URI.');
}

const dashboardAssets = createHash('sha256');
for (const asset of ['app.css', 'workspace.css', 'app.js']) {
  dashboardAssets.update(readFileSync(join(publicDir, asset)));
}
const touchIcon = readFileSync(join(publicDir, 'webcat-icon-180.png'));
const touchIconVersion = createHash('sha256').update(touchIcon).digest('hex').slice(0, 16);
const dashboardHtml = readFileSync(join(publicDir, 'index.html'), 'utf8')
  .replaceAll('{{adminOrigin}}', adminUrl.origin)
  .replaceAll('{{touchIconVersion}}', touchIconVersion)
  .replaceAll('{{assetVersion}}', dashboardAssets.digest('hex').slice(0, 16));
const storage = createStorage(dataRoot);
const activity = createActivity(dataRoot, configuration.WEBCAT_TRUSTED_PROXY_IPS);
process.on('uncaughtExceptionMonitor', () => { activity.record({ source: 'server', event: 'Unhandled process error', level: 'error' }); });
const bind = configuration.WEBCAT_BIND_ADDRESS || '127.0.0.1';
const setupDigest = createHash('sha256').update(setupKey).digest();
const setupMatches = (value: string) => setupKey.length >= 24 && timingSafeEqual(setupDigest, createHash('sha256').update(value).digest());
let restoring = false;
let stopping = false;

function startWebcat(instance: string | null) {
  const dataDir = storage.activeDirectory(instance);
  const db = new DatabaseSync(join(dataDir, 'webcat.sqlite'));
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  const accounts = createAccounts(db, {
    adminOrigin: adminUrl.origin, lanOrigin: adminLanUrl?.origin, secureCookies: adminUrl.protocol === 'https:', setupKey,
  });
  if (!accounts.hasOwner() && setupKey.length < 24) throw new Error('Set a WEBCAT_SETUP_KEY of at least 24 characters for first-Owner setup.');
  const deploy = createDeployments(db, {
    dataDir, appsDomain, appHostPrefix, shareUrl, appScheme: localApps ? 'http' : 'https', appPort: localApps ? appsPort : undefined,
    isActiveUser: id => Boolean(accounts.getActor(id)),
  });
  const oauth = createOAuth(db, accounts, mcpUrl, { clientId: oauthClientId, clientSecret: oauthSecret, redirectUri: oauthRedirect });
  const automation = createAutomation(db, { accounts, deploy, adminUrl });
  const backup = createBackups(db, { dataDir, dataRoot, pinRevisions: deploy.pinRevisions });

  const admin = express();
  secureHeaders(admin);
  if (shareUrl) {
    admin.get('/:slug', (req, res, next) => {
      if (req.headers.host?.toLowerCase() !== shareUrl.host) return next();
      const app = deploy.publicApp(req.params.slug);
      if (!app) return next();
      const url = new URL(app.url);
      const search = req.originalUrl.indexOf('?');
      if (search !== -1) url.search = req.originalUrl.slice(search);
      res.set({
        'Cache-Control': 'no-store',
        'Content-Security-Policy': `default-src 'none'; style-src 'self'; frame-src ${url.origin}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
      }).type('html').send(appView(app.name, url));
    });
  }
  admin.get('/healthz', (_req, res) => { res.type('text').send('ok'); });
  admin.use(exactHost(...adminOrigins.keys()));
  admin.use(activity.requests('dashboard'));
  admin.put('/api/automation/apps/:slug/deploy', noStore, activityEvent('Deploy from GitHub Actions'), automation.deploy);
  admin.use('/api', noStore, browserOnly(req => adminOrigins.get(req.get('Host')?.toLowerCase() ?? '')), express.json({ limit: '32kb' }));
  admin.post('/api/backup/restore', activityEvent('Restore backup'), async (req, res) => {
    const initial = !accounts.hasOwner();
    const actor = accounts.getSession(req);
    res.locals.actor = actor;
    if (!initial && !actor) throw httpError(401, 'Sign in to WebCat first.');
    if (!initial && actor?.role !== 'owner') throw httpError(403, 'Only the WebCat Owner can restore a backup.');
    if (restoring || stopping) throw httpError(409, 'WebCat is already preparing a restore.');
    if (!req.is('multipart/form-data')) throw httpError(415, 'Choose a WebCat backup ZIP.');
    restoring = true;
    let staged: string | undefined;
    try {
      staged = await backup.stageRestore(req, initial, setupMatches);
      if ((initial && accounts.hasOwner()) || (!initial && accounts.getSession(req)?.role !== 'owner')) {
        throw httpError(409, 'The account state changed during upload. Sign in as Owner and try the restore again.');
      }
      const next = storage.install(staged);
      storage.activate(next);
      res.status(202).json({ restored: true, restarting: true });
      setImmediate(() => { void reloadInstance(instance, next); });
    } catch (error) {
      restoring = false;
      if (staged) await rm(staged, { recursive: true, force: true });
      throw error;
    }
  });
  admin.use('/api', accounts.router);
  admin.use('/api', (req, res, next) => {
    const actor = accounts.getSession(req);
    if (!actor) throw httpError(401, 'Sign in to WebCat first.');
    res.locals.actor = actor;
    next();
  });

  const appFields = {
    uploadId: z.string().min(1).max(100), entry: z.string().min(1).max(512).optional(), spa: z.boolean().optional(),
  };
  const createInput = z.object({ ...appFields, name: z.string().trim().min(1).max(120).optional(), slug: z.string().trim().min(1).max(63).optional() });
  const updateInput = z.object({ ...appFields, expectedRevision: z.number().int().positive().optional() });
  const activateInput = z.object({ expectedRevision: z.number().int().positive().optional() });
  const revisionNumber = z.string().regex(/^[1-9]\d*$/).transform(Number).pipe(z.number().int().positive());
  admin.get('/api/config', (req, res) => {
    const connectionUrl = mcpLanUrl && req.headers.host?.toLowerCase() === adminLanUrl?.host ? mcpLanUrl : mcpUrl;
    const mcpUsesLan = connectionUrl === mcpLanUrl;
    const remote = mcpUrl.protocol === 'https:';
    res.json({
      mcpUrl: connectionUrl.href, mcpUsesLan, oauthClientId, oauthConfigured: !mcpUsesLan && oauth.enabled,
      mcpRemoteUrl: remote ? mcpUrl.href : null,
      mcpLanUrl: mcpLanUrl?.href ?? null,
      mcpLocalUrl: remote ? null : mcpUrl.href,
      remoteOAuthConfigured: remote && oauth.enabled,
    });
  });
  admin.get('/api/activity', (req, res) => {
    if (res.locals.actor.role !== 'owner') throw httpError(403, 'Only the WebCat Owner can view activity.');
    const filters = parsed(z.object({
      limit: z.coerce.number().int().min(1).max(500).default(100),
      level: z.enum(activityLevels).optional(),
      source: z.enum(activitySources).optional(),
      search: z.string().trim().max(120).optional(),
    }), req.query);
    res.json({ events: activity.list(filters) });
  });
  admin.get('/api/backup', activityEvent('Export backup'), async (_req, res) => {
    if (res.locals.actor.role !== 'owner') throw httpError(403, 'Only the WebCat Owner can export a backup.');
    await backup.exportTo(res);
  });
  admin.get('/api/apps', (_req, res) => { res.json({ apps: deploy.list(res.locals.actor) }); });
  admin.post('/api/apps/import', activityEvent('Import app files'), async (req, res) => {
    if (!req.is('multipart/form-data')) throw httpError(415, 'Choose an HTML file, ZIP, or ready-to-host folder.');
    res.status(201).json(await deploy.stage(req, res.locals.actor));
  });
  admin.post('/api/apps', activityEvent('Publish app'), async (req, res) => {
    const app = await deploy.publish(res.locals.actor, parsed(createInput, req.body));
    res.locals.activity.app = app.slug;
    res.status(201).json(app);
  });
  admin.get('/api/apps/:slug', (req, res) => { res.json(deploy.get(res.locals.actor, req.params.slug)); });
  admin.get('/api/apps/:slug/install', (req, res) => {
    const app = deploy.get(res.locals.actor, req.params.slug);
    if (!app.enabled) throw httpError(404, 'Publish this app before using its install link.');
    res.json({ url: app.openUrl, qrUrl: `/api/apps/${app.slug}/install-qr` });
  });
  admin.get('/api/apps/:slug/install-qr', async (req, res) => {
    const app = deploy.get(res.locals.actor, req.params.slug);
    if (!app.enabled) throw httpError(404, 'Publish this app before using its install link.');
    const png = await QRCode.toBuffer(app.openUrl, { width: 320, errorCorrectionLevel: 'M' });
    res.type('png').send(png);
  });
  admin.get('/api/apps/:slug/revisions', (req, res) => {
    res.json({ revisions: deploy.listRevisions(res.locals.actor, req.params.slug) });
  });
  admin.post('/api/apps/:slug/revisions/:revision/activate', activityEvent('Activate revision'), (req, res) => {
    const revision = parsed(revisionNumber, req.params.revision);
    const { expectedRevision } = parsed(activateInput, req.body ?? {});
    const app = deploy.activateRevision(res.locals.actor, req.params.slug, revision, expectedRevision);
    res.locals.activity.app = app.slug;
    res.json(app);
  });
  admin.get('/api/apps/:slug/deploy-token', automation.getToken);
  admin.post('/api/apps/:slug/deploy-token', activityEvent('Create deploy token'), automation.createToken);
  admin.delete('/api/apps/:slug/deploy-token', activityEvent('Revoke deploy token'), automation.revokeToken);
  admin.get('/api/apps/:slug/icon', async (req, res, next) => {
    const icon = await deploy.icon(req.params.slug);
    if (!icon) return res.sendStatus(404);
    res.set({
      'Content-Type': icon.type,
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox; frame-ancestors 'none'",
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Cache-Control': 'private, no-cache',
    });
    res.sendFile(icon.file, { cacheControl: false }, error => { if (error) next(error); });
  });
  admin.post('/api/apps/:slug/update', activityEvent('Update app'), async (req, res) => {
    const app = await deploy.publish(res.locals.actor, { ...parsed(updateInput, req.body), replaceSlug: req.params.slug });
    res.locals.activity.app = app.slug;
    res.json(app);
  });
  admin.post('/api/apps/:slug/state', activityEvent('Change app state'), (req, res) => {
    const { enabled } = parsed(z.object({ enabled: z.boolean() }), req.body);
    const app = deploy.setState(res.locals.actor, req.params.slug, enabled);
    res.locals.activity = { event: enabled ? 'Enable app' : 'Disable app', app: app.slug };
    res.json(app);
  });
  admin.post('/api/apps/:slug/rollback', activityEvent('Roll back app'), (req, res) => {
    const app = deploy.rollback(res.locals.actor, req.params.slug);
    res.locals.activity.app = app.slug;
    res.json(app);
  });
  admin.delete('/api/apps/:slug', activityEvent('Remove app'), (req, res) => {
    deploy.remove(res.locals.actor, req.params.slug);
    res.locals.activity.app = req.params.slug;
    res.sendStatus(204);
  });
  admin.use('/api', (_req, res) => { res.status(404).json({ error: 'This WebCat operation was not found.' }); });
  admin.get('/logo.png', (_req, res) => { res.sendFile(join(root, 'WebCat Globe Orbit Logo.png')); });
  admin.get(['/apple-touch-icon.png', '/apple-touch-icon-180x180.png', '/apple-touch-icon-precomposed.png'], (_req, res) => {
    res.set('Cache-Control', 'no-cache').type('png').send(touchIcon);
  });
  admin.get(['/', '/index.html'], (_req, res) => { res.set('Cache-Control', 'no-cache').type('html').send(dashboardHtml); });
  admin.use(express.static(publicDir, { dotfiles: 'deny', index: false }));
  admin.use(handleError);

  const apps = express();
  apps.disable('x-powered-by');
  apps.use(activity.requests('apps'));
  apps.use(deploy.apps);
  apps.use(handleError);

  const mcp = express();
  secureHeaders(mcp);
  mcp.use(exactHost(...(mcpLanUrl ? [mcpUrl.host, mcpLanUrl.host] : [mcpUrl.host])));
  mcp.use(activity.requests('mcp'));
  mcp.use((req, res, next) => {
    if (req.headers.host?.toLowerCase() === mcpUrl.host) oauth.router(req, res, next);
    else next();
  });
  mcp.use(createMcp(db, { url: mcpUrl, lanUrl: mcpLanUrl, accounts, deploy, oauth }));
  mcp.use(handleError);

  const servers = [createServer({ requestTimeout: 60 * 60 * 1000 }, admin), createServer(apps), createServer(mcp)];
  let listening = 0;
  for (const [index, listenPort] of [adminPort, appsPort, mcpPort].entries()) {
    servers[index].listen(listenPort, bind, () => {
      console.log(`WebCat listening on ${bind}:${listenPort}`);
      if (++listening === servers.length) activity.record({ source: 'server', event: 'WebCat started' });
    });
  }
  let closed: Promise<void> | undefined;
  async function close() {
    deploy.close();
    const timer = setTimeout(() => servers.forEach(server => server.closeAllConnections()), 3000);
    timer.unref();
    try {
      await Promise.all(servers.map(server => new Promise<void>(done => server.close(() => done()))));
    } finally {
      clearTimeout(timer);
      db.close();
    }
  }
  return { close: () => closed ??= close() };
}

let running = startWebcat(storage.current());

async function reloadInstance(previous: string | null, next: string) {
  if (stopping) return;
  try {
    await running.close();
    if (!stopping) running = startWebcat(next);
  } catch (error) {
    console.error('WebCat could not start the restored instance.', error);
    activity.record({ source: 'server', event: 'Restored instance failed to start', level: 'error' });
    storage.activate(previous);
    if (!stopping) running = startWebcat(previous);
  } finally {
    restoring = false;
  }
}

function shutdown() {
  if (stopping) return;
  stopping = true;
  activity.record({ source: 'server', event: 'WebCat stopping' });
  const timer = setTimeout(() => process.exit(1), 10_000);
  timer.unref();
  void running.close().finally(() => {
    activity.close();
    clearTimeout(timer);
  });
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
