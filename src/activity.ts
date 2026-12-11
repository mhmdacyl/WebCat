import { closeSync, mkdirSync, openSync } from 'node:fs';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { NextFunction, RequestHandler, Response } from 'express';
import { httpError } from './http.js';

export const activityLevels = ['info', 'warning', 'error'] as const;
export const activitySources = ['server', 'dashboard', 'apps', 'mcp'] as const;
export type ActivityLevel = typeof activityLevels[number];
export type ActivitySource = typeof activitySources[number];

type ActivityEvent = {
  source: ActivitySource;
  event: string;
  level?: ActivityLevel;
  actor?: string;
  connectionName?: string;
  app?: string;
  ip?: string;
  status?: number;
  durationMs?: number;
};

type ActivityTag = Pick<ActivityEvent, 'event' | 'level' | 'app'> & { failuresOnly?: boolean };

type ActivityRow = {
  id: number;
  timestamp: number;
  source: ActivitySource;
  event: string;
  level: ActivityLevel;
  actor: string | null;
  connectionName: string | null;
  app: string | null;
  ip: string | null;
  status: number | null;
  durationMs: number | null;
};

type ActivityFilters = {
  limit: number;
  source?: ActivitySource;
  level?: ActivityLevel;
  search?: string;
};

const retentionMs = 30 * 24 * 60 * 60 * 1000;
const publicLimit = 2000;
const operationsLimit = 8000;
const cleanupInterval = 60 * 60 * 1000;

function normalizedIp(value: string | undefined): string | null {
  if (!value) return null;
  const version = isIP(value);
  if (version === 4) return value;
  if (version !== 6 || value.includes('%')) return null;
  const address = new URL(`http://[${value}]/`).hostname.slice(1, -1);
  const mapped = /^::ffff:([a-f0-9]{1,4}):([a-f0-9]{1,4})$/.exec(address);
  if (!mapped) return address;
  const upper = parseInt(mapped[1], 16);
  const lower = parseInt(mapped[2], 16);
  return [upper >> 8, upper & 255, lower >> 8, lower & 255].join('.');
}

function boundedText(value: string | undefined, maxLength: number): string | null {
  if (typeof value !== 'string') return null;
  return value.replace(/[\u0000-\u001f\u007f]/gu, '').trim().slice(0, maxLength) || null;
}

function openDatabase(dataRoot: string) {
  mkdirSync(dataRoot, { recursive: true });
  const filename = join(dataRoot, 'activity.sqlite');
  closeSync(openSync(filename, 'a', 0o600));
  const db = new DatabaseSync(filename);
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS webcat_activity (
        id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp INTEGER NOT NULL,
        source TEXT NOT NULL, event TEXT NOT NULL, level TEXT NOT NULL,
        actor TEXT, app TEXT, ip TEXT, status INTEGER, duration_ms INTEGER, connection_name TEXT
      );
      CREATE INDEX IF NOT EXISTS webcat_activity_age ON webcat_activity(timestamp);
      CREATE INDEX IF NOT EXISTS webcat_activity_bucket ON webcat_activity((source = 'apps'), id);
      CREATE TRIGGER IF NOT EXISTS webcat_activity_trim
      AFTER INSERT ON webcat_activity BEGIN
        DELETE FROM webcat_activity WHERE timestamp < NEW.timestamp - ${retentionMs};
        DELETE FROM webcat_activity WHERE (source = 'apps') = (NEW.source = 'apps') AND id <= (
          SELECT id FROM webcat_activity
          WHERE (source = 'apps') = (NEW.source = 'apps')
          ORDER BY id DESC LIMIT 1 OFFSET CASE WHEN NEW.source = 'apps' THEN ${publicLimit} ELSE ${operationsLimit} END
        );
      END;
    `);
    if (!db.prepare('PRAGMA table_info(webcat_activity)').all().some(column => column.name === 'connection_name')) {
      db.exec('ALTER TABLE webcat_activity ADD COLUMN connection_name TEXT');
    }
    const insert = db.prepare(`
      INSERT INTO webcat_activity (timestamp, source, event, level, actor, app, ip, status, duration_ms, connection_name)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const latest = db.prepare(`
      SELECT id, timestamp, source, event, level, actor, app, ip, status,
        duration_ms AS durationMs, connection_name AS connectionName
      FROM webcat_activity
      WHERE timestamp >= :oldest
        AND (:source IS NULL OR source = :source)
        AND (:level IS NULL OR level = :level)
        AND (:search = '' OR instr(lower(event), :search) > 0
          OR instr(lower(actor), :search) > 0 OR instr(lower(connection_name || ' - MCP'), :search) > 0
          OR instr(lower(app), :search) > 0
          OR instr(lower(ip), :search) > 0 OR instr(CAST(status AS TEXT), :search) > 0)
      ORDER BY id DESC LIMIT :limit
    `);
    const prune = db.prepare('DELETE FROM webcat_activity WHERE timestamp < ?');
    return { db, insert, latest, prune };
  } catch (error) {
    db.close();
    throw error;
  }
}

export function activityEvent(event: string) {
  return (_request: unknown, response: Response, next: NextFunction) => {
    response.locals.activity = { event } satisfies ActivityTag;
    next();
  };
}

export function createActivity(dataRoot: string, trustedProxyIps?: string) {
  const trusted = new Set((trustedProxyIps ?? '').split(',').map(value => normalizedIp(value.trim())));
  trusted.delete(null);
  let database: ReturnType<typeof openDatabase> | undefined;
  let lastWarning = -Infinity;
  function warn() {
    const now = performance.now();
    if (now - lastWarning < 60_000) return;
    lastWarning = now;
    console.warn('WebCat activity storage is unavailable.');
  }
  try {
    database = openDatabase(dataRoot);
  } catch {
    warn();
  }

  function prune() {
    try {
      database?.prune.run(Date.now() - retentionMs);
    } catch {
      warn();
    }
  }
  prune();
  const timer = database ? setInterval(prune, cleanupInterval).unref() : undefined;

  function record(input: ActivityEvent): void {
    if (!database) return;
    const event = boundedText(input.event, 120);
    if (!event) return;
    const status = input.status ?? 0;
    const duration = input.durationMs ?? -1;
    try {
      database.insert.run(Date.now(), input.source, event, input.level ?? 'info',
        boundedText(input.actor, 120), boundedText(input.app, 63), normalizedIp(input.ip),
        Number.isInteger(status) && status >= 100 && status <= 599 ? status : null,
        Number.isFinite(duration) && duration >= 0 ? Math.round(duration) : null,
        boundedText(input.connectionName, 80));
    } catch {
      warn();
    }
  }

  function requests(source: ActivitySource): RequestHandler {
    return (request, response, next) => {
      const started = performance.now();
      const remoteAddress = request.socket.remoteAddress;
      response.once('finish', () => {
        const activity = response.locals.activity as ActivityTag | undefined;
        const status = response.statusCode;
        if (status < 500 && (!activity || (activity.failuresOnly && status < 400))) return;
        const peer = normalizedIp(remoteAddress);
        const forwarded = trusted.has(peer) ? request.headersDistinct['cf-connecting-ip'] : undefined;
        const client = forwarded?.length === 1 ? normalizedIp(forwarded[0]) : null;
        record({
          source, status, event: activity?.event ?? 'Request failed',
          level: status >= 500 ? 'error' : activity?.level ?? (status >= 400 ? 'warning' : 'info'),
          actor: response.locals.actor?.username, app: activity?.app,
          connectionName: source === 'mcp' ? response.locals.mcpConnectionName : undefined,
          ip: client ?? peer ?? undefined,
          durationMs: performance.now() - started,
        });
      });
      next();
    };
  }

  function list(filters: ActivityFilters) {
    if (!database) throw httpError(503, 'Activity storage is unavailable.');
    const rows = database.latest.all({
      limit: filters.limit, oldest: Date.now() - retentionMs,
      source: filters.source ?? null, level: filters.level ?? null,
      search: (boundedText(filters.search, 120) ?? '').toLowerCase(),
    }) as ActivityRow[];
    return rows.map(row => ({ ...row, timestamp: new Date(row.timestamp).toISOString() }));
  }

  function close() {
    clearInterval(timer);
    try {
      database?.db.close();
    } catch {
      warn();
    } finally {
      database = undefined;
    }
  }

  return { record, requests, list, close };
}
