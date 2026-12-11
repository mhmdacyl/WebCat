import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Request, RequestHandler, Response } from 'express';
import type { Actor, createAccounts } from './accounts.js';
import type { createDeployments } from './deployments.js';
import { httpError } from './http.js';

type Options = {
  accounts: ReturnType<typeof createAccounts>;
  deploy: ReturnType<typeof createDeployments>;
  adminUrl: URL;
};

type DeployToken = { user_id: number; credential_version: number; created_at: number };

const slugPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const bearerPattern = /^Bearer (wcd_[a-z0-9_-]{43})$/i;
const digest = (token: string) => createHash('sha256').update(token).digest('hex');

function appSlug(request: Request): string {
  const slug = request.params.slug;
  if (typeof slug !== 'string' || !slugPattern.test(slug)) throw httpError(404, 'Application not found.');
  return slug;
}

function setActivityApp(response: Response, slug: string) {
  if (response.locals.activity) response.locals.activity.app = slug;
}

export function createAutomation(db: DatabaseSync, { accounts, deploy, adminUrl }: Options) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS webcat_deploy_tokens (
      slug TEXT PRIMARY KEY REFERENCES webcat_apps(slug) ON DELETE CASCADE,
      digest TEXT NOT NULL UNIQUE,
      user_id INTEGER NOT NULL REFERENCES users(id),
      credential_version INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);

  const lookup = db.prepare('SELECT user_id, credential_version, created_at FROM webcat_deploy_tokens WHERE slug = ?');
  const authenticate = db.prepare('SELECT user_id, credential_version, created_at FROM webcat_deploy_tokens WHERE slug = ? AND digest = ?');
  const save = db.prepare(`
    INSERT INTO webcat_deploy_tokens (slug, digest, user_id, credential_version, created_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(slug) DO UPDATE SET
      digest = excluded.digest, user_id = excluded.user_id, credential_version = excluded.credential_version,
      created_at = excluded.created_at
  `);
  const remove = db.prepare('DELETE FROM webcat_deploy_tokens WHERE slug = ?');

  function publisher(actor: Actor, slug: string) {
    const app = deploy.get(actor, slug);
    if (!app.owned) throw httpError(403, 'Only the app’s publisher can manage its deployments.');
    return app;
  }

  function dashboardPublisher(response: Response, slug: string) {
    const actor = response.locals.actor as Actor | undefined;
    if (!actor) throw httpError(401, 'Sign in to WebCat first.');
    const version = accounts.getCredentialVersion(actor.id);
    if (version === null) throw httpError(401, 'Your account is no longer active.');
    publisher(actor, slug);
    return { actor, version };
  }

  function tokenActor(request: Request, response: Response, slug: string): Actor {
    const headers = request.headersDistinct.authorization;
    const raw = headers?.length === 1 ? bearerPattern.exec(headers[0]!)?.[1] : undefined;
    const token = raw ? authenticate.get(slug, digest(raw)) as DeployToken | undefined : undefined;
    const actor = token && accounts.getCredentialVersion(token.user_id) === token.credential_version
      ? accounts.getActor(token.user_id) : null;
    if (actor) return actor;
    response.set('WWW-Authenticate', 'Bearer');
    throw httpError(401, 'A valid deploy token for this app is required.');
  }

  function tokenStatus(slug: string, createdAt?: number) {
    return {
      createdAt: createdAt === undefined ? null : new Date(createdAt).toISOString(),
      deployUrl: new URL(`/api/automation/apps/${slug}/deploy`, adminUrl).href,
    };
  }

  const getToken: RequestHandler = (request, response) => {
    response.set('Cache-Control', 'no-store');
    const slug = appSlug(request);
    const { actor, version } = dashboardPublisher(response, slug);
    const row = lookup.get(slug) as DeployToken | undefined;
    response.json(tokenStatus(slug, row?.user_id === actor.id && row.credential_version === version ? row.created_at : undefined));
  };

  const createToken: RequestHandler = (request, response) => {
    response.set('Cache-Control', 'no-store');
    const slug = appSlug(request);
    const { actor, version } = dashboardPublisher(response, slug);
    setActivityApp(response, slug);
    const raw = `wcd_${randomBytes(32).toString('base64url')}`;
    const createdAt = Date.now();
    save.run(slug, digest(raw), actor.id, version, createdAt);
    response.status(201).json({ ...tokenStatus(slug, createdAt), token: raw });
  };

  const revokeToken: RequestHandler = (request, response) => {
    response.set('Cache-Control', 'no-store');
    const slug = appSlug(request);
    dashboardPublisher(response, slug);
    setActivityApp(response, slug);
    remove.run(slug);
    response.status(204).end();
  };

  const deployApp: RequestHandler = async (request, response) => {
    response.set('Cache-Control', 'no-store');
    const slug = appSlug(request);
    const actor = tokenActor(request, response, slug);
    response.locals.actor = actor;
    setActivityApp(response, slug);
    const { revision } = publisher(actor, slug);
    if (!request.is('multipart/form-data')) throw httpError(415, 'Send the ZIP as a multipart file field named file.');
    const entry = request.query.entry;
    if (entry !== undefined && (typeof entry !== 'string' || !entry.length || entry.length > 512)) {
      throw httpError(400, 'Specify one launch page of up to 512 characters in the entry query parameter.');
    }
    const { uploadId, entries } = await deploy.stage(request, actor, 'zip');
    const currentActor = tokenActor(request, response, slug);
    if (entry === undefined && entries.length !== 1) throw httpError(400, 'Choose a launch page with the entry query parameter.');
    if (entry !== undefined && !entries.includes(entry)) throw httpError(400, 'The specified launch page is not a candidate in this ZIP.');
    const app = deploy.publish(currentActor, { uploadId, entry, replaceSlug: slug, expectedRevision: revision });
    response.json(app);
  };

  return { deploy: deployApp, getToken, createToken, revokeToken };
}
