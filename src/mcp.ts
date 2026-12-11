import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import express from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { Actor, createAccounts } from './accounts.js';
import type { createDeployments } from './deployments.js';
import type { createOAuth } from './oauth.js';
import { manageScope } from './oauth.js';
import { httpError, noStore } from './http.js';

const ttl = 20 * 60 * 1000;
const maxInlineBytes = 256 * 1024;
const slugInput = z.string().min(1).max(63);
const appName = z.string().min(1).max(120);
const packageFields = {
  uploadId: z.string().max(100).optional().describe('ID returned by prepare_upload after the ZIP has been uploaded.'),
  html: z.string().min(1).max(maxInlineBytes).optional().describe('Contents of a standalone HTML file, up to 256 KiB.'),
  entry: z.string().min(1).max(512).optional().describe('Launch page to select if the bundle has several candidates.'),
  spa: z.boolean().optional().describe('Serve the launch page for otherwise unmatched SPA navigations.'),
};

type Ticket = {
  digest: string;
  user_id: number;
  credential_version: number;
  expires_at: number;
  state: number;
  upload_id: string | null;
  connection_name: string | null;
};
type Connection = { actor: Actor; name: string; permission: 'publish' | 'admin' };
const digest = (key: string) => createHash('sha256').update(key).digest('hex');
const key = () => randomBytes(32).toString('base64url');

function result(value: Record<string, unknown>): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value };
}

function failure(message: string): CallToolResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}

export function createMcp(db: DatabaseSync, options: {
  url: URL;
  lanUrl?: URL;
  accounts: ReturnType<typeof createAccounts>;
  deploy: ReturnType<typeof createDeployments>;
  oauth: ReturnType<typeof createOAuth>;
}) {
  const { url, lanUrl, accounts, deploy, oauth } = options;
  const router = express.Router();
  const challenge = `Bearer resource_metadata="${getOAuthProtectedResourceMetadataUrl(url)}", scope="${manageScope}", error="invalid_token", error_description="Connect your WebCat account to continue"`;
  router.use(noStore);

  db.exec(`CREATE TABLE IF NOT EXISTS mcp_upload_tickets (
    digest TEXT PRIMARY KEY, user_id INTEGER NOT NULL, credential_version INTEGER NOT NULL,
    expires_at INTEGER NOT NULL, state INTEGER NOT NULL DEFAULT 0, upload_id TEXT
  )`);
  db.exec(`
    CREATE TABLE IF NOT EXISTS mcp_upload_attribution (
      ticket_digest TEXT PRIMARY KEY REFERENCES mcp_upload_tickets(digest) ON DELETE CASCADE,
      connection_name TEXT NOT NULL
    );
  `);

  const ticketByDigest = db.prepare(`
    SELECT t.*, a.connection_name FROM mcp_upload_tickets t
    LEFT JOIN mcp_upload_attribution a ON a.ticket_digest = t.digest WHERE t.digest = ?
  `);
  const startUpload = db.prepare('UPDATE mcp_upload_tickets SET state = 1 WHERE digest = ? AND state = 0');
  const finishUpload = db.prepare('UPDATE mcp_upload_tickets SET state = 2, upload_id = ? WHERE digest = ? AND state = 1');
  const resetUpload = db.prepare('UPDATE mcp_upload_tickets SET state = 0 WHERE digest = ? AND state = 1');

  function ticket(value: string) {
    if (!/^[a-zA-Z0-9_-]{43}$/.test(value)) return undefined;
    const row = ticketByDigest.get(digest(value)) as Ticket | undefined;
    if (row && row.expires_at > Date.now() && accounts.getCredentialVersion(row.user_id) === row.credential_version) return row;
    return undefined;
  }

  function requestUrl(req: express.Request) {
    return lanUrl && req.headers.host?.toLowerCase() === lanUrl.host ? lanUrl : url;
  }

  function authenticated(req: express.Request, allowOAuth: boolean): Connection | null {
    const headers = req.headersDistinct.authorization;
    const bearer = headers?.length === 1 ? /^Bearer ([\w-]{20,200})$/i.exec(headers[0]!)?.[1] : undefined;
    if (!bearer) return null;
    const connection = accounts.authenticateMcpToken(bearer);
    if (connection) return connection;
    const actor = allowOAuth ? oauth.actorForAccessToken(bearer) : null;
    return actor ? { actor, name: 'ChatGPT', permission: 'publish' } : null;
  }

  function attributeUpload(res: express.Response, upload: Ticket) {
    const actor = accounts.getActor(upload.user_id);
    if (actor) {
      res.locals.actor = actor;
      res.locals.mcpConnectionName = upload.connection_name;
    }
    return actor;
  }

  router.route('/upload/:key')
    .get((req, res) => {
      const upload = ticket(req.params.key);
      if (!upload || upload.state !== 0 || !attributeUpload(res, upload)) return res.status(404).send('This upload link is unavailable or expired.');
      return res.type('html').send(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Upload a WebCat bundle</title><main><h1>Upload a WebCat bundle</h1>
        <p>Choose a ZIP of ready-to-host web files. After it uploads, return to your chat to publish it.</p>
        <form method="post" enctype="multipart/form-data"><label>ZIP bundle <input required name="file" type="file" accept=".zip,application/zip"></label><button>Upload bundle</button></form></main></html>`);
    })
    .post(async (req, res) => {
      res.locals.activity = { event: 'Upload app bundle' };
      const origin = req.get('Origin');
      if (origin && origin !== requestUrl(req).origin) throw httpError(403, 'Open the WebCat upload page directly.');
      if (!req.is('multipart/form-data')) throw httpError(415, 'Send the ZIP as a multipart file field named file.');
      const upload = ticket(req.params.key);
      const actor = upload && upload.state === 0 ? attributeUpload(res, upload) : null;
      if (!upload || !actor || !startUpload.run(upload.digest).changes) throw httpError(404, 'This upload link is unavailable or expired.');
      try {
        const stage = await deploy.stage(req, actor, 'zip');
        if (!ticket(req.params.key) || !finishUpload.run(stage.uploadId, upload.digest).changes) {
          throw httpError(404, 'This upload link is unavailable or expired.');
        }
        if (req.accepts(['json', 'html']) === 'html') {
          return res.type('html').send('<!doctype html><html lang="en"><meta charset="utf-8"><title>Upload complete</title><h1>Upload complete</h1><p>Return to your chat to publish the app.</p></html>');
        }
        return res.json({ uploadId: req.params.key, entries: stage.entries, name: stage.name });
      } catch (error) {
        resetUpload.run(upload.digest);
        throw error;
      }
    });

  async function packageId(actor: Actor, input: { html?: string; uploadId?: string }) {
    if (Boolean(input.html) === Boolean(input.uploadId)) throw httpError(400, 'Provide either inline HTML or an upload ID.');
    if (input.html) {
      if (Buffer.byteLength(input.html) > maxInlineBytes) throw httpError(413, 'Use a staged ZIP for HTML larger than 256 KiB.');
      return (await deploy.stageHtml(actor, input.html)).uploadId;
    }
    const upload = ticket(input.uploadId ?? '');
    if (!upload || upload.user_id !== actor.id || !upload.upload_id || upload.state !== 2) {
      throw httpError(404, 'No completed upload is available for this ID.');
    }
    return upload.upload_id;
  }

  function prepareUpload(connection: Connection, endpoint: URL) {
    const { actor, name } = connection;
    const version = accounts.getCredentialVersion(actor.id);
    if (version === null) throw httpError(401, 'Your WebCat connection is no longer active.');
    const id = key();
    const rowKey = digest(id);
    const now = Date.now();
    const deadline = now + ttl;
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('DELETE FROM mcp_upload_tickets WHERE expires_at <= ?').run(now);
      const active = db.prepare('SELECT count(*) AS total FROM mcp_upload_tickets WHERE user_id = ?').get(actor.id) as { total: number };
      if (active.total >= 20) throw httpError(429, 'Too many upload links are active. Wait for a link to expire.');
      db.prepare('INSERT INTO mcp_upload_tickets (digest,user_id,credential_version,expires_at) VALUES (?,?,?,?)')
        .run(rowKey, actor.id, version, deadline);
      db.prepare('INSERT INTO mcp_upload_attribution (ticket_digest,connection_name) VALUES (?,?)').run(rowKey, name);
      db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
    return { uploadId: id, uploadUrl: new URL(`/upload/${id}`, endpoint).href, expiresAt: new Date(deadline).toISOString() };
  }

  router.all(url.pathname, express.json({ limit: '2mb' }), async (req, res) => {
    const endpoint = requestUrl(req);
    const origin = req.get('Origin');
    const trustedClientOrigin = endpoint === url && (origin === 'https://chatgpt.com' || origin === 'https://claude.ai');
    if (origin && origin !== endpoint.origin && !trustedClientOrigin) {
      res.locals.activity = { event: 'Reject MCP origin' };
      return res.status(403).json({ error: 'Unrecognized MCP origin.' });
    }
    const allowOAuth = endpoint === url && oauth.enabled;
    const connection = authenticated(req, allowOAuth);
    res.locals.actor = connection?.actor ?? null;
    res.locals.mcpConnectionName = connection?.name ?? null;
    if (!connection && !allowOAuth) {
      res.locals.activity = { event: 'MCP authentication' };
      return res.set('WWW-Authenticate', 'Bearer').status(401).json({ error: 'A WebCat connection token is required.' });
    }
    if (req.method !== 'POST') return res.set('Allow', 'POST').sendStatus(405);
    const server = new McpServer({ name: 'WebCat', version: '0.1.13' }, {
      instructions: 'List deployments or publish a ready-to-host app. Open URLs are public. Only change or replace apps owned by your connected account. For binary or multi-file bundles, prepare a ZIP upload, send its bytes to the returned link, then call deploy_app or update_app with its ID.',
    });
    const securitySchemes = [{ type: 'oauth2', scopes: [manageScope] }];
    const meta = allowOAuth ? { securitySchemes } : undefined;
    const version = connection ? accounts.getCredentialVersion(connection.actor.id) : null;

    function isAdmin(candidate: Connection | null) {
      return candidate?.permission === 'admin' && candidate.actor.role === 'owner';
    }

    function requireConnection(adminOnly = false) {
      const current = authenticated(req, allowOAuth);
      if (!current || current.actor.id !== connection?.actor.id || version === null || accounts.getCredentialVersion(current.actor.id) !== version) {
        throw httpError(401, 'Your WebCat connection is no longer active.');
      }
      if (adminOnly && !isAdmin(current)) throw httpError(403, 'A WebCat Owner admin token is required.');
      return current;
    }

    const publish = async (user: Actor, input: { html?: string; uploadId?: string; replaceSlug?: string }) => {
      const uploadId = await packageId(user, input);
      const current = requireConnection();
      const app = await deploy.publish(current.actor, { ...input, uploadId });
      res.locals.activity.app = app.slug;
      return app;
    };
    async function withActor(event: string, action: (user: Actor, current: Connection) => unknown, adminOnly = false): Promise<CallToolResult> {
      res.locals.activity = { event };
      if (!connection) {
        res.locals.activity.level = 'warning';
        return { ...failure('Connect your WebCat account first.'), _meta: { 'mcp/www_authenticate': [challenge] } };
      }
      try {
        const current = requireConnection(adminOnly);
        return result({ result: await action(current.actor, current) });
      } catch (err) {
        if (err instanceof Error && 'status' in err && typeof err.status === 'number' && err.status >= 400 && err.status < 500) {
          res.locals.activity.level = 'warning';
          return failure(err.message);
        }
        res.locals.activity.level = 'error';
        console.error('WebCat tool failed', event);
        return failure('WebCat could not complete the operation.');
      }
    }
    function withAdminApp(event: string, slug: string, action: (user: Actor) => unknown) {
      return withActor(event, user => {
        res.locals.activity.app = slug;
        return action(user);
      }, true);
    }

    server.registerTool('list_apps', {
      title: 'List WebCat apps', description: 'Show app names, owners, publication status, and links for apps visible to your connection.', annotations: { readOnlyHint: true, openWorldHint: false }, _meta: meta,
    }, () => withActor('List apps', user => {
      const apps = deploy.list(user);
      return user.role === 'owner' ? apps : apps.filter(app => app.owned);
    }));
    server.registerTool('get_app', {
      title: 'Inspect a WebCat app', description: 'Read a WebCat deployment by its slug.', inputSchema: { slug: slugInput }, annotations: { readOnlyHint: true, openWorldHint: false }, _meta: meta,
    }, ({ slug }) => withActor('Inspect app', user => {
      const app = deploy.get(user, slug);
      if (user.role !== 'owner' && !app.owned) throw httpError(404, 'Application not found.');
      res.locals.activity.app = app.slug;
      return app;
    }));
    server.registerTool('prepare_upload', {
      title: 'Prepare a WebCat ZIP upload', description: 'Create a temporary upload link. POST the ZIP as the multipart file field or open the link in a browser.',
      annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: false }, _meta: meta,
    }, () => withActor('Prepare app upload', (_user, current) => prepareUpload(current, endpoint)));
    server.registerTool('deploy_app', {
      title: 'Publish a WebCat app', description: 'Publish a new public app from inline HTML or a finished ZIP upload. Returns the live URL.',
      inputSchema: { ...packageFields, name: appName.optional(), slug: slugInput.optional() }, annotations: { destructiveHint: false, openWorldHint: true }, _meta: meta,
    }, input => withActor('Publish app', user => publish(user, input)));
    server.registerTool('update_app', {
      title: 'Update a WebCat app', description: 'Replace files for an app owned by your account. Its published URL is retained.',
      inputSchema: { ...packageFields, slug: slugInput, expectedRevision: z.number().int().positive().optional() }, annotations: { destructiveHint: true, openWorldHint: true }, _meta: meta,
    }, input => withActor('Update app', user => publish(user, { ...input, replaceSlug: input.slug })));

    if (isAdmin(connection)) {
      server.registerTool('set_app_state', {
        title: 'Change WebCat app visibility', description: 'Enable or disable a WebCat app owned by your account.',
        inputSchema: { slug: slugInput, enabled: z.boolean() }, annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: true },
      }, ({ slug, enabled }) => withAdminApp(enabled ? 'Enable app' : 'Disable app', slug, user => deploy.setState(user, slug, enabled)));
      server.registerTool('list_app_revisions', {
        title: 'List WebCat app revisions', description: 'List retained revisions for an app owned by your account.',
        inputSchema: { slug: slugInput }, annotations: { readOnlyHint: true, openWorldHint: false },
      }, ({ slug }) => withAdminApp('List app revisions', slug, user => deploy.listRevisions(user, slug)));
      server.registerTool('activate_app_revision', {
        title: 'Activate a WebCat app revision', description: 'Serve a retained revision for an app owned by your account.',
        inputSchema: { slug: slugInput, revision: z.number().int().positive(), expectedRevision: z.number().int().positive().optional() },
        annotations: { destructiveHint: true, openWorldHint: true },
      }, ({ slug, revision, expectedRevision }) => withAdminApp('Activate app revision', slug, user => deploy.activateRevision(user, slug, revision, expectedRevision)));
      server.registerTool('remove_app', {
        title: 'Remove a WebCat app', description: 'Remove an app and its retained revisions using the WebCat Owner account.',
        inputSchema: { slug: slugInput }, annotations: { destructiveHint: true, openWorldHint: true },
      }, ({ slug }) => withAdminApp('Remove app', slug, user => {
        deploy.remove(user, slug);
        return { slug, removed: true };
      }));
      server.registerTool('list_users', {
        title: 'List active WebCat users', description: 'List the active Owner and member accounts.',
        annotations: { readOnlyHint: true, openWorldHint: false },
      }, () => withActor('List users', user => accounts.listUsers(user), true));
      server.registerTool('create_member', {
        title: 'Create a WebCat member', description: 'Add a member account with a username and initial password.',
        inputSchema: { username: z.string().min(3).max(32), password: z.string().min(12).max(128) },
        annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: false },
      }, ({ username, password }) => withActor('Create user', user => accounts.createMember(user, username, password, () => { requireConnection(true); }), true));
      server.registerTool('remove_member', {
        title: 'Remove a WebCat member', description: 'Remove a member account by its ID and revoke its credentials.',
        inputSchema: { id: z.number().int().positive() }, annotations: { destructiveHint: true, openWorldHint: false },
      }, ({ id }) => withActor('Remove user', user => {
        accounts.removeMember(user, id);
        return { id, removed: true };
      }, true));
    }

    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => { void server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });

  return router;
}
