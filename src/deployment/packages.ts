import { createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, stat } from 'node:fs/promises';
import { dirname, extname, join, posix } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { crc32 } from 'node:zlib';
import type { Request } from 'express';
import busboy from 'busboy';
import { parse, type DefaultTreeAdapterMap } from 'parse5';
import yauzl, { type Entry, type ZipFile } from 'yauzl';

export const uploadLimit = 100 * 1024 * 1024;
const expandedLimit = 500 * 1024 * 1024;
const fileLimit = 10_000;
const inspectLimit = 1024 * 1024;
const ignoredFiles = new Set(['.ds_store', 'thumbs.db', 'desktop.ini', '__macosx']);
export const indexNames = ['index.html', 'index.htm'];
const buildDirectories = new Set(['dist', 'build', 'out', 'www']);

export type UploadKind = 'folder' | 'html' | 'zip';
export type LaunchPage = { path: string; root: string; name?: string };
export type Package = { pages: LaunchPage[]; size: number };
type StoredPart = { filename: string; path: string };

export function problem(status: number, message: string): Error & { status: number } {
  return Object.assign(new Error(message), { status });
}

export function boundedBytes(limit: number, description: string, expectedChecksum?: number): Transform {
  let total = 0;
  let checksum = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      total += chunk.length;
      if (total > limit) {
        done(problem(413, description));
        return;
      }
      if (expectedChecksum !== undefined) checksum = crc32(chunk, checksum);
      done(null, chunk);
    },
    flush(done) {
      done(expectedChecksum !== undefined && checksum !== expectedChecksum ? problem(400, 'The ZIP includes a damaged file.') : undefined);
    },
  });
}

function bundlePath(filename: string): string[] {
  const normalized = filename.normalize('NFC').replace(/^(?:\.\/)+/, '').replace(/\/$/, '');
  const segments = normalized.split('/');
  if (!normalized || Buffer.byteLength(normalized) > 512 || segments.length > 32 || segments.some(segment =>
    !segment || segment === '.' || segment === '..' || Buffer.byteLength(segment) > 255
    || /[\\<>:"|?*\u0000-\u001f\u007f]/u.test(segment) || /[. ]$/.test(segment)
    || /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(segment),
  )) {
    throw problem(400, 'The package contains a path that cannot be hosted.');
  }
  return segments;
}

/** Registers both implicit directories and files to detect path collisions on all platforms. */
export class PackagePaths {
  readonly files = new Set<string>();
  private readonly entries = new Map<string, { name: string; directory: boolean; explicit: boolean }>();

  add(filename: string, directory: boolean): string | undefined {
    if (directory && /^(?:\.\/)+$/.test(filename)) return;
    const segments = bundlePath(filename);
    if (segments.some(segment => ignoredFiles.has(segment.toLowerCase()) || segment.startsWith('._'))) return;
    if (segments.some(segment => segment.startsWith('.') && segment !== '.well-known')) {
      throw problem(400, 'The package includes a hidden file or folder. Upload the built output folder.');
    }

    let name = '';
    for (const [index, segment] of segments.entries()) {
      name = name ? `${name}/${segment}` : segment;
      const explicit = index === segments.length - 1;
      const isDirectory = !explicit || directory;
      const key = name.toLowerCase();
      const previous = this.entries.get(key);
      if (previous && (previous.name !== name || previous.directory !== isDirectory || (explicit && previous.explicit))) {
        throw problem(400, 'The package contains conflicting or duplicate paths.');
      }
      this.entries.set(key, { name, directory: isDirectory, explicit: explicit || previous?.explicit === true });
    }
    if (!directory) this.files.add(name);
    return name;
  }
}

async function readMultipart(request: Request, partDir: string): Promise<{ parts: StoredPart[]; kind?: string }> {
  const contentLength = Number(request.get('Content-Length'));
  const requestLimit = uploadLimit + 4 * 1024 * 1024;
  if (contentLength > requestLimit) throw problem(413, 'Packages must be 100 MiB or smaller.');

  let parser: ReturnType<typeof busboy>;
  try {
    parser = busboy({
      headers: request.headers,
      preservePath: true,
      defParamCharset: 'utf8',
      limits: { files: fileLimit + 1, fields: 2, fieldSize: 32, fileSize: uploadLimit + 1, parts: fileLimit + 2 },
    });
  } catch {
    throw problem(400, 'Upload a multipart form with at least one file.');
  }
  const parts: StoredPart[] = [];
  const writes: Promise<void>[] = [];
  let kind: string | undefined;
  let failure: unknown;
  parser.on('field', (field, value, info) => {
    if (field !== 'kind' || kind !== undefined || info.valueTruncated) {
      failure ??= problem(400, 'Unexpected upload field.');
      return;
    }
    kind = value;
  });
  parser.on('file', (field, stream, info) => {
    if (field !== 'file' || !info.filename) {
      failure ??= problem(400, 'The upload must contain named files.');
      stream.resume();
      return;
    }
    const path = join(partDir, String(parts.length));
    parts.push({ filename: info.filename, path });
    stream.on('limit', () => { failure ??= problem(413, 'Packages must be 100 MiB or smaller.'); });
    writes.push(pipeline(stream, createWriteStream(path, { flags: 'wx' })).catch(error => {
      failure ??= error;
      parser.destroy(error as Error);
    }));
  });
  for (const event of ['filesLimit', 'partsLimit', 'fieldsLimit']) {
    parser.on(event, () => { failure ??= problem(413, 'The upload contains too many files or form fields.'); });
  }

  try {
    await pipeline(
      Readable.from(request.iterator({ destroyOnReturn: false })),
      boundedBytes(requestLimit, 'Packages must be 100 MiB or smaller.'),
      parser,
    );
  } catch (error) {
    failure ??= error instanceof Error && 'status' in error ? error : problem(400, 'The upload was interrupted or malformed.');
  } finally {
    request.resume();
    await Promise.all(writes);
  }
  if (failure) throw failure;
  if (!parts.length) throw problem(400, 'Choose a file or folder to upload.');
  return { parts, kind };
}

export function openArchive(filename: string): Promise<ZipFile> {
  return new Promise((resolve, reject) => {
    yauzl.open(filename, { lazyEntries: true, validateEntrySizes: true, strictFileNames: true, autoClose: false }, (error, zip) => {
      if (error || !zip) reject(problem(400, 'The ZIP archive is invalid.'));
      else resolve(zip);
    });
  });
}

export function readArchiveEntry(zip: ZipFile): Promise<Entry | undefined> {
  return new Promise((resolve, reject) => {
    const listeners = {
      entry: (entry: Entry) => { dispose(); resolve(entry); },
      end: () => { dispose(); resolve(undefined); },
      error: (error: Error) => { dispose(); reject(error); },
    };
    function dispose() {
      zip.off('entry', listeners.entry);
      zip.off('end', listeners.end);
      zip.off('error', listeners.error);
    }
    zip.once('entry', listeners.entry);
    zip.once('end', listeners.end);
    zip.once('error', listeners.error);
    zip.readEntry();
  });
}

export function openArchiveStream(zip: ZipFile, entry: Entry): Promise<Readable> {
  return new Promise((resolve, reject) => {
    zip.openReadStream(entry, (error, stream) => {
      if (error || !stream) reject(error ?? new Error('Cannot read ZIP entry'));
      else resolve(stream);
    });
  });
}

async function extractArchive(path: string, root: string, paths: PackagePaths): Promise<number> {
  const zip = await openArchive(path);
  // yauzl can emit errors during streaming, outside the readEntry listener's lifetime.
  let zipError: Error | undefined;
  zip.on('error', error => { zipError = error; });
  let expanded = 0;
  let size = 0;
  try {
    if (zip.entryCount > fileLimit) throw problem(413, 'Packages can contain at most 10,000 entries.');
    for (let entry = await readArchiveEntry(zip); entry; entry = await readArchiveEntry(zip)) {
      const type = (entry.externalFileAttributes >>> 16) & 0o170000;
      const directory = entry.fileName.endsWith('/');
      if ((type && type !== (directory ? 0o040000 : 0o100000)) || (entry.generalPurposeBitFlag & 1)) {
        throw problem(400, 'The ZIP includes encrypted files, links, or special files.');
      }
      expanded += entry.uncompressedSize;
      if (expanded > expandedLimit) throw problem(413, 'The expanded package exceeds 500 MiB.');
      const relative = paths.add(entry.fileName, directory);
      if (!relative || directory) continue;
      const target = join(root, relative);
      await mkdir(dirname(target), { recursive: true });
      const source = await openArchiveStream(zip, entry);
      await pipeline(source, boundedBytes(entry.uncompressedSize, 'A ZIP file exceeds its declared size.', entry.crc32), createWriteStream(target, { flags: 'wx' }));
      if (zipError) throw zipError;
      size += entry.uncompressedSize;
    }
  } catch (error) {
    if (error instanceof Error && ('status' in error || 'code' in error && ['ENOSPC', 'EACCES', 'EPERM'].includes(String(error.code)))) throw error;
    throw problem(400, 'The ZIP archive is corrupt or includes unsafe paths.');
  } finally {
    zip.close();
  }
  return size;
}

async function materializeParts(parts: StoredPart[], root: string, paths: PackagePaths, kind: UploadKind): Promise<number> {
  if (parts.length > fileLimit) throw problem(413, 'Packages can contain at most 10,000 files.');
  if (kind !== 'folder' && parts.length !== 1) throw problem(400, 'Upload one HTML file or one ZIP archive.');
  const part = parts[0]!;
  const extension = extname(part.filename).toLowerCase();
  if (kind === 'zip' && extension !== '.zip' || kind === 'html' && !['.html', '.htm'].includes(extension)) {
    throw problem(400, 'The file extension does not match the requested upload type.');
  }
  if (kind === 'zip') return extractArchive(part.path, root, paths);

  let size = 0;
  for (const file of parts) {
    const relative = paths.add(file.filename, false);
    if (!relative) continue;
    size += (await stat(file.path)).size;
    if (size > uploadLimit) throw problem(413, 'Packages must be 100 MiB or smaller.');
    const target = join(root, relative);
    await mkdir(dirname(target), { recursive: true });
    await rename(file.path, target);
  }
  return size;
}

const isHtml = (file: string) => /\.html?$/i.test(file);
const directoryOf = (file: string) => posix.dirname(file) === '.' ? '' : posix.dirname(file);

function indexes(files: ReadonlySet<string>, directories: string[]): LaunchPage[] {
  const allowedRoots = new Set(directories);
  const candidates = new Map<string, string>();
  for (const path of files) {
    const root = directoryOf(path);
    const name = posix.basename(path).toLowerCase();
    if (allowedRoots.has(root) && indexNames.includes(name) && (!candidates.has(root) || name === indexNames[0])) {
      candidates.set(root, path);
    }
  }
  return directories.filter(root => candidates.has(root)).map(root => ({ root, path: candidates.get(root)! }));
}

function commonRoot(html: string[]): string {
  const first = directoryOf(html[0]!).split('/').filter(Boolean);
  while (first.length) {
    const prefix = `${first.join('/')}/`;
    if (html.every(file => file.startsWith(prefix))) return first.join('/');
    first.pop();
  }
  return '';
}

function knownBuildRoot(path: string): boolean {
  const segments = path.split('/');
  const name = segments.at(-1)!;
  return segments.length <= 3 && buildDirectories.has(name)
    || name === 'browser' && segments.length <= 5 && segments.includes('dist');
}

async function textIfSmall(path: string, limit = inspectLimit): Promise<string | undefined> {
  if ((await stat(path)).size > limit) return;
  return readFile(path, 'utf8');
}

function stringField(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, 120) : undefined;
}

async function inspectPage(root: string, page: LaunchPage, files: ReadonlySet<string>): Promise<LaunchPage> {
  const html = await textIfSmall(join(root, page.path));
  if (!html) return page;
  const parsed = parse(html);
  let htmlTitle: string | undefined;
  let manifestHref: string | undefined;
  const nodes: DefaultTreeAdapterMap['node'][] = [parsed];
  while (nodes.length && (!htmlTitle || !manifestHref)) {
    const node = nodes.pop()!;
    if ('tagName' in node) {
      if (!htmlTitle && node.tagName === 'title') {
        htmlTitle = stringField(node.childNodes.map(child => 'value' in child ? child.value : '').join(''));
      }
      const attr = (key: string) => node.attrs.find(field => field.name === key)?.value;
      if (!manifestHref && node.tagName === 'link' && attr('rel')?.toLowerCase().split(/\s+/).includes('manifest')) {
        manifestHref = attr('href');
      }
    }
    if ('childNodes' in node) {
      for (let index = node.childNodes.length - 1; index >= 0; index--) nodes.push(node.childNodes[index]!);
    }
  }

  let name = htmlTitle;
  if (manifestHref) {
    try {
      const origin = 'https://webcat.invalid';
      const entry = page.root ? page.path.slice(page.root.length + 1) : page.path;
      const base = `${origin}/${entry.split('/').map(encodeURIComponent).join('/')}`;
      const url = new URL(manifestHref, base);
      if (url.origin === origin) {
        const relative = posix.join(page.root, decodeURIComponent(url.pathname).slice(1));
        if (files.has(relative)) {
          const content = await textIfSmall(join(root, relative));
          if (content) {
            const manifest = JSON.parse(content) as { name?: unknown; short_name?: unknown } | null;
            name = stringField(manifest?.name) ?? stringField(manifest?.short_name) ?? name;
          }
        }
      }
    } catch {
      // A missing or malformed manifest does not stop an otherwise usable site from being deployed.
    }
  }
  return name ? { ...page, name } : page;
}

async function looksLikeSource(root: string, dir: string, files: ReadonlySet<string>): Promise<boolean> {
  const sourcePrefix = posix.join(dir, 'src') + '/';
  if (![...files].some(file => file.startsWith(sourcePrefix) && /\.(?:js|ts|jsx|tsx|vue|svelte)$/i.test(file))) return false;
  const filename = posix.join(dir, 'package.json');
  if (!files.has(filename)) return false;
  try {
    const raw = await textIfSmall(join(root, filename));
    const pkg = raw ? JSON.parse(raw) as { scripts?: { build?: unknown } } | null : null;
    return typeof pkg?.scripts?.build === 'string';
  } catch {
    return false;
  }
}

async function launchPages(root: string, files: ReadonlySet<string>): Promise<LaunchPage[]> {
  const html = [...files].filter(isHtml).sort();
  if (!html.length) throw problem(400, 'No HTML launch page found. Build the project and upload its static output.');

  const sharedRoot = commonRoot([...files]);
  let pages = indexes(new Set(html), ['', sharedRoot].filter((value, index, all) => all.indexOf(value) === index));
  if (pages.length && await looksLikeSource(root, pages[0]!.root, files)) pages = [];

  if (!pages.length) {
    const builds = [...new Set(html.map(directoryOf).filter(knownBuildRoot))];
    pages = indexes(new Set(html), builds);
  }

  if (!pages.length) {
    if (await looksLikeSource(root, sharedRoot, files)) {
      throw problem(400, 'WebCat hosts static output. Build the project and upload its dist, build, or out folder.');
    }
    pages = html.map(path => ({ path, root: sharedRoot }));
  }

  // The choice list should stay compact even when an export includes thousands of pages.
  if (pages.length > 100) {
    throw problem(400, 'Too many possible launch pages. Add an index.html to the output root and upload it again.');
  }
  return pages.length === 1 ? [await inspectPage(root, pages[0]!, files)] : pages;
}

export async function importPackage(request: Request, partDir: string, root: string, forcedKind?: UploadKind): Promise<Package> {
  await mkdir(partDir, { recursive: true });
  await mkdir(root, { recursive: true });
  const { parts, kind } = await readMultipart(request, partDir);
  if (forcedKind && kind && forcedKind !== kind) throw problem(400, 'The upload does not match its requested format.');
  const formKind = forcedKind ?? kind ?? (parts.length > 1 || parts[0]!.filename.includes('/') ? 'folder' : parts[0]!.filename.toLowerCase().endsWith('.zip') ? 'zip' : 'html');
  if (formKind !== 'folder' && formKind !== 'html' && formKind !== 'zip') throw problem(400, 'Choose HTML, ZIP, or folder.');
  const paths = new PackagePaths();
  const size = await materializeParts(parts, root, paths, formKind);
  return { pages: await launchPages(root, paths.files), size };
}

export async function inspectInlineHtml(root: string): Promise<LaunchPage[]> {
  return launchPages(root, new Set(['index.html']));
}
