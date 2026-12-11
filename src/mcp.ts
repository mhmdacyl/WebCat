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

type Ticket = { user_id: number; credential_version: number; expires_at: number; state: number; upload_id: string | null };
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

  function ticket(value: string) {
    if (!/^[a-zA-Z0-9_-]{43}$/.test(value)) return undefined;
    const row = db.prepare('SELECT * FROM mcp_upload_tickets WHERE digest = ?').get(digest(value)) as Ticket | undefined;
    if (row && row.expires_at > Date.now() && accounts.getCredentialVersion(row.user_id) === row.credential_version) return row;
    return undefined;
  }

  function requestUrl(req: express.Request) {
    return lanUrl && req.headers.host?.toLowerCase() === lanUrl.host ? lanUrl : url;
  }

  function authenticated(req: express.Request, allowOAuth: boolean) {
    const bearer = /^Bearer ([\w-]{20,200})$/i.exec(req.get('Authorization') || '')?.[1];
    return bearer ? accounts.authenticateToken(bearer) ?? (allowOAuth ? oauth.actorForAccessToken(bearer) : null) : null;
  }

  router.route('/upload/:key')
    .get((req, res) => {
      const upload = ticket(req.params.key);
      if (!upload || upload.state !== 0) return res.status(404).send('This upload link is unavailable or expired.');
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
      const actor = upload ? accounts.getActor(upload.user_id) : null;
      if (!upload || !actor || upload.state !== 0) throw httpError(404, 'This upload link is unavailable or expired.');
      res.locals.actor = actor;
      const rowKey = digest(req.params.key);
      db.prepare('UPDATE mcp_upload_tickets SET state = 1 WHERE digest = ?').run(rowKey);
      try {
        const stage = await deploy.stage(req, actor, 'zip');
        db.prepare('UPDATE mcp_upload_tickets SET state = 2, upload_id = ? WHERE digest = ?').run(stage.uploadId, rowKey);
        if (req.accepts(['json', 'html']) === 'html') {
          return res.type('html').send('<!doctype html><html lang="en"><meta charset="utf-8"><title>Upload complete</title><h1>Upload complete</h1><p>Return to your chat to publish the app.</p></html>');
        }
        return res.json({ uploadId: req.params.key, entries: stage.entries, name: stage.name });
      } catch (error) {
        db.prepare('UPDATE mcp_upload_tickets SET state = 0 WHERE digest = ?').run(rowKey);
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

  router.all(url.pathname, express.json({ limit: '2mb' }), async (req, res) => {
    const endpoint = requestUrl(req);
    const origin = req.get('Origin');
    const trustedClientOrigin = endpoint === url && (origin === 'https://chatgpt.com' || origin === 'https://claude.ai');
    if (origin && origin !== endpoint.origin && !trustedClientOrigin) {
      res.locals.activity = { event: 'Reject MCP origin' };
      return res.status(403).json({ error: 'Unrecognized MCP origin.' });
    }
    const allowOAuth = endpoint === url && oauth.enabled;
    const actor = authenticated(req, allowOAuth);
    res.locals.actor = actor;
    if (!actor && !allowOAuth) {
      res.locals.activity = { event: 'MCP authentication' };
      return res.set('WWW-Authenticate', 'Bearer').status(401).json({ error: 'A WebCat connection token is required.' });
    }
    if (req.method !== 'POST') return res.set('Allow', 'POST').sendStatus(405);
    const server = new McpServer({ name: 'WebCat', version: '0.1.10' }, {
      instructions: 'List deployments or publish a ready-to-host app. Open URLs are public. Only change or replace apps owned by your connected account. For binary or multi-file bundles, prepare a ZIP upload, send its bytes to the returned link, then call deploy_app or update_app with its ID.',
    });
    const securitySchemes = [{ type: 'oauth2', scopes: [manageScope] }];
    const meta = allowOAuth ? { securitySchemes } : undefined;
    const version = actor ? accounts.getCredentialVersion(actor.id) : null;
    const publish = async (user: Actor, input: { html?: string; uploadId?: string; replaceSlug?: string }) => {
      const uploadId = await packageId(user, input);
      if (version === null || accounts.getCredentialVersion(user.id) !== version) throw httpError(401, 'Your WebCat connection is no longer active.');
      const app = await deploy.publish(user, { ...input, uploadId });
      res.locals.activity.app = app.slug;
      return app;
    };
    async function withActor(event: string, action: (user: Actor) => unknown | Promise<unknown>): Promise<CallToolResult> {
      res.locals.activity = { event };
      if (!actor) {
        res.locals.activity.level = 'warning';
        return { ...failure('Connect your WebCat account first.'), _meta: { 'mcp/www_authenticate': [challenge] } };
      }
      try {
        return result({ result: await action(actor) });
      } catch (err) {
        if (err instanceof Error && 'status' in err && typeof err.status === 'number' && err.status >= 400 && err.status < 500) {
          res.locals.activity.level = 'warning';
          return failure(err.message);
        }
        res.locals.activity.level = 'error';
        console.error('WebCat tool failed', err);
        return failure('WebCat could not complete the operation.');
      }
    }
    server.registerTool('list_apps', {
      title: 'List WebCat apps', description: 'Show app names, owners, publication status, and links.', annotations: { readOnlyHint: true, openWorldHint: false }, _meta: meta,
    }, () => withActor('List apps', user => deploy.list(user)));
    server.registerTool('get_app', {
      title: 'Inspect a WebCat app', description: 'Read a WebCat deployment by its slug.', inputSchema: { slug: slugInput }, annotations: { readOnlyHint: true, openWorldHint: false }, _meta: meta,
    }, ({ slug }) => withActor('Inspect app', user => {
      const app = deploy.get(user, slug);
      res.locals.activity.app = app.slug;
      return app;
    }));
    server.registerTool('prepare_upload', {
      title: 'Prepare a WebCat ZIP upload', description: 'Create a temporary upload link. POST the ZIP as the multipart file field or open the link in a browser.',
      annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: false }, _meta: meta,
    }, () => withActor('Prepare app upload', user => {
      const id = key();
      const deadline = Date.now() + ttl;
      db.prepare('DELETE FROM mcp_upload_tickets WHERE expires_at <= ?').run(Date.now());
      const active = db.prepare('SELECT count(*) AS total FROM mcp_upload_tickets WHERE user_id = ?').get(user.id) as { total: number };
      if (active.total >= 20) throw httpError(429, 'Too many upload links are active. Wait for a link to expire.');
      db.prepare('INSERT INTO mcp_upload_tickets (digest,user_id,credential_version,expires_at) VALUES (?,?,?,?)')
        .run(digest(id), user.id, accounts.getCredentialVersion(user.id), deadline);
      return { uploadId: id, uploadUrl: new URL(`/upload/${id}`, endpoint).href, expiresAt: new Date(deadline).toISOString() };
    }));
    server.registerTool('deploy_app', {
      title: 'Publish a WebCat app', description: 'Publish a new public app from inline HTML or a finished ZIP upload. Returns the live URL.',
      inputSchema: { ...packageFields, name: appName.optional(), slug: slugInput.optional() }, annotations: { destructiveHint: false, openWorldHint: true }, _meta: meta,
    }, input => withActor('Publish app', user => publish(user, input)));
    server.registerTool('update_app', {
      title: 'Update a WebCat app', description: 'Replace files for an app owned by your account. Its published URL is retained.',
      inputSchema: { ...packageFields, slug: slugInput, expectedRevision: z.number().int().positive().optional() }, annotations: { destructiveHint: true, openWorldHint: true }, _meta: meta,
    }, input => withActor('Update app', user => publish(user, { ...input, replaceSlug: input.slug })));

    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => { void server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });

  return router;
}
