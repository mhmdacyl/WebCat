import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, renameSync, statSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { extname, join, posix, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { Router, type Request, type Response } from 'express';
import mime from 'mime-types';
import type { Actor } from './accounts.js';
import { entryUrl, safeRequestPath } from './deployment/asset-paths.js';
import { findHostedIcon } from './deployment/icons.js';
import { importPackage, indexNames, inspectInlineHtml, problem, type LaunchPage, type Package, type UploadKind } from './deployment/packages.js';

const uploadLifetime = 30 * 60 * 1000;
const retentionPeriod = 5 * 60 * 1000;
export const retainedRevisionLimit = 5;
const validSlug = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const validId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const iconCacheLimit = 256;
const cleanName = (value: string) => value.normalize('NFC').replace(/[\u0000-\u001f\u007f]/gu, '').trim();

type Settings = {
  dataDir: string;
  appsDomain: string;
  appScheme: string;
  appPort?: string | number;
  appHostPrefix?: string;
  shareUrl?: URL;
  isActiveUser: (id: number) => boolean;
};
type Publish = {
  uploadId: string;
  name?: string;
  slug?: string;
  entry?: string;
  spa?: boolean;
  replaceSlug?: string;
  expectedRevision?: number;
};
type App = {
  slug: string;
  name: string;
  owner: string;
  owned: boolean;
  url: string;
  openUrl: string;
  enabled: boolean;
  revision: number;
  canRollback: boolean;
  canRemove: boolean;
  size: number;
  updatedAt: string;
  spa: boolean;
};
type Row = {
  slug: string;
  name: string;
  owner_id: number;
  owner_name: string;
  enabled: number;
  updated_at: number;
  active: string;
  previous: string | null;
  next_revision: number;
  number: number;
  root: string;
  entry: string;
  size: number;
  spa: number;
};
type Staged = {
  id: string;
  owner_id: number;
  expires_at: number;
  pages: string;
  size: number;
  request_key: string | null;
  receipt: string | null;
};
type Revision = { id: string; number: number; size: number };

function statOrMissing(path: string) {
  try {
    return statSync(path);
  } catch (error) {
    if (error instanceof Error && 'code' in error && ['ENOENT', 'ENOTDIR', 'ENAMETOOLONG'].includes(String(error.code))) return;
    throw error;
  }
}

function navigation(request: Request): boolean {
  const mode = request.get('Sec-Fetch-Mode');
  return mode ? mode === 'navigate' : /\btext\/html\b/i.test(request.get('Accept') ?? '');
}

export function createDeployments(db: DatabaseSync, settings: Settings) {
  const base = resolve(settings.dataDir, 'content');
  const incoming = join(base, 'incoming');
  const revisions = join(base, 'revisions');
  const appDomain = settings.appsDomain.toLowerCase();
  const appHostPrefix = settings.appHostPrefix?.toLowerCase() ?? '';
  const appHostSuffix = `.${appDomain}`;
  const appPortSuffix = settings.appPort ? `:${settings.appPort}` : '';
  const maxShortSlugLength = 63 - appHostPrefix.length;
  let revisionPins = 0;
  mkdirSync(incoming, { recursive: true });
  mkdirSync(revisions, { recursive: true });
  db.exec(`
    CREATE TABLE IF NOT EXISTS webcat_apps (
      slug TEXT PRIMARY KEY, name TEXT NOT NULL, owner_id INTEGER NOT NULL, owner_name TEXT NOT NULL,
      enabled INTEGER NOT NULL, updated_at INTEGER NOT NULL, active TEXT NOT NULL, previous TEXT,
      next_revision INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS webcat_revisions (
      id TEXT PRIMARY KEY, number INTEGER NOT NULL, root TEXT NOT NULL, entry TEXT NOT NULL,
      size INTEGER NOT NULL, spa INTEGER NOT NULL, retired_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS webcat_uploads (
      id TEXT PRIMARY KEY, owner_id INTEGER NOT NULL, expires_at INTEGER NOT NULL, pages TEXT NOT NULL,
      size INTEGER NOT NULL, request_key TEXT, receipt TEXT
    );
    CREATE TABLE IF NOT EXISTS webcat_reserved_slugs (slug TEXT PRIMARY KEY);
    INSERT OR IGNORE INTO webcat_reserved_slugs (slug) SELECT slug FROM webcat_apps;
    CREATE TABLE IF NOT EXISTS webcat_app_revisions (
      slug TEXT NOT NULL REFERENCES webcat_apps(slug) ON DELETE CASCADE,
      revision_id TEXT NOT NULL UNIQUE REFERENCES webcat_revisions(id),
      PRIMARY KEY (slug, revision_id)
    );
    INSERT OR IGNORE INTO webcat_app_revisions (slug, revision_id) SELECT slug, active FROM webcat_apps;
    INSERT OR IGNORE INTO webcat_app_revisions (slug, revision_id) SELECT slug, previous FROM webcat_apps WHERE previous IS NOT NULL;
  `);

  const bySlug = db.prepare('SELECT a.*, r.number, r.root, r.entry, r.size, r.spa FROM webcat_apps a JOIN webcat_revisions r ON a.active = r.id WHERE a.slug = ?');
  const all = db.prepare('SELECT a.*, r.number, r.root, r.entry, r.size, r.spa FROM webcat_apps a JOIN webcat_revisions r ON a.active = r.id ORDER BY a.updated_at DESC, a.slug');
  const reservedSlug = db.prepare('SELECT 1 FROM webcat_reserved_slugs WHERE slug = ?');
  const upload = db.prepare('SELECT * FROM webcat_uploads WHERE id = ?');
  const history = db.prepare(`
    SELECT r.id, r.number, r.size FROM webcat_app_revisions a
    JOIN webcat_revisions r ON r.id = a.revision_id WHERE a.slug = ? ORDER BY r.number DESC
  `);
  const addRevision = db.prepare('INSERT INTO webcat_app_revisions (slug, revision_id) VALUES (?, ?)');
  const detachRevision = db.prepare('DELETE FROM webcat_app_revisions WHERE revision_id = ?');
  const retireRevision = db.prepare('UPDATE webcat_revisions SET retired_at = ? WHERE id = ?');
  const iconCache = new Map<string, ReturnType<typeof findHostedIcon>>();
  const longHostSlugs = new Map<string, string>();

  function hostLabel(slug: string) {
    // After the host prefix, a leading dash distinguishes an alias from a literal slug.
    return slug.length <= maxShortSlugLength ? slug : `-${createHash('sha256').update(slug).digest('hex').slice(0, 32)}`;
  }

  for (const { slug } of db.prepare('SELECT slug FROM webcat_reserved_slugs WHERE length(slug) > ?').all(maxShortSlugLength) as { slug: string }[]) {
    const label = hostLabel(slug);
    if (longHostSlugs.has(label)) throw new Error('Two reserved application names resolve to the same hostname.');
    longHostSlugs.set(label, slug);
  }

  function isolatedAppUrl(slug: string) {
    return `${settings.appScheme}://${appHostPrefix}${hostLabel(slug)}${appHostSuffix}${appPortSuffix}/`;
  }

  function shareAppUrl(slug: string) {
    return settings.shareUrl ? new URL(`/${slug}`, settings.shareUrl).href : isolatedAppUrl(slug);
  }

  function publicApp(slug: string) {
    if (!validSlug.test(slug)) return null;
    const row = bySlug.get(slug) as Row | undefined;
    return row?.enabled === 1 ? { name: row.name, url: isolatedAppUrl(slug) } : null;
  }

  function app(slug: string): Row {
    const row = bySlug.get(slug) as Row | undefined;
    if (!row) throw problem(404, 'Application not found.');
    return row;
  }

  function owned(actor: Actor, slug: string): Row {
    const row = app(slug);
    if (row.owner_id !== actor.id) throw problem(403, 'Only this app’s owner can manage it.');
    return row;
  }

  async function icon(slug: string) {
    const row = app(slug);
    const cached = iconCache.get(row.active);
    if (cached) return cached;
    const found = findHostedIcon(join(revisions, row.active, row.root), row.entry);
    if (iconCache.size >= iconCacheLimit) iconCache.delete(iconCache.keys().next().value!);
    iconCache.set(row.active, found);
    return found;
  }

  function present(actor: Actor, row: Row): App {
    const isOwner = actor.id === row.owner_id;
    return {
      slug: row.slug,
      name: row.name,
      owner: row.owner_name,
      owned: isOwner,
      url: shareAppUrl(row.slug),
      openUrl: isolatedAppUrl(row.slug),
      enabled: row.enabled === 1,
      revision: row.number,
      canRollback: isOwner && row.previous !== null,
      canRemove: isOwner || actor.role === 'owner',
      size: row.size,
      updatedAt: new Date(row.updated_at).toISOString(),
      spa: row.spa === 1,
    };
  }

  function transact<T>(action: () => T): T {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }

  function revisionsFor(slug: string): Revision[] {
    return history.all(slug) as Revision[];
  }

  function checkExpectedRevision(row: Row, expectedRevision: number | undefined) {
    if (expectedRevision !== undefined && row.number !== expectedRevision) {
      throw problem(409, 'The application changed since you last viewed it. Refresh and try again.');
    }
  }

  function removeDirectory(path: string): Promise<void> {
    return rm(path, { recursive: true, force: true }).catch(error => {
      console.warn('Could not clean up application storage', (error as NodeJS.ErrnoException).code ?? 'unknown');
    });
  }

  function recover() {
    // A process interruption can leave files moved into a revision before its SQL commit.
    const registered = db.prepare('SELECT id FROM webcat_revisions WHERE id = ?');
    for (const id of readdirSync(revisions)) {
      if (!validId.test(id) || registered.get(id)) continue;
      const stage = upload.get(id) as Staged | undefined;
      const source = join(revisions, id);
      const destination = join(incoming, id, 'files');
      if (stage && !stage.receipt && stage.expires_at > Date.now() && existsSync(join(incoming, id)) && !existsSync(destination)) {
        renameSync(source, destination);
      } else {
        void removeDirectory(source);
      }
    }
    for (const id of readdirSync(incoming)) {
      if (validId.test(id) && !upload.get(id)) void removeDirectory(join(incoming, id));
    }
  }

  function cleanup() {
    const now = Date.now();
    const retired = revisionPins === 0 ? db.prepare('SELECT id FROM webcat_revisions WHERE retired_at < ?').all(now - retentionPeriod) : [];
    const expired = db.prepare('SELECT id FROM webcat_uploads WHERE expires_at < ?').all(now);
    for (const { id } of retired) {
      const identifier = String(id);
      db.prepare('DELETE FROM webcat_revisions WHERE id = ?').run(identifier);
      void removeDirectory(join(revisions, identifier));
    }
    for (const { id } of expired) {
      const identifier = String(id);
      db.prepare('DELETE FROM webcat_uploads WHERE id = ?').run(identifier);
      void removeDirectory(join(incoming, identifier));
    }
  }

  recover();
  cleanup();
  const cleanupTimer = setInterval(cleanup, 5 * 60 * 1000);
  cleanupTimer.unref();

  async function stagePackage(actor: Actor, materialize: (directory: string) => Promise<Package>) {
    if (!settings.isActiveUser(actor.id)) throw problem(401, 'Your account is no longer active.');
    const uploadId = randomUUID();
    const directory = join(incoming, uploadId);
    try {
      const { pages, size } = await materialize(directory);
      if (!settings.isActiveUser(actor.id)) throw problem(401, 'Your account is no longer active.');
      db.prepare('INSERT INTO webcat_uploads (id, owner_id, expires_at, pages, size) VALUES (?, ?, ?, ?, ?)')
        .run(uploadId, actor.id, Date.now() + uploadLifetime, JSON.stringify(pages), size);
      return { uploadId, entries: pages.map(page => page.path), ...(pages.length === 1 && { name: pages[0]?.name }) };
    } catch (error) {
      await removeDirectory(directory);
      throw error;
    }
  }

  function stage(request: Request, actor: Actor, forcedKind?: UploadKind) {
    return stagePackage(actor, async directory => {
      const parts = join(directory, 'parts');
      const result = await importPackage(request, parts, join(directory, 'files'), forcedKind);
      await rm(parts, { recursive: true });
      return result;
    });
  }

  function stageHtml(actor: Actor, html: string) {
    const size = Buffer.byteLength(html);
    if (size > 256 * 1024) throw problem(413, 'For HTML over 256 KiB, upload a package first.');
    if (!html.trim()) throw problem(400, 'The HTML document is empty.');
    return stagePackage(actor, async directory => {
      const root = join(directory, 'files');
      await mkdir(root, { recursive: true });
      await writeFile(join(root, 'index.html'), html, { flag: 'wx' });
      return { pages: await inspectInlineHtml(root), size };
    });
  }

  function publish(actor: Actor, options: Publish): App {
    if (!settings.isActiveUser(actor.id)) throw problem(401, 'Your account is no longer active.');
    const { uploadId, entry, replaceSlug, expectedRevision } = options;
    const requestKey = JSON.stringify([options.name, options.slug, entry, options.spa, replaceSlug, expectedRevision]);
    const stageDirectory = join(incoming, validId.test(uploadId) ? uploadId : 'invalid');
    const source = join(stageDirectory, 'files');
    const destination = join(revisions, validId.test(uploadId) ? uploadId : 'invalid');
    let moved = false;
    try {
      const result = transact(() => {
        const stored = validId.test(uploadId) ? upload.get(uploadId) as Staged | undefined : undefined;
        if (!stored || stored.owner_id !== actor.id || stored.expires_at <= Date.now()) {
          throw problem(404, 'Upload not found or expired. Upload the bundle again.');
        }
        if (stored.receipt) {
          if (stored.request_key !== requestKey) throw problem(409, 'This upload has already been published.');
          const receipt = JSON.parse(stored.receipt) as App;
          return { ...receipt, url: shareAppUrl(receipt.slug), openUrl: isolatedAppUrl(receipt.slug) };
        }
        const pages = JSON.parse(stored.pages) as LaunchPage[];
        const page = entry === undefined && pages.length === 1 ? pages[0] : pages.find(candidate => candidate.path === entry);
        if (!page) throw problem(400, 'Choose a launch page from the upload.');

        const previous = replaceSlug === undefined ? undefined : owned(actor, replaceSlug);
        if (previous) checkExpectedRevision(previous, expectedRevision);
        const name = cleanName(options.name ?? previous?.name ?? page.name ?? '');
        if (!name || name.length > 120) throw problem(400, 'Enter an app name of up to 120 characters.');
        const slug = previous?.slug ?? options.slug ?? name.toLowerCase().normalize('NFKD').replace(/\p{Mark}/gu, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 55).replace(/-$/, '');
        if (!validSlug.test(slug)) throw problem(400, 'Enter a slug using letters a–z, digits, and hyphens.');
        if (!previous && (reservedSlug.get(slug) || longHostSlugs.has(hostLabel(slug)))) {
          throw problem(409, 'This app hostname has already been used. Choose a different slug.');
        }

        const now = Date.now();
        const revision = previous?.next_revision ?? 1;
        const spa = Number(options.spa ?? (previous?.spa === 1));
        const launch = page.root ? page.path.slice(page.root.length + 1) : page.path;
        renameSync(source, destination);
        moved = true;
        db.prepare('INSERT INTO webcat_revisions (id, number, root, entry, size, spa) VALUES (?, ?, ?, ?, ?, ?)')
          .run(uploadId, revision, page.root, launch, stored.size, spa);
        if (!previous) {
          db.prepare('INSERT INTO webcat_reserved_slugs (slug) VALUES (?)').run(slug);
          db.prepare('INSERT INTO webcat_apps (slug, name, owner_id, owner_name, enabled, updated_at, active, next_revision) VALUES (?, ?, ?, ?, 1, ?, ?, ?)')
            .run(slug, name, actor.id, actor.username, now, uploadId, revision + 1);
        }
        addRevision.run(slug, uploadId);
        if (previous) {
          const published = revisionsFor(slug);
          const retained = published.slice(0, retainedRevisionLimit);
          for (const obsolete of published.slice(retainedRevisionLimit)) {
            detachRevision.run(obsolete.id);
            retireRevision.run(now, obsolete.id);
          }
          const prior = retained.some(item => item.id === previous.active) ? previous.active : retained[1]?.id ?? null;
          db.prepare('UPDATE webcat_apps SET name = ?, updated_at = ?, active = ?, previous = ?, next_revision = ? WHERE slug = ?')
            .run(name, now, uploadId, prior, revision + 1, slug);
        }
        const result = present(actor, app(slug));
        db.prepare('UPDATE webcat_uploads SET request_key = ?, receipt = ? WHERE id = ?')
          .run(requestKey, JSON.stringify(result), uploadId);
        return result;
      });
      if (moved) {
        if (result.slug.length > maxShortSlugLength) longHostSlugs.set(hostLabel(result.slug), result.slug);
        void removeDirectory(stageDirectory);
      }
      return result;
    } catch (error) {
      if (moved) renameSync(destination, source);
      throw error;
    }
  }

  function setState(actor: Actor, slug: string, enabled: boolean): App {
    owned(actor, slug);
    db.prepare('UPDATE webcat_apps SET enabled = ?, updated_at = ? WHERE slug = ?').run(Number(enabled), Date.now(), slug);
    return present(actor, app(slug));
  }

  function listRevisions(actor: Actor, slug: string) {
    const row = owned(actor, slug);
    return revisionsFor(slug).map(revision => ({
      revision: revision.number, size: revision.size, active: revision.id === row.active,
    }));
  }

  function activate(actor: Actor, row: Row, revisionId: string): App {
    if (row.active === revisionId) return present(actor, row);
    db.prepare('UPDATE webcat_apps SET active = ?, previous = ?, updated_at = ? WHERE slug = ?')
      .run(revisionId, row.active, Date.now(), row.slug);
    return present(actor, app(row.slug));
  }

  function activateRevision(actor: Actor, slug: string, revision: number, expectedRevision?: number): App {
    return transact(() => {
      const row = owned(actor, slug);
      checkExpectedRevision(row, expectedRevision);
      const target = revisionsFor(slug).find(item => item.number === revision);
      if (!target) throw problem(404, 'That application revision is no longer available.');
      return activate(actor, row, target.id);
    });
  }

  function rollback(actor: Actor, slug: string): App {
    return transact(() => {
      const row = owned(actor, slug);
      if (!row.previous) throw problem(409, 'This application has no previous revision.');
      return activate(actor, row, row.previous);
    });
  }

  function remove(actor: Actor, slug: string) {
    transact(() => {
      const row = app(slug);
      if (row.owner_id !== actor.id && actor.role !== 'owner') throw problem(403, 'Only the publisher or WebCat Owner can remove this application.');
      const now = Date.now();
      for (const revision of revisionsFor(slug)) {
        detachRevision.run(revision.id);
        retireRevision.run(now, revision.id);
      }
      db.prepare('DELETE FROM webcat_apps WHERE slug = ?').run(slug);
    });
  }

  const apps = Router();
  apps.use((request, response, next) => {
    response.set({ 'X-Content-Type-Options': 'nosniff', 'Origin-Agent-Cluster': '?1', 'Cache-Control': 'no-store' });
    const provided = request.get('Host')?.toLowerCase() ?? '';
    const host = provided.replace(/:\d+$/, '');
    const label = host.startsWith(appHostPrefix) && host.endsWith(appHostSuffix)
      ? host.slice(appHostPrefix.length, -appHostSuffix.length)
      : '';
    const slug = longHostSlugs.get(label) ?? (label.length <= maxShortSlugLength && validSlug.test(label) ? label : undefined);
    const row = slug === undefined ? undefined : bySlug.get(slug) as Row | undefined;
    if (row) response.locals.activity = { event: 'App request failed', app: row.slug, failuresOnly: true };
    if (!row || row.enabled !== 1) {
      if (!row && slug !== undefined && reservedSlug.get(slug)) {
        response.set('Clear-Site-Data', '"cache", "storage"');
      }
      response.status(404).type('text/plain').send('Application unavailable');
      return;
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.set('Allow', 'GET, HEAD').status(405).type('text/plain').send('Method not allowed');
      return;
    }
    const path = safeRequestPath(request.path);
    if (path === undefined) {
      response.status(400).type('text/plain').send('Invalid path');
      return;
    }
    const root = join(revisions, row.active, row.root);
    if (!path && row.entry.includes('/')) {
      response.redirect(302, `${entryUrl(row.entry)}${request.url.slice(request.path.length)}`);
      return;
    }
    const requested = path || row.entry;
    const trailingSlash = request.path.endsWith('/');
    const found = statOrMissing(join(root, requested));
    if (found?.isFile() && (!trailingSlash || !path)) {
      sendAsset(response, root, requested, row.active, next);
      return;
    }
    if (found?.isDirectory()) {
      const index = indexNames.map(name => posix.join(requested, name)).find(name => statOrMissing(join(root, name))?.isFile());
      if (index) {
        if (trailingSlash) sendAsset(response, root, index, row.active, next);
        else response.redirect(308, `${entryUrl(requested)}/${request.url.slice(request.path.length)}`);
        return;
      }
    }
    if (row.spa === 1 && !extname(requested) && navigation(request)) {
      response.vary('Accept').vary('Sec-Fetch-Mode');
      sendAsset(response, root, row.entry, row.active, next);
      return;
    }
    response.status(404).type('text/plain').send('File not found');
  });

  return {
    list: (actor: Actor) => (all.all() as Row[]).map(row => present(actor, row)),
    get: (actor: Actor, slug: string) => present(actor, app(slug)),
    publicApp,
    icon,
    stage,
    stageHtml,
    publish,
    setState,
    rollback,
    remove,
    listRevisions,
    activateRevision,
    apps,
    pinRevisions() {
      revisionPins++;
      let released = false;
      return () => {
        if (!released) revisionPins--;
        released = true;
      };
    },
    close: () => clearInterval(cleanupTimer),
  };
}

function sendAsset(response: Response, root: string, file: string, revision: string, next: (error?: unknown) => void) {
  const mappedType = mime.lookup(file);
  if (mappedType === 'text/html' && response.req.method === 'GET') {
    response.locals.activity = { event: 'Open app', app: response.locals.activity.app };
  }
  const contentType = extname(file).toLowerCase() === '.webmanifest' ? 'application/manifest+json' : mime.contentType(mappedType || '') || 'application/octet-stream';
  const fileKey = createHash('sha256').update(file).digest('hex').slice(0, 16);
  response.set({ 'Content-Type': contentType, 'Cache-Control': 'no-cache', ETag: `"${revision}-${fileKey}"` });
  response.sendFile(join(root, file), { dotfiles: 'allow', cacheControl: false, lastModified: false }, error => {
    if (error) next(error);
  });
}

export type Deployments = ReturnType<typeof createDeployments>;
