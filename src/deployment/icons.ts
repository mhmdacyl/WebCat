import { open, readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { entryUrl, safeRequestPath } from './asset-paths.js';
import { metadataLimit, readHtmlMetadata } from './html-metadata.js';

type Icon = { file: string; type: string };

const bundleOrigin = 'https://webcat.invalid';
const iconLimit = 1024 * 1024;
const defaultIcons = ['favicon.ico', 'favicon.png', 'favicon.svg', 'apple-touch-icon.png', 'icon.png', 'icon.svg', 'icon-192.png', 'android-chrome-192x192.png'];

function localUrl(base: URL | undefined, value: unknown): URL | undefined {
  if (!base || typeof value !== 'string') return;
  const href = value.trim();
  if (!href || href.length > 2048 || /^(?:[a-z][a-z\d+.-]*:|\/\/)|[\\\u0000-\u001f\u007f]/iu.test(href)) return;
  const url = URL.parse(href, base);
  if (url?.origin === bundleOrigin) return url;
}

async function localFile(realRoot: string, url: URL, limit: number): Promise<string | undefined> {
  if (url.origin !== bundleOrigin) return;
  const path = safeRequestPath(url.pathname);
  if (!path) return;
  try {
    const file = await realpath(join(realRoot, path));
    const location = relative(realRoot, file);
    if (!location || isAbsolute(location) || location === '..' || location.startsWith(`..${sep}`)) return;
    const details = await stat(file);
    if (details.isFile() && details.size > 0 && details.size <= limit) return file;
  } catch {
    // A broken icon reference does not prevent the app from being shown.
  }
}

function hasSvgRoot(header: Buffer): boolean {
  let text = header.toString('utf8').trimStart();
  if (/^<\?xml\b/u.test(text)) {
    const end = text.indexOf('?>');
    if (end < 0) return false;
    text = text.slice(end + 2).trimStart();
  }
  while (text.startsWith('<!--')) {
    const end = text.indexOf('-->');
    if (end < 0) return false;
    text = text.slice(end + 3).trimStart();
  }
  return /^<svg(?=[\s>/])/u.test(text);
}

function iconType(header: Buffer): string | undefined {
  const bytes = (start: number, end: number) => header.toString('latin1', start, end);
  if (bytes(0, 8) === '\x89PNG\r\n\x1a\n') return 'image/png';
  if (bytes(0, 3) === '\xff\xd8\xff') return 'image/jpeg';
  if (bytes(0, 4) === '\x00\x00\x01\x00') return 'image/x-icon';
  if (bytes(0, 6) === 'GIF87a' || bytes(0, 6) === 'GIF89a') return 'image/gif';
  if (bytes(0, 4) === 'RIFF' && bytes(8, 12) === 'WEBP') return 'image/webp';
  if (bytes(4, 8) === 'ftyp') {
    for (let offset = 8; offset <= Math.min(header.length - 4, 64); offset += 4) {
      if (offset !== 12 && (bytes(offset, offset + 4) === 'avif' || bytes(offset, offset + 4) === 'avis')) return 'image/avif';
    }
  }
  if (hasSvgRoot(header)) return 'image/svg+xml';
}

async function image(realRoot: string, url: URL): Promise<Icon | undefined> {
  const file = await localFile(realRoot, url, iconLimit);
  if (!file) return;
  try {
    const handle = await open(file, 'r');
    try {
      const header = Buffer.alloc(4096);
      const { bytesRead } = await handle.read(header, 0, header.length, 0);
      const type = iconType(header.subarray(0, bytesRead));
      if (type) return { file, type };
    } finally {
      await handle.close();
    }
  } catch {
    // Try other icon candidates if this asset cannot be read.
  }
}

async function readManifestIcons(realRoot: string, url: URL): Promise<URL[]> {
  const file = await localFile(realRoot, url, metadataLimit);
  if (!file) return [];
  try {
    const text = await readFile(file, 'utf8');
    const { icons } = JSON.parse(text.replace(/^\uFEFF/u, '')) as { icons?: unknown };
    if (!Array.isArray(icons)) return [];
    const standard: URL[] = [];
    const other: URL[] = [];
    for (const icon of icons.slice(0, 32)) {
      if (!icon || typeof icon !== 'object') continue;
      const candidate = localUrl(url, icon.src);
      if (!candidate) continue;
      const anyPurpose = typeof icon.purpose !== 'string' || icon.purpose.split(/\s+/u).includes('any');
      (anyPurpose ? standard : other).push(candidate);
    }
    return [...standard, ...other];
  } catch {
    return [];
  }
}

export async function findHostedIcon(root: string, entry: string): Promise<Icon | null> {
  const realRoot = await realpath(root).catch(() => undefined);
  if (!realRoot) return null;

  const page = new URL(entryUrl(entry), bundleOrigin);
  const file = await localFile(realRoot, page, metadataLimit);
  const html = file ? await readFile(file, 'utf8').catch(() => '') : '';
  const { baseHref, manifestHref, iconHrefs } = readHtmlMetadata(html);
  const base = baseHref === undefined ? page : localUrl(page, baseHref);
  const manifest = localUrl(base, manifestHref);
  const declared = manifest ? await readManifestIcons(realRoot, manifest) : [];
  const candidates = new Map<string, URL>();
  for (const url of [...declared, ...iconHrefs.map(href => localUrl(base, href)), ...defaultIcons.map(name => new URL(name, bundleOrigin))]) {
    if (url) candidates.set(url.pathname, url);
  }
  for (const url of candidates.values()) {
    const found = await image(realRoot, url);
    if (found) return found;
  }
  return null;
}
