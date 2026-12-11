import { createReadStream, createWriteStream, type ReadStream } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { dirname, join, posix, resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import busboy from 'busboy';
import type { Request, Response } from 'express';
import { ZipFile } from 'yazl';
import { retainedRevisionLimit } from './deployments.js';
import {
  boundedBytes, openArchive, openArchiveStream, PackagePaths, problem, readArchiveEntry,
} from './deployment/packages.js';

const backupFormat = 'webcat-backup';
const backupVersion = 1;
const manifestFile = 'webcat-backup.json';
const databaseFile = 'webcat.sqlite';
const revisionsPath = 'content/revisions';
const archiveLimit = 20 * 1024 ** 3;
const databaseLimit = 128 * 1024 ** 2;
const manifestLimit = 4096;
const entriesLimit = 200_000;
const revisionLimit = 500 * 1024 ** 2;
const maxFilesPerRevision = 10_000;
const revisionId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const slugPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const usernamePattern = /^[a-z0-9][a-z0-9_.-]{2,31}$/i;
const passwordHash = /^[0-9a-f]{32}:[0-9a-f]{64}$/;
const transientTables = ['sessions', 'api_tokens', 'pairing_codes', 'oauth_codes', 'oauth_tokens', 'mcp_upload_tickets', 'webcat_uploads'];
const optionalTransientTables = ['mcp_admin_tokens', 'mcp_upload_attribution'];
const revisionHistoryTable = 'webcat_app_revisions';
const deployTokensTable = 'webcat_deploy_tokens';
const optionalTables = [revisionHistoryTable, deployTokensTable, ...optionalTransientTables];

type Options = { dataDir: string; dataRoot: string; pinRevisions: () => () => void };
type BackupFile = { archivePath: string; diskPath: string; size: number };
type Revision = { id: string; number: number; root: string; entry: string; size: number; spa: number };
type RevisionFiles = { paths: PackagePaths; size: number };

const invalidBackup = (message: string) => problem(400, message);
const tooLarge = () => problem(413, 'WebCat backups must be 20 GiB or smaller.');
const positive = (value: unknown) => Number.isSafeInteger(value) && Number(value) > 0;

async function temporaryDirectory(root: string, type: 'restore' | 'export'): Promise<string> {
  const parent = resolve(root, type);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  return mkdtemp(join(parent, `${type}-`));
}

async function cleanTemporary(path: string) {
  try {
    await rm(path, { recursive: true, force: true, maxRetries: 2 });
  } catch (error) {
    console.warn('Could not clean up a WebCat backup temporary directory', (error as NodeJS.ErrnoException).code ?? 'unknown');
  }
}

function schema(db: DatabaseSync) {
  const rows = db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name').all();
  return rows.map(row => {
    // Version 0.1.12 changed the indentation of this table's SQL without changing its columns.
    if (row.type === 'table' && row.name === 'mcp_upload_tickets' && typeof row.sql === 'string') {
      return { ...row, sql: row.sql.replace(/\n +/g, '\n') };
    }
    return row;
  });
}

function hasTable(rows: ReturnType<typeof schema>, name: string): boolean {
  return rows.some(row => row.type === 'table' && row.name === name);
}

function transientTablesIn(rows: ReturnType<typeof schema>) {
  const optional = optionalTransientTables.filter(table => hasTable(rows, table));
  return [...optional, ...transientTables];
}

function backupRows(db: DatabaseSync): Revision[] {
  return db.prepare('SELECT id, number, root, entry, size, spa FROM webcat_revisions ORDER BY id').all() as Revision[];
}

async function snapshot(source: DatabaseSync, destination: string): Promise<Revision[]> {
  await backup(source, destination);
  const copy = new DatabaseSync(destination, { allowExtension: false });
  try {
    const rows = schema(copy);
    const retained = hasTable(rows, revisionHistoryTable)
      ? `SELECT revision_id FROM ${revisionHistoryTable}`
      : 'SELECT active FROM webcat_apps UNION SELECT previous FROM webcat_apps WHERE previous IS NOT NULL';
    copy.exec('PRAGMA journal_mode = DELETE; PRAGMA secure_delete = ON; BEGIN IMMEDIATE;');
    for (const table of transientTablesIn(rows)) copy.exec(`DELETE FROM ${table}`);
    if (hasTable(rows, deployTokensTable)) copy.exec(`DELETE FROM ${deployTokensTable}`);
    copy.exec(`DELETE FROM webcat_revisions WHERE id NOT IN (${retained}); COMMIT; VACUUM;`);
    return backupRows(copy);
  } finally {
    copy.close();
  }
}

async function* storedFiles(root: string, subdirectory = ''): AsyncGenerator<{ relative: string; diskPath: string; size: number }> {
  for (const entry of await readdir(join(root, subdirectory), { withFileTypes: true })) {
    const relative = posix.join(subdirectory, entry.name);
    const diskPath = join(root, relative);
    if (entry.isDirectory()) {
      yield* storedFiles(root, relative);
    } else if (entry.isFile()) {
      yield { relative, diskPath, size: (await stat(diskPath)).size };
    } else {
      throw new Error('WebCat revision storage contains a link or unsupported file.');
    }
  }
}

async function selectFiles(dataDir: string, databasePath: string, revisions: Revision[], manifest: Buffer): Promise<BackupFile[]> {
  const databaseSize = (await stat(databasePath)).size;
  if (databaseSize > databaseLimit) throw problem(413, 'The WebCat database is too large to export.');
  const files = [{ archivePath: databaseFile, diskPath: databasePath, size: databaseSize }];
  // ZIP headers, file names, central directory, and ZIP64 records count toward the archive limit.
  let bytes = databaseSize + manifest.length + 4096;
  for (const revision of revisions) {
    if (!revisionId.test(revision.id)) throw new Error('WebCat revision storage contains an invalid identifier.');
    const paths = new PackagePaths();
    let revisionBytes = 0;
    const diskRoot = join(dataDir, revisionsPath, revision.id);
    for await (const file of storedFiles(diskRoot)) {
      if (paths.add(file.relative, false) !== file.relative) throw new Error('WebCat revision storage contains an invalid path.');
      const archivePath = `${revisionsPath}/${revision.id}/${file.relative}`;
      files.push({ archivePath, diskPath: file.diskPath, size: file.size });
      revisionBytes += file.size;
      bytes += file.size + 256 + 2 * Buffer.byteLength(archivePath);
      if (bytes > archiveLimit) throw tooLarge();
      if (files.length + 1 > entriesLimit) throw problem(413, 'The backup contains too many files.');
    }
    if (revisionBytes !== revision.size || !paths.files.has(posix.join(revision.root, revision.entry))) {
      throw new Error('A WebCat deployment revision is incomplete on disk.');
    }
  }
  return files;
}

async function streamBackup(response: Response, manifest: Buffer, files: BackupFile[]) {
  const zip = new ZipFile();
  const output = zip.outputStream as Readable;
  const reading = new Set<ReadStream>();
  zip.on('error', error => output.destroy(error));
  response.attachment(`WebCat-backup-${new Date().toISOString().slice(0, 10)}.zip`);
  response.set('Cache-Control', 'no-store');
  const send = pipeline(output, response);
  try {
    zip.addBuffer(manifest, manifestFile, { compress: false, mode: 0o100600 });
    for (const file of files) {
      zip.addReadStreamLazy(file.archivePath, { size: file.size, compress: false, mode: 0o100600 }, callback => {
        const stream = createReadStream(file.diskPath);
        reading.add(stream);
        stream.once('close', () => reading.delete(stream));
        callback(null, stream);
      });
    }
    zip.end();
    await send;
  } catch (error) {
    output.destroy();
    await send.catch(() => {});
    throw error;
  } finally {
    for (const stream of reading) stream.destroy();
  }
}

async function readUpload(
  request: Request, file: string, needsSetupKey: boolean, validateSetupKey: (value: string) => boolean,
) {
  const maxRequestSize = archiveLimit + 16 * 1024;
  if (Number(request.get('Content-Length')) > maxRequestSize) throw tooLarge();
  let parser: ReturnType<typeof busboy>;
  try {
    parser = busboy({ headers: request.headers, limits: { files: 2, fields: 2, fieldSize: 1024, fileSize: archiveLimit + 1, parts: 4 } });
  } catch {
    throw invalidBackup('Choose a WebCat backup ZIP to restore.');
  }
  let failure: Error | undefined;
  let receivedFile = false;
  let confirmation: string | undefined;
  let setupAuthorized = false;
  let transfer: Promise<void> | undefined;

  function abort(error: Error) {
    if (failure) return;
    failure = error;
    queueMicrotask(() => parser.destroy(error));
  }

  parser.on('field', (name, value, info) => {
    if (name === 'setupKey' && needsSetupKey && !info.valueTruncated && !setupAuthorized) {
      setupAuthorized = validateSetupKey(value);
      if (!setupAuthorized) abort(problem(403, 'The WebCat setup key is incorrect.'));
    } else if (name === 'confirm' && !info.valueTruncated && confirmation === undefined) {
      confirmation = value;
    } else {
      abort(invalidBackup('The restore form contains an unexpected field.'));
    }
  });
  parser.on('file', (name, stream, info) => {
    if (name !== 'file' || !info.filename || receivedFile || (needsSetupKey && !setupAuthorized)) {
      stream.on('error', () => {});
      stream.resume();
      abort(needsSetupKey && !setupAuthorized
        ? problem(403, 'Supply the WebCat setup key before the backup file.')
        : invalidBackup('Upload exactly one WebCat backup ZIP.'));
      return;
    }
    receivedFile = true;
    stream.on('limit', () => abort(tooLarge()));
    transfer = pipeline(stream, createWriteStream(file, { flags: 'wx', mode: 0o600 })).catch(abort);
  });
  for (const event of ['fieldsLimit', 'filesLimit', 'partsLimit']) {
    parser.on(event, () => abort(invalidBackup('The restore form contains too many parts.')));
  }
  try {
    await pipeline(Readable.from(request.iterator({ destroyOnReturn: false })), boundedBytes(maxRequestSize, tooLarge().message), parser);
  } catch (error) {
    failure ??= error instanceof Error && 'status' in error ? error : invalidBackup('The backup upload was interrupted or malformed.');
  } finally {
    request.resume();
    await transfer;
  }
  if (failure) throw failure;
  if (needsSetupKey && !setupAuthorized) throw problem(403, 'The WebCat setup key is required.');
  if (!needsSetupKey && confirmation !== 'RESTORE') throw invalidBackup('Type RESTORE to replace the current WebCat data.');
  if (!receivedFile) throw invalidBackup('Choose a WebCat backup ZIP to restore.');
}

function checkManifest(raw: Buffer): void {
  try {
    const metadata = JSON.parse(raw.toString('utf8')) as { format?: unknown; version?: unknown } | null;
    if (metadata?.format === backupFormat && metadata.version === backupVersion) return;
  } catch {
    // A damaged manifest is handled as an unsupported backup.
  }
  throw invalidBackup('This file is not a supported WebCat backup.');
}

async function unpackArchive(file: string, destination: string): Promise<Map<string, RevisionFiles>> {
  const zip = await openArchive(file);
  let archiveError: Error | undefined;
  zip.on('error', error => { archiveError = error; });
  const revisions = new Map<string, RevisionFiles>();
  let foundManifest = false;
  let foundDatabase = false;
  let bytes = 0;
  try {
    if (zip.entryCount > entriesLimit) throw problem(413, 'The backup contains too many files.');
    for (let entry = await readArchiveEntry(zip); entry; entry = await readArchiveEntry(zip)) {
      const type = (entry.externalFileAttributes >>> 16) & 0o170000;
      if ((type && type !== 0o100000) || (entry.generalPurposeBitFlag & 1) || entry.fileName.endsWith('/')) {
        throw invalidBackup('The backup contains a link, directory entry, or unsupported file.');
      }
      bytes += entry.uncompressedSize;
      if (bytes > archiveLimit) throw tooLarge();
      const name = entry.fileName;
      if (!foundManifest && name !== manifestFile || foundManifest && !foundDatabase && name !== databaseFile) {
        throw invalidBackup('The WebCat backup manifest or database is missing.');
      }
      const limit = boundedBytes(entry.uncompressedSize, 'A backup file exceeds its declared size.', entry.crc32);
      if (name === manifestFile && !foundManifest && entry.uncompressedSize <= manifestLimit) {
        const parts: Buffer[] = [];
        const output = new Writable({ write(chunk: Buffer, _encoding, callback) { parts.push(chunk); callback(); } });
        await pipeline(await openArchiveStream(zip, entry), limit, output);
        checkManifest(Buffer.concat(parts));
        foundManifest = true;
      } else if (name === databaseFile && !foundDatabase && entry.uncompressedSize <= databaseLimit) {
        await pipeline(
          await openArchiveStream(zip, entry), limit,
          createWriteStream(join(destination, databaseFile), { flags: 'wx', mode: 0o600 }),
        );
        foundDatabase = true;
      } else if (name.startsWith(`${revisionsPath}/`)) {
        const [id, ...segments] = name.slice(revisionsPath.length + 1).split('/');
        const relative = segments.join('/');
        if (!id || !revisionId.test(id)) throw invalidBackup('A backup revision has an invalid identifier.');
        let files = revisions.get(id);
        if (!files) {
          files = { paths: new PackagePaths(), size: 0 };
          revisions.set(id, files);
        }
        if (files.paths.add(relative, false) !== relative) throw invalidBackup('A backup revision contains an invalid path.');
        files.size += entry.uncompressedSize;
        if (files.size > revisionLimit || files.paths.files.size > maxFilesPerRevision) {
          throw problem(413, 'A backup deployment revision exceeds WebCat’s file limits.');
        }
        const output = join(destination, revisionsPath, id, relative);
        await mkdir(dirname(output), { recursive: true, mode: 0o700 });
        await pipeline(await openArchiveStream(zip, entry), limit, createWriteStream(output, { flags: 'wx', mode: 0o600 }));
      } else {
        throw invalidBackup('The backup contains an unexpected, oversized, or duplicate file.');
      }
      if (archiveError) throw archiveError;
    }
    if (!foundManifest || !foundDatabase) throw invalidBackup('The WebCat backup manifest or database is missing.');
    return revisions;
  } catch (error) {
    if (error instanceof Error && ('status' in error || 'code' in error && ['ENOSPC', 'EACCES', 'EPERM'].includes(String(error.code)))) throw error;
    throw invalidBackup('The WebCat backup is damaged or includes unsafe paths.');
  } finally {
    if (zip.isOpen) {
      await new Promise<void>(resolve => {
        zip.once('close', resolve);
        zip.once('error', () => resolve());
        zip.close();
      });
    }
  }
}

function validatePath(path: unknown): path is string {
  if (typeof path !== 'string') return false;
  return new PackagePaths().add(path, false) === path;
}

function validateDatabase(file: string, expectedSchema: ReturnType<typeof schema>, files: Map<string, RevisionFiles>): boolean {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file, { readOnly: true, allowExtension: false, defensive: true });
    db.exec('PRAGMA trusted_schema = OFF;');
    const actual = schema(db);
    const missing = optionalTables.filter(table => !hasTable(actual, table));
    const compatible = expectedSchema.filter(row => !missing.includes(String(row.tbl_name)));
    if (JSON.stringify(actual) !== JSON.stringify(compatible)) {
      throw invalidBackup('The backup database schema is incompatible with this WebCat version.');
    }
    if (db.prepare('PRAGMA integrity_check(1)').get()?.integrity_check !== 'ok' || db.prepare('PRAGMA foreign_key_check').get()) {
      throw invalidBackup('The backup database failed an integrity check.');
    }
    const users = new Map<number, string>();
    let ownerCount = 0;
    for (const row of db.prepare('SELECT id, username, role, password_hash, active, credential_version FROM users').iterate()) {
      const activeAccount = row.active === 1 && (row.role === 'owner' || row.role === 'member')
        && typeof row.password_hash === 'string' && passwordHash.test(row.password_hash);
      const removedMember = row.active === 0 && row.role === 'member' && row.password_hash === '';
      if (!positive(row.id) || typeof row.username !== 'string' || !usernamePattern.test(row.username)
        || !positive(row.credential_version) || (!activeAccount && !removedMember)) {
        throw invalidBackup('The backup includes invalid account data.');
      }
      if (row.role === 'owner' && row.active === 1) ownerCount++;
      users.set(Number(row.id), row.username);
    }
    if (ownerCount !== 1) throw invalidBackup('The WebCat backup must have exactly one active Owner account.');
    for (const table of transientTablesIn(actual)) {
      if (db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get()) throw invalidBackup('The backup unexpectedly contains live sessions, tokens or uploads.');
    }

    const revisions = new Map<string, Revision>();
    if (db.prepare('SELECT 1 FROM webcat_revisions WHERE retired_at IS NOT NULL LIMIT 1').get()) {
      throw invalidBackup('The backup references a retired deployment revision.');
    }
    for (const revision of backupRows(db)) {
      const contents = files.get(revision.id);
      if (typeof revision.id !== 'string' || !revisionId.test(revision.id) || !positive(revision.number)
        || !(revision.root === '' || validatePath(revision.root)) || !validatePath(revision.entry)
        || (revision.spa !== 0 && revision.spa !== 1) || !contents || revision.size !== contents.size
        || !contents.paths.files.has(posix.join(revision.root, revision.entry))) {
        throw invalidBackup('The backup is missing deployment files or contains invalid revision metadata.');
      }
      revisions.set(revision.id, revision);
    }
    const used = new Set<string>();
    const reserved = new Set(db.prepare('SELECT slug FROM webcat_reserved_slugs').all().map(row => row.slug));
    const history = hasTable(actual, revisionHistoryTable)
      ? db.prepare(`SELECT revision_id FROM ${revisionHistoryTable} WHERE slug = ?`)
      : undefined;
    for (const row of db.prepare('SELECT * FROM webcat_apps').iterate()) {
      const active = revisions.get(String(row.active));
      const previous = row.previous === null ? undefined : revisions.get(String(row.previous));
      if (typeof row.slug !== 'string' || !slugPattern.test(row.slug) || !reserved.has(row.slug)
        || typeof row.name !== 'string' || !row.name.trim() || row.name.length > 120
        || !positive(row.owner_id) || users.get(Number(row.owner_id)) !== row.owner_name || (row.enabled !== 0 && row.enabled !== 1)
        || !positive(row.updated_at) || Number(row.updated_at) > 8.64e15 || !positive(row.next_revision)
        || !active || (row.previous !== null && (!previous || active.number === previous.number))) {
        throw invalidBackup('The backup contains invalid application metadata.');
      }
      const retained = history ? history.all(row.slug).map(({ revision_id }) => {
        const revision = revisions.get(String(revision_id));
        if (!revision) throw invalidBackup('The backup references an unknown deployment revision.');
        return revision;
      }) : previous ? [active, previous] : [active];
      const numbers = new Set(retained.map(revision => revision.number));
      if (retained.length === 0 || retained.length > retainedRevisionLimit || numbers.size !== retained.length
        || !retained.includes(active) || (previous && !retained.includes(previous))
        || Number(row.next_revision) <= Math.max(...numbers)) {
        throw invalidBackup('The backup contains invalid application revision history.');
      }
      for (const item of retained) {
        if (used.has(item.id)) throw invalidBackup('The backup reuses a deployment revision for multiple releases.');
        used.add(item.id);
      }
    }
    if (used.size !== revisions.size || revisions.size !== files.size) {
      throw invalidBackup('The backup includes deployment files without a matching application.');
    }
    return hasTable(actual, deployTokensTable) && Boolean(db.prepare(`SELECT 1 FROM ${deployTokensTable} LIMIT 1`).get());
  } catch (error) {
    if (error instanceof Error && 'status' in error) throw error;
    throw invalidBackup('The backup database is damaged or cannot be opened.');
  } finally {
    db?.close();
  }
}

function clearDeployTokens(file: string) {
  const db = new DatabaseSync(file, { allowExtension: false, defensive: true });
  try {
    db.exec(`PRAGMA trusted_schema = OFF; PRAGMA journal_mode = DELETE; PRAGMA secure_delete = ON;
      DELETE FROM ${deployTokensTable}; VACUUM;`);
  } finally {
    db.close();
  }
}

export function createBackups(db: DatabaseSync, options: Options) {
  let exporting = false;
  let restoring = false;

  async function exportTo(response: Response): Promise<void> {
    if (exporting) throw problem(409, 'A WebCat backup is already downloading.');
    exporting = true;
    const release = options.pinRevisions();
    let directory: string | undefined;
    try {
      directory = await temporaryDirectory(options.dataRoot, 'export');
      const databasePath = join(directory, databaseFile);
      const revisions = await snapshot(db, databasePath);
      const manifest = Buffer.from(JSON.stringify({ format: backupFormat, version: backupVersion, createdAt: new Date().toISOString() }));
      const files = await selectFiles(options.dataDir, databasePath, revisions, manifest);
      await streamBackup(response, manifest, files);
    } finally {
      release();
      exporting = false;
      if (directory) await cleanTemporary(directory);
    }
  }

  async function stageRestore(request: Request, needsSetupKey: boolean, validateSetupKey: (value: string) => boolean): Promise<string> {
    if (restoring) throw problem(409, 'A WebCat backup is already being checked.');
    restoring = true;
    let directory: string | undefined;
    try {
      directory = await temporaryDirectory(options.dataRoot, 'restore');
      const archive = join(directory, 'upload.zip');
      await readUpload(request, archive, needsSetupKey, validateSetupKey);
      const revisions = await unpackArchive(archive, directory);
      const databasePath = join(directory, databaseFile);
      if (validateDatabase(databasePath, schema(db), revisions)) clearDeployTokens(databasePath);
      await rm(archive);
      return directory;
    } catch (error) {
      if (directory) await cleanTemporary(directory);
      throw error;
    } finally {
      restoring = false;
    }
  }

  return { exportTo, stageRestore };
}
