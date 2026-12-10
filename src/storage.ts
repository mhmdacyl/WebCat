import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const generationId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export function createStorage(root: string) {
  const pointer = join(root, 'current-instance');
  const generations = join(root, 'instances');
  mkdirSync(root, { recursive: true });

  function current(): string | null {
    if (!existsSync(pointer)) return null;
    const id = readFileSync(pointer, 'utf8').trim();
    if (!generationId.test(id) || !existsSync(join(generations, id, 'webcat.sqlite'))) {
      throw new Error('The active WebCat backup or data directory is missing. Restore it before starting WebCat.');
    }
    return id;
  }

  function activate(id: string | null) {
    if (id === null) {
      if (existsSync(pointer)) unlinkSync(pointer);
      return;
    }
    if (!generationId.test(id) || !existsSync(join(generations, id, 'webcat.sqlite'))) throw new Error('Invalid WebCat instance directory.');
    const next = join(root, `current-instance.${randomUUID()}.tmp`);
    writeFileSync(next, `${id}\n`, { flag: 'wx', flush: true, mode: 0o600 });
    renameSync(next, pointer);
  }

  function install(dir: string) {
    const staged = resolve(dir);
    if (dirname(staged) !== join(root, 'restore') || !existsSync(join(staged, 'webcat.sqlite'))) {
      throw new Error('Invalid staged WebCat backup.');
    }
    mkdirSync(generations, { recursive: true, mode: 0o700 });
    const id = randomUUID();
    renameSync(staged, join(generations, id));
    return id;
  }

  return {
    current,
    activeDirectory: (id: string | null) => id ? join(generations, id) : root,
    install,
    activate,
  };
}
