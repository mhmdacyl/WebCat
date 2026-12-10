export function safeRequestPath(path: string): string | undefined {
  try {
    const segments = path.slice(1).split('/').map(segment => decodeURIComponent(segment).normalize('NFC'));
    if (segments.at(-1) === '') segments.pop();
    if (segments.some(segment => !segment || /[\\/:\u0000-\u001f\u007f]/u.test(segment)
      || /[. ]$/.test(segment) || segment.startsWith('.') && segment !== '.well-known')) return;
    return segments.join('/');
  } catch {
    return undefined;
  }
}

export function entryUrl(entry: string): string {
  return `/${entry.split('/').map(encodeURIComponent).join('/')}`;
}
