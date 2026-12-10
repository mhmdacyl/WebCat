import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import express from 'express';
import { InvalidGrantError, InvalidScopeError, InvalidTargetError, InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { AuthorizationParams, OAuthServerProvider } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import { createOAuthMetadata, mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import type { OAuthClientInformationFull } from '@modelcontextprotocol/sdk/shared/auth.js';
import type { createAccounts } from './accounts.js';
import { noStore } from './http.js';

export const manageScope = 'webcat:manage';
const accessSeconds = 60 * 60;
const refreshSeconds = 30 * 24 * 60 * 60;
const makeToken = (prefix: string) => `${prefix}_${randomBytes(32).toString('base64url')}`;
const hash = (token: string) => createHash('sha256').update(token).digest('hex');
const now = () => Math.floor(Date.now() / 1000);

type Grant = { user_id: number; credential_version: number; client_id: string; expires_at: number };
type Code = Grant & { challenge: string; redirect_uri: string };
type Token = Grant & { family: string; kind: 'access' | 'refresh' };

function pairingPage(id: string, invalid = false) {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Connect to WebCat</title><main>
    <h1>Connect to WebCat</h1><p>In your private WebCat dashboard, open <strong>Connections</strong> and generate a ChatGPT pairing code.</p>
    <p>This connection can list deployments and publish or update apps owned by your account.</p>
    ${invalid ? '<p role="alert">The code is invalid or expired. Generate a new code and try again.</p>' : ''}
    <form method="post" action="/oauth/pair"><input type="hidden" name="requestId" value="${id}">
    <label>Pairing code <input name="code" required maxlength="120" autocomplete="off" spellcheck="false"></label>
    <button type="submit">Connect</button></form></main></html>`;
}

export function createOAuth(db: DatabaseSync, accounts: ReturnType<typeof createAccounts>, url: URL, config: {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}) {
  const enabled = Boolean(config.clientSecret && config.redirectUri);
  const issuer = new URL(url.origin);
  const pending = new Map<string, { params: AuthorizationParams; clientId: string; expires: number }>();
  const router = express.Router();
  const client: OAuthClientInformationFull = {
    client_id: config.clientId,
    client_secret: config.clientSecret,
    redirect_uris: enabled ? [config.redirectUri] : [],
    token_endpoint_auth_method: 'client_secret_post',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    client_name: 'ChatGPT',
  };

  db.exec(`CREATE TABLE IF NOT EXISTS oauth_codes (
      digest TEXT PRIMARY KEY, user_id INTEGER NOT NULL, credential_version INTEGER NOT NULL,
      client_id TEXT NOT NULL, expires_at INTEGER NOT NULL, challenge TEXT NOT NULL, redirect_uri TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS oauth_tokens (
      digest TEXT PRIMARY KEY, user_id INTEGER NOT NULL, credential_version INTEGER NOT NULL,
      client_id TEXT NOT NULL, expires_at INTEGER NOT NULL, family TEXT NOT NULL, kind TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS oauth_tokens_family ON oauth_tokens(family);`);

  function getActor(grant: Grant | undefined) {
    if (!grant || grant.expires_at <= now() || accounts.getCredentialVersion(grant.user_id) !== grant.credential_version) return null;
    return accounts.getActor(grant.user_id);
  }

  function readCode(raw: string, oauthClient: OAuthClientInformationFull) {
    const code = db.prepare('SELECT * FROM oauth_codes WHERE digest = ?').get(hash(raw)) as Code | undefined;
    if (!code || code.client_id !== oauthClient.client_id || !getActor(code)) throw new InvalidGrantError('This authorization code is invalid or expired.');
    return code;
  }

  function readToken(raw: string) {
    return db.prepare('SELECT * FROM oauth_tokens WHERE digest = ?').get(hash(raw)) as Token | undefined;
  }

  function checkResource(resource?: URL) {
    if (resource && resource.href !== url.href) throw new InvalidTargetError('The resource must be this WebCat MCP endpoint.');
  }

  function checkScopes(scopes?: string[]) {
    if (scopes?.some(scope => scope !== manageScope)) throw new InvalidScopeError('This client can request webcat:manage.');
  }

  function mint(grant: Grant, family = makeToken('family')) {
    const access = makeToken('wca');
    const refresh = makeToken('wcr');
    const insert = db.prepare(`INSERT INTO oauth_tokens
      (digest, user_id, credential_version, client_id, expires_at, family, kind) VALUES (?, ?, ?, ?, ?, ?, ?)`);
    insert.run(hash(access), grant.user_id, grant.credential_version, grant.client_id, now() + accessSeconds, family, 'access');
    insert.run(hash(refresh), grant.user_id, grant.credential_version, grant.client_id, now() + refreshSeconds, family, 'refresh');
    db.prepare('DELETE FROM oauth_tokens WHERE expires_at <= ?').run(now());
    return { access_token: access, token_type: 'Bearer', expires_in: accessSeconds, scope: manageScope, refresh_token: refresh };
  }

  function replacing(previousTable: 'oauth_codes' | 'oauth_tokens', raw: string, grant: Grant, family?: string) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const { changes } = db.prepare(`DELETE FROM ${previousTable} WHERE digest = ?`).run(hash(raw));
      if (!changes) throw new InvalidGrantError('This credential has already been exchanged.');
      const tokens = mint(grant, family);
      db.exec('COMMIT');
      return tokens;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  const provider: OAuthServerProvider = {
    clientsStore: { getClient: id => enabled && id === client.client_id ? client : undefined },
    async authorize(oauthClient, params, res) {
      checkResource(params.resource);
      checkScopes(params.scopes);
      for (const [key, request] of pending) if (request.expires <= now()) pending.delete(key);
      if (pending.size >= 1000) throw new InvalidGrantError('Too many pairing requests. Try again later.');
      const id = makeToken('request');
      pending.set(id, { params, clientId: oauthClient.client_id, expires: now() + 600 });
      res.type('html').send(pairingPage(id));
    },
    async challengeForAuthorizationCode(oauthClient, raw) {
      return readCode(raw, oauthClient).challenge;
    },
    async exchangeAuthorizationCode(oauthClient, raw, _verifier, redirectUri, resource) {
      checkResource(resource);
      const code = readCode(raw, oauthClient);
      if (redirectUri !== code.redirect_uri) throw new InvalidGrantError('The redirect URI must match.');
      return replacing('oauth_codes', raw, code);
    },
    async exchangeRefreshToken(oauthClient, raw, scopes, resource) {
      checkResource(resource);
      checkScopes(scopes);
      const grant = readToken(raw);
      if (!grant || grant.client_id !== oauthClient.client_id || grant.kind !== 'refresh' || !getActor(grant)) {
        throw new InvalidGrantError('This refresh token is invalid or expired.');
      }
      return replacing('oauth_tokens', raw, grant, grant.family);
    },
    async verifyAccessToken(raw) {
      const grant = readToken(raw);
      if (!grant || grant.kind !== 'access' || !getActor(grant)) throw new InvalidTokenError('This access token is invalid or expired.');
      return { token: raw, clientId: grant.client_id, scopes: [manageScope], expiresAt: grant.expires_at, resource: url };
    },
    async revokeToken(oauthClient, request) {
      const token = readToken(request.token);
      if (token?.client_id === oauthClient.client_id) db.prepare('DELETE FROM oauth_tokens WHERE family = ?').run(token.family);
    },
  };

  if (enabled) {
    router.use(noStore);
    router.post('/oauth/pair', express.urlencoded({ extended: false, limit: '2kb' }), (req, res) => {
      if (req.get('Origin') !== issuer.origin) return res.status(403).send('Open the WebCat authorization page directly.');
      const id = typeof req.body?.requestId === 'string' ? req.body.requestId : '';
      const request = pending.get(id);
      if (!request || request.expires <= now()) return res.status(400).send('This connection request expired. Start it again in ChatGPT.');
      const actor = typeof req.body?.code === 'string' ? accounts.consumePairingCode(req.body.code.trim()) : null;
      const credentialVersion = actor ? accounts.getCredentialVersion(actor.id) : null;
      if (!actor || credentialVersion === null) return res.status(400).type('html').send(pairingPage(id, true));
      pending.delete(id);
      const code = makeToken('code');
      db.prepare('DELETE FROM oauth_codes WHERE expires_at <= ?').run(now());
      db.prepare(`INSERT INTO oauth_codes
        (digest, user_id, credential_version, client_id, expires_at, challenge, redirect_uri) VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(hash(code), actor.id, credentialVersion, request.clientId, now() + 120, request.params.codeChallenge, request.params.redirectUri);
      const redirect = new URL(request.params.redirectUri);
      redirect.searchParams.set('code', code);
      redirect.searchParams.set('iss', issuer.href);
      if (request.params.state !== undefined) redirect.searchParams.set('state', request.params.state);
      return res.redirect(303, redirect.href);
    });
    const options = { provider, issuerUrl: issuer, resourceServerUrl: url, resourceName: 'WebCat', scopesSupported: [manageScope] };
    router.get('/.well-known/oauth-authorization-server', (_req, res) => {
      res.json({ ...createOAuthMetadata(options), authorization_response_iss_parameter_supported: true });
    });
    router.use(mcpAuthRouter(options));
  }

  return {
    enabled,
    router,
    actorForAccessToken(raw: string) {
      if (!enabled || !raw.startsWith('wca_')) return null;
      const grant = readToken(raw);
      return grant?.kind === 'access' ? getActor(grant) : null;
    },
  };
}
