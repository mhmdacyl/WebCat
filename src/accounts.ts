import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { Router, type Request, type Response } from 'express';
import { activityEvent } from './activity.js';
import { browserOnly, httpError, noStore } from './http.js';

export type Actor = { id: number; username: string; role: 'owner' | 'member' };
export type McpTokenPermission = 'publish' | 'admin';

type AccountOptions = {
  adminOrigin: string;
  secureCookies: boolean;
  lanOrigin?: string;
  setupKey: string;
};

type Account = Actor & { password_hash: string; credential_version: number };

const USERNAME = /^[a-z0-9][a-z0-9_.-]{2,31}$/i;
const SESSION_AGE = 14 * 24 * 60 * 60 * 1000;
const PAIRING_AGE = 10 * 60 * 1000;
const SESSION_TOKEN = /^[a-z\d_-]{43}$/i;
const API_TOKEN = /^wct_[a-z\d_-]{43}$/i;
const PAIRING_CODE = /^wcp_[a-z\d_-]{43}$/i;
const ATTEMPT_WINDOW = 10 * 60 * 1000;
const MAX_ATTEMPTS = 8;

function digest(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

function secretMatches(candidate: string, expected: string) {
  return timingSafeEqual(Buffer.from(digest(candidate), 'hex'), Buffer.from(digest(expected), 'hex'));
}

function derivePassword(password: string, salt: Buffer) {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(password, salt, 32, { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 },
      (error, key) => {
        if (error) reject(error);
        else resolve(key);
      });
  });
}

async function passwordHash(password: string) {
  const salt = randomBytes(16);
  const key = await derivePassword(password, salt);
  return `${salt.toString('hex')}:${key.toString('hex')}`;
}

async function verifyPassword(password: string, stored?: string) {
  const [salt, key] = stored?.split(':') ?? [];
  const derived = await derivePassword(password, salt ? Buffer.from(salt, 'hex') : Buffer.alloc(16));
  return Boolean(key) && timingSafeEqual(derived, Buffer.from(key, 'hex'));
}

function usernameValid(value: unknown): value is string {
  return typeof value === 'string' && USERNAME.test(value);
}

function passwordValid(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 12 && value.length <= 128;
}

function positiveId(value: unknown) {
  if (typeof value !== 'string') return 0;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : 0;
}

function readActor(row: Record<string, SQLOutputValue>): Actor;
function readActor(row: Record<string, SQLOutputValue> | undefined): Actor | null;
function readActor(row: Record<string, SQLOutputValue> | undefined): Actor | null {
  if (!row) return null;
  return { id: Number(row.id), username: String(row.username), role: row.role as Actor['role'] };
}

function mcpPermission(actor: Actor, adminTokenId: SQLOutputValue): McpTokenPermission {
  return actor.role === 'owner' && adminTokenId !== null ? 'admin' : 'publish';
}

function error(response: Response, status: number, message: string) {
  response.status(status).json({ error: message });
}

function transaction<T>(db: DatabaseSync, action: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = action();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function createAccounts(db: DatabaseSync, options: AccountOptions) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY,
      username TEXT NOT NULL COLLATE NOCASE,
      role TEXT NOT NULL CHECK(role IN ('owner', 'member')),
      password_hash TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0, 1)),
      credential_version INTEGER NOT NULL DEFAULT 1
    );
    CREATE UNIQUE INDEX IF NOT EXISTS active_usernames ON users(username) WHERE active = 1;
    CREATE UNIQUE INDEX IF NOT EXISTS owner_account ON users(role) WHERE role = 'owner';

    CREATE TABLE IF NOT EXISTS sessions (
      digest TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sessions_by_user ON sessions(user_id);

    CREATE TABLE IF NOT EXISTS api_tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      digest TEXT NOT NULL UNIQUE,
      user_id INTEGER NOT NULL REFERENCES users(id),
      name TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS tokens_by_user ON api_tokens(user_id);
    CREATE TABLE IF NOT EXISTS mcp_admin_tokens (
      token_id INTEGER PRIMARY KEY REFERENCES api_tokens(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS pairing_codes (
      digest TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS codes_by_user ON pairing_codes(user_id);
  `);

  const router = Router();
  function browserSite(origin: string, secure: boolean, lan = false) {
    return {
      origin,
      host: new URL(origin).host,
      cookieName: secure ? '__Host-webcat_session' : 'webcat_session',
      cookieOptions: { httpOnly: true, secure, sameSite: 'strict' as const, path: '/' },
      // LAN credentials are valid only on the LAN origin. Primary sessions and backups keep their existing format.
      sessionHash: lan ? (raw: string) => digest(`${origin}\0${raw}`) : digest,
    };
  }
  const primarySite = browserSite(options.adminOrigin, options.secureCookies);
  const lanSite = options.lanOrigin ? browserSite(options.lanOrigin, false, true) : null;
  const siteFor = (request: Request) => lanSite && request.get('Host')?.toLowerCase() === lanSite.host ? lanSite : primarySite;
  const safeMutation = browserOnly(request => siteFor(request).origin);
  const attempts = new Map<string, { count: number; until: number }>();

  function hasOwner() {
    return Boolean(db.prepare("SELECT 1 FROM users WHERE role = 'owner'").get());
  }

  function getActor(id: number): Actor | null {
    return readActor(db.prepare('SELECT id, username, role FROM users WHERE id = ? AND active = 1').get(id));
  }

  function getCredentialVersion(id: number): number | null {
    const row = db.prepare('SELECT credential_version FROM users WHERE id = ? AND active = 1').get(id);
    return row ? Number(row.credential_version) : null;
  }

  function sessionDigest(request: Request) {
    const { cookieName, sessionHash } = siteFor(request);
    const cookie = request.headers.cookie?.split(';')
      .map((part) => part.trim())
      .find((part) => part.startsWith(`${cookieName}=`))
      ?.slice(cookieName.length + 1);
    return cookie && SESSION_TOKEN.test(cookie) ? sessionHash(cookie) : null;
  }

  function getSession(request: Request): Actor | null {
    const hash = sessionDigest(request);
    if (!hash) return null;
    const row = db.prepare(`
      SELECT users.id, users.username, users.role
      FROM sessions JOIN users ON users.id = sessions.user_id
      WHERE sessions.digest = ? AND sessions.expires_at > ? AND users.active = 1
    `).get(hash, Date.now());
    return readActor(row);
  }

  function issueSession(request: Request, response: Response, userId: number) {
    const { cookieName, cookieOptions, sessionHash } = siteFor(request);
    const session = randomBytes(32).toString('base64url');
    const now = Date.now();
    db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now);
    db.prepare('INSERT INTO sessions (digest, user_id, expires_at) VALUES (?, ?, ?)')
      .run(sessionHash(session), userId, now + SESSION_AGE);
    response.cookie(cookieName, session, { ...cookieOptions, maxAge: SESSION_AGE });
  }

  function authenticateMcpToken(raw: string): { actor: Actor; name: string; permission: McpTokenPermission } | null {
    if (!API_TOKEN.test(raw)) return null;
    const row = db.prepare(`
      SELECT users.id, users.username, users.role, api_tokens.name, mcp_admin_tokens.token_id AS admin_token_id
      FROM api_tokens JOIN users ON users.id = api_tokens.user_id
      LEFT JOIN mcp_admin_tokens ON mcp_admin_tokens.token_id = api_tokens.id
      WHERE api_tokens.digest = ? AND users.active = 1
    `).get(digest(raw));
    const actor = readActor(row);
    return row && actor ? { actor, name: String(row.name), permission: mcpPermission(actor, row.admin_token_id) } : null;
  }

  function authenticateToken(raw: string): Actor | null {
    return authenticateMcpToken(raw)?.actor ?? null;
  }

  function consumePairingCode(raw: string): Actor | null {
    if (!PAIRING_CODE.test(raw)) return null;
    const row = db.prepare(`
      DELETE FROM pairing_codes WHERE digest = ? AND expires_at > ? RETURNING user_id
    `).get(digest(raw), Date.now());
    return row ? getActor(Number(row.user_id)) : null;
  }

  function revokeCredentials(userId: number) {
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM api_tokens WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM pairing_codes WHERE user_id = ?').run(userId);
  }

  function requireActiveOwner(actor: Actor) {
    const current = getActor(actor.id);
    if (!current) throw httpError(401, 'Sign in to continue.');
    if (actor.role !== 'owner' || current.role !== 'owner') throw httpError(403, 'Only the Owner can manage users.');
  }

  function listUsers(actor: Actor): Actor[] {
    requireActiveOwner(actor);
    const rows = db.prepare('SELECT id, username, role FROM users WHERE active = 1 ORDER BY role DESC, username').all();
    return rows.map(row => readActor(row));
  }

  async function createMember(actor: Actor, username: unknown, password: unknown, authorize?: () => void): Promise<Actor> {
    requireActiveOwner(actor);
    if (!usernameValid(username)) {
      throw httpError(400, 'Use a 3–32 character username with letters, numbers, periods, underscores or hyphens.');
    }
    if (!passwordValid(password)) throw httpError(400, 'Use a password between 12 and 128 characters.');
    const hash = await passwordHash(password);
    return transaction(db, () => {
      requireActiveOwner(actor);
      authorize?.();
      const user = readActor(db.prepare(`
        INSERT INTO users (username, role, password_hash) VALUES (?, 'member', ?)
        ON CONFLICT DO NOTHING RETURNING id, username, role
      `).get(username, hash));
      if (!user) throw httpError(409, 'That username is already in use.');
      return user;
    });
  }

  function removeMember(actor: Actor, id: number): void {
    transaction(db, () => {
      requireActiveOwner(actor);
      const target = Number.isSafeInteger(id) && id > 0 ? getActor(id) : null;
      if (!target) throw httpError(404, 'User not found.');
      if (target.role === 'owner') throw httpError(409, 'The Owner account cannot be removed.');
      db.prepare(`
        UPDATE users SET active = 0, password_hash = '', credential_version = credential_version + 1
        WHERE id = ?
      `).run(id);
      revokeCredentials(id);
    });
  }

  function checkAttempt(request: Request, response: Response) {
    const now = Date.now();
    const key = `${request.path}|${request.ip ?? request.socket.remoteAddress}`;
    let slot = attempts.get(key);
    if (!slot || slot.until <= now) {
      if (attempts.size >= 1000) {
        for (const [address, attempt] of attempts) {
          if (attempt.until <= now) attempts.delete(address);
        }
      }
      if (attempts.size >= 1000 && !attempts.has(key)) {
        error(response, 429, 'Too many sign-in attempts. Try again in a few minutes.');
        return null;
      }
      slot = { count: 0, until: now + ATTEMPT_WINDOW };
      attempts.set(key, slot);
    }
    if (slot.count >= MAX_ATTEMPTS) {
      response.set('Retry-After', String(Math.ceil((slot.until - now) / 1000)));
      error(response, 429, 'Too many attempts. Try again in a few minutes.');
      return null;
    }
    slot.count++;
    return key;
  }

  function requireActor(request: Request, response: Response, ownerOnly = false) {
    const actor = getSession(request);
    response.locals.actor = actor;
    if (!actor) error(response, 401, 'Sign in to continue.');
    else if (ownerOnly && actor.role !== 'owner') error(response, 403, 'Only the Owner can manage users.');
    else return actor;
    return null;
  }

  router.use(noStore);

  router.get('/session', (request, response) => {
    response.json({ user: getSession(request), setupRequired: !hasOwner() });
  });

  router.post('/setup', activityEvent('Create Owner'), safeMutation, async (request, response) => {
    if (hasOwner()) return error(response, 409, 'WebCat already has an Owner.');
    if (!options.setupKey) return error(response, 503, 'Set the first-run setup key in the server configuration.');
    if (!checkAttempt(request, response)) return;

    const { username, password, setupKey } = request.body ?? {};
    if (typeof setupKey !== 'string' || !secretMatches(setupKey, options.setupKey)) {
      return error(response, 403, 'The setup key is incorrect.');
    }
    if (!usernameValid(username)) {
      return error(response, 400, 'Use a 3–32 character username with letters, numbers, periods, underscores or hyphens.');
    }
    if (!passwordValid(password)) return error(response, 400, 'Use a password between 12 and 128 characters.');

    const hash = await passwordHash(password);
    const user = db.prepare(`
      INSERT INTO users (username, role, password_hash) VALUES (?, 'owner', ?)
      ON CONFLICT DO NOTHING RETURNING id, username, role
    `).get(username, hash) as Actor | undefined;
    if (!user) return error(response, 409, 'WebCat already has an Owner.');
    issueSession(request, response, user.id);
    response.locals.actor = user;
    response.status(201).json({ user });
  });

  router.post('/login', activityEvent('Sign in'), safeMutation, async (request, response) => {
    const attempt = checkAttempt(request, response);
    if (!attempt) return;
    const { username, password } = request.body ?? {};
    if (!usernameValid(username) || !passwordValid(password)) {
      return error(response, 401, 'The username or password is incorrect.');
    }
    const account = db.prepare(`
      SELECT id, username, role, password_hash, credential_version
      FROM users WHERE username = ? AND active = 1
    `).get(username) as Account | undefined;
    if (!(await verifyPassword(password, account?.password_hash)) || !account
        || getCredentialVersion(account.id) !== account.credential_version) {
      return error(response, 401, 'The username or password is incorrect.');
    }
    const previous = sessionDigest(request);
    if (previous) db.prepare('DELETE FROM sessions WHERE digest = ?').run(previous);
    attempts.delete(attempt);
    issueSession(request, response, account.id);
    const user = getActor(account.id);
    response.locals.actor = user;
    response.json({ user });
  });

  router.post('/logout', activityEvent('Sign out'), safeMutation, (request, response) => {
    const { cookieName, cookieOptions } = siteFor(request);
    const hash = sessionDigest(request);
    if (hash) {
      response.locals.actor = getSession(request);
      db.prepare('DELETE FROM sessions WHERE digest = ?').run(hash);
    }
    response.clearCookie(cookieName, cookieOptions).status(204).end();
  });

  router.post('/password', activityEvent('Change password'), safeMutation, async (request, response) => {
    const actor = requireActor(request, response);
    if (!actor) return;
    const attempt = checkAttempt(request, response);
    if (!attempt) return;

    const { currentPassword, newPassword } = request.body ?? {};
    if (!passwordValid(newPassword)) return error(response, 400, 'Use a password between 12 and 128 characters.');
    const row = db.prepare('SELECT password_hash, credential_version FROM users WHERE id = ?').get(actor.id);
    if (!row || !passwordValid(currentPassword) || !(await verifyPassword(currentPassword, String(row.password_hash)))) {
      return error(response, 400, 'The current password is incorrect.');
    }
    const hash = await passwordHash(newPassword);
    if (getSession(request)?.id !== actor.id) return error(response, 401, 'Sign in to continue.');
    const changed = transaction(db, () => {
      const updated = db.prepare(`
        UPDATE users SET password_hash = ?, credential_version = credential_version + 1
        WHERE id = ? AND active = 1 AND credential_version = ?
      `).run(hash, actor.id, Number(row.credential_version));
      if (updated.changes !== 1) return false;
      revokeCredentials(actor.id);
    issueSession(request, response, actor.id);
      return true;
    });
    if (!changed) return error(response, 409, 'Your account changed during this request. Sign in again.');
    attempts.delete(attempt);
    response.status(204).end();
  });

  router.get('/users', (request, response) => {
    const actor = requireActor(request, response, true);
    if (!actor) return;
    response.json({ users: listUsers(actor) });
  });

  router.post('/users', activityEvent('Add user'), safeMutation, async (request, response) => {
    const actor = requireActor(request, response, true);
    if (!actor) return;
    const { username, password } = request.body ?? {};
    const user = await createMember(actor, username, password, () => {
      const current = getSession(request);
      response.locals.actor = current;
      if (current?.id !== actor.id) throw httpError(401, 'Sign in to continue.');
    });
    response.status(201).json({ user });
  });

  router.delete('/users/:id', activityEvent('Remove user'), safeMutation, (request, response) => {
    const actor = requireActor(request, response, true);
    if (!actor) return;
    removeMember(actor, positiveId(request.params.id));
    response.status(204).end();
  });

  router.get('/connections/tokens', (request, response) => {
    const actor = requireActor(request, response);
    if (!actor) return;
    const rows = db.prepare(`
      SELECT api_tokens.id, api_tokens.name, api_tokens.created_at, mcp_admin_tokens.token_id AS admin_token_id
      FROM api_tokens LEFT JOIN mcp_admin_tokens ON mcp_admin_tokens.token_id = api_tokens.id
      WHERE api_tokens.user_id = ? ORDER BY api_tokens.id DESC
    `).all(actor.id);
    response.json({
      tokens: rows.map(({ id, name, created_at, admin_token_id }) => ({
        id, name, permission: mcpPermission(actor, admin_token_id), createdAt: new Date(Number(created_at)).toISOString(),
      })),
    });
  });

  router.post('/connections/tokens', activityEvent('Create connection token'), safeMutation, (request, response) => {
    const actor = requireActor(request, response);
    if (!actor) return;
    const name = typeof request.body?.name === 'string' ? request.body.name.trim() : '';
    if (!name || name.length > 80) return error(response, 400, 'Enter a token name between 1 and 80 characters.');
    const requestedPermission = request.body?.permission;
    const permission = requestedPermission === undefined ? 'publish' : requestedPermission;
    if (permission !== 'publish' && permission !== 'admin') return error(response, 400, 'Choose a valid MCP token permission.');
    const token = `wct_${randomBytes(32).toString('base64url')}`;
    const createdAt = Date.now();
    const id = transaction(db, () => {
      if (permission === 'admin' && getActor(actor.id)?.role !== 'owner') {
        throw httpError(403, 'Only the Owner can create an admin MCP token.');
      }
      const result = db.prepare('INSERT INTO api_tokens (digest, user_id, name, created_at) VALUES (?, ?, ?, ?)')
        .run(digest(token), actor.id, name, createdAt);
      if (permission === 'admin') db.prepare('INSERT INTO mcp_admin_tokens (token_id) VALUES (?)').run(result.lastInsertRowid);
      return Number(result.lastInsertRowid);
    });
    response.status(201).json({
      id, name, token, permission, createdAt: new Date(createdAt).toISOString(),
    });
  });

  router.delete('/connections/tokens/:id', activityEvent('Revoke connection token'), safeMutation, (request, response) => {
    const actor = requireActor(request, response);
    if (!actor) return;
    const result = db.prepare('DELETE FROM api_tokens WHERE id = ? AND user_id = ?')
      .run(positiveId(request.params.id), actor.id);
    if (result.changes !== 1) return error(response, 404, 'Token not found.');
    response.status(204).end();
  });

  router.post('/connections/oauth-code', activityEvent('Create pairing code'), safeMutation, (request, response) => {
    const actor = requireActor(request, response);
    if (!actor) return;
    const code = `wcp_${randomBytes(32).toString('base64url')}`;
    const now = Date.now();
    db.prepare('DELETE FROM pairing_codes WHERE expires_at <= ? OR user_id = ?').run(now, actor.id);
    db.prepare('INSERT INTO pairing_codes (digest, user_id, expires_at) VALUES (?, ?, ?)')
      .run(digest(code), actor.id, now + PAIRING_AGE);
    response.status(201).json({ code, expiresAt: new Date(now + PAIRING_AGE).toISOString() });
  });

  return {
    router, hasOwner, getSession, getActor, getCredentialVersion, authenticateToken, authenticateMcpToken,
    consumePairingCode, listUsers, createMember, removeMember,
  };
}
